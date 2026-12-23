import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, readdirSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.mjs';

const script = fileURLToPath(new URL('../scripts/backup-db.mjs', import.meta.url));

test('the daily backup checks the copy on the second disk and copies new recordings without deleting old copies', t => {
  const dir = mkdtempSync(join(tmpdir(), 'jc-backup-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const database = join(dir, 'data', 'live.sqlite'); mkdirSync(join(dir, 'data'), { recursive: true });
  const store = new Store(database);
  store.segment({ stream_id: 'ch1', session_id: 's1', start_ms: 0, end_ms: 5000, raw_text: '백업 시험 발언' });
  store.close();
  const recordings = join(dir, 'data', 'recordings', 'ch1', 's1'); mkdirSync(recordings, { recursive: true });
  writeFileSync(join(recordings, 'audio.pcm'), Buffer.alloc(4096, 1));
  const old = Date.now() / 1000 - 600; utimesSync(join(recordings, 'audio.pcm'), old, old);
  writeFileSync(join(recordings, 'open.pcm'), Buffer.alloc(16));
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ database, recordings: join(dir, 'data', 'recordings'), backupDirectory: join(dir, 'data', 'backups'),
    backupStatusFile: join(dir, 'data', 'backup-status.json') }));
  const second = join(dir, 'second-disk');
  // An earlier copy of a recording deleted from the data disk stays on the second disk
  mkdirSync(join(second, 'recordings', 'ch9', 'gone'), { recursive: true }); writeFileSync(join(second, 'recordings', 'ch9', 'gone', 'audio.pcm'), 'kept');
  const run = () => spawnSync(process.execPath, [script, config, '14', '--copy-to', second, '--recordings-to', join(second, 'recordings')], { cwd: dir, encoding: 'utf8' });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const status = JSON.parse(readFileSync(join(dir, 'data', 'backup-status.json'), 'utf8'));
  assert.equal(status.ok, true); assert.equal(status.integrity, 'ok'); assert.equal(status.rows.segments, 1);
  assert.ok(existsSync(status.copy.path)); assert.match(status.copy.sha256, /^[a-f0-9]{64}$/);
  assert.equal(readdirSync(join(second, 'db')).length, 1);
  assert.ok(existsSync(join(second, 'recordings', 'ch1', 's1', 'audio.pcm')));
  assert.equal(existsSync(join(second, 'recordings', 'ch1', 's1', 'open.pcm')), false, 'a recording written in the last two minutes waits');
  assert.equal(readFileSync(join(second, 'recordings', 'ch9', 'gone', 'audio.pcm'), 'utf8'), 'kept');
  assert.deepEqual([status.recordings.copied, status.recordings.waiting], [1, 1]);
  // A second run copies nothing new
  assert.equal(run().status, 0);
  assert.equal(JSON.parse(readFileSync(join(dir, 'data', 'backup-status.json'), 'utf8')).recordings.copied, 0);
});

test('a failed backup is recorded for the operations alerts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'jc-backup-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ database: join(dir, 'missing', 'live.sqlite'), backupDirectory: join(dir, 'backups'), backupStatusFile: join(dir, 'status.json') }));
  const result = spawnSync(process.execPath, [script, config], { cwd: dir, encoding: 'utf8' });
  assert.equal(result.status, 1);
  const status = JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'));
  assert.equal(status.ok, false); assert.ok(status.error);
});
