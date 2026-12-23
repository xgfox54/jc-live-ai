import { readFileSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync, renameSync, createReadStream, existsSync, copyFileSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { SCHEDULED_BACKUP } from '../src/retention.mjs';

// Usage: node scripts/backup-db.mjs [config.local.json] [keep=14] [--copy-to <folder>] [--copy-keep <n>] [--recordings-to <folder>]
// Safe while the server runs (SQLite VACUUM INTO). The new backup is checked (integrity_check and row counts against the
// source) and, with --copy-to, copied to a second disk and compared by SHA-256; that folder keeps its own newest copies
// (default 30). --recordings-to copies the recordings file by file (new or changed files only; nothing is deleted there), so
// the copies outlive the 21-day retention on the data disk. The result goes to data/backup-status.json, which the operations
// alerts read (src/ops-alerts.mjs). The task 'JC-LIVE Daily Backup' runs this every day (scripts/backup/register-backup.ps1).
const positional = []; const options = {};
for (let index = 2; index < process.argv.length; index++) {
  const value = process.argv[index];
  if (value.startsWith('--')) options[value.slice(2)] = process.argv[++index];
  else positional.push(value);
}
const configPath = resolve(positional[0] ?? 'config.local.json'); const keep = Number(positional[1] ?? 14);
const copyKeep = Number(options['copy-keep'] ?? 30);
if (!Number.isInteger(keep) || keep < 1 || keep > 365) throw new Error('보관 개수는 1~365입니다.');
if (!Number.isInteger(copyKeep) || copyKeep < 1 || copyKeep > 365) throw new Error('사본 보관 개수는 1~365입니다.');
const config = JSON.parse(readFileSync(configPath, 'utf8'));
const statusPath = resolve(config.backupStatusFile ?? 'data/backup-status.json');
const started = Date.now();
const writeStatus = value => {
  mkdirSync(dirname(statusPath), { recursive: true });
  const text = JSON.stringify(value, null, 2);
  writeFileSync(statusPath + '.tmp', text);
  try { renameSync(statusPath + '.tmp', statusPath); } catch { writeFileSync(statusPath, text); rmSync(statusPath + '.tmp', { force: true }); }
};
const sha256 = path => new Promise((done, fail) => {
  const hash = createHash('sha256');
  createReadStream(path).on('data', part => hash.update(part)).on('end', () => done(hash.digest('hex'))).on('error', fail);
});
const rotate = (folder, count) => {
  const names = readdirSync(folder).filter(name => SCHEDULED_BACKUP.test(name)).sort().reverse();
  for (const name of names.slice(count)) rmSync(join(folder, name), { force: true });
  return names.slice(count).length;
};
// Copies files that are new or changed in size; a file written in the last two minutes (a recording still open) waits for
// the next run.
function copyTree(source, target, totals) {
  if (!existsSync(source)) return;
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name); const to = join(target, entry.name);
    if (entry.isDirectory()) { copyTree(from, to, totals); continue; }
    if (!entry.isFile()) continue;
    const stat = statSync(from); totals.files++; totals.bytes += stat.size;
    if (Date.now() - stat.mtimeMs < 120_000) { totals.waiting++; continue; }
    if (existsSync(to) && statSync(to).size === stat.size) continue;
    mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to + '.part'); renameSync(to + '.part', to);
    totals.copied++; totals.copied_bytes += stat.size;
  }
}
try {
  const folder = resolve(config.backupDirectory ?? 'data/backups'); mkdirSync(folder, { recursive: true });
  const name = 'live-' + new Date().toISOString().replace(/[:.]/g, '-') + '.sqlite';
  const target = join(folder, name);
  const source = new DatabaseSync(resolve(config.database), { readOnly: true });
  const tables = ['streams', 'sessions', 'segments', 'events', 'corrections', 'broadcasts'];
  let expected; let before;
  try {
    const exists = table => source.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
    expected = tables.filter(exists);
    before = Object.fromEntries(expected.map(table => [table, source.prepare('SELECT count(*) AS n FROM ' + table).get().n]));
    source.prepare('VACUUM INTO ?').run(target);
  } finally { source.close(); }
  const restored = new DatabaseSync(target, { readOnly: true });
  let rows; let integrity;
  try {
    integrity = restored.prepare('PRAGMA integrity_check').get().integrity_check;
    if (integrity !== 'ok') throw new Error('백업 복원 검증 실패: ' + integrity);
    rows = Object.fromEntries(expected.map(table => [table, restored.prepare('SELECT count(*) AS n FROM ' + table).get().n]));
    // Rows are only added while the server runs, apart from the retention of event rows once a day.
    const short = expected.filter(table => table !== 'events' && rows[table] < before[table]);
    if (short.length) throw new Error('백업의 행 수가 원본보다 적습니다: ' + short.join(', '));
  } finally { restored.close(); }
  const removed = rotate(folder, keep);
  const result = { ok: true, started_ms: started, finished_ms: null, backup: target, bytes: statSync(target).size, integrity, rows, removed };
  if (options['copy-to']) {
    const copyFolder = resolve(options['copy-to'], 'db'); mkdirSync(copyFolder, { recursive: true });
    const copy = join(copyFolder, name);
    copyFileSync(target, copy + '.part'); renameSync(copy + '.part', copy);
    const [original, copied] = await Promise.all([sha256(target), sha256(copy)]);
    if (original !== copied) throw new Error('외부 사본의 SHA-256이 백업과 다릅니다: ' + copy);
    result.copy = { path: copy, sha256: original, removed: rotate(copyFolder, copyKeep) };
  }
  if (options['recordings-to']) {
    const totals = { files: 0, bytes: 0, copied: 0, copied_bytes: 0, waiting: 0 };
    copyTree(resolve(config.recordings ?? 'data/recordings'), resolve(options['recordings-to']), totals);
    result.recordings = { target: resolve(options['recordings-to']), ...totals };
  }
  result.finished_ms = Date.now(); writeStatus(result);
  console.log(JSON.stringify(result));
} catch (error) {
  writeStatus({ ok: false, started_ms: started, finished_ms: Date.now(), error: error.message });
  console.error(JSON.stringify({ event: 'backup.failed', error: error.message }));
  process.exitCode = 1;
}
