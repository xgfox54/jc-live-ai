import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpsAlerts } from '../src/ops-alerts.mjs';

test('operations alerts report a stopped diarizer, held corrections, backups, the laptop path and Worker usage', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jc-alerts-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse('2026-12-23T03:00:00Z');
  const scheduler = { engine: { ready: true }, states: () => [],
    diarizer: { view: () => ({ ready: false, restarts: 3, last_error: 'Diarization process exited' }) } };
  const correctionAI = { heldSummary: () => ({ segments: 78, oldest_ms: now - 13 * 86_400_000,
    meetings: [{ id: 'm1', title: '본회의', segments: 78, oldest_ms: now - 13 * 86_400_000 }] }) };
  const answers = [{ laptop: { state: 'unreachable', status: 530 }, usage: { day: '2026-12-23', requests: 60_000, limit: 100_000 } },
    { laptop: { state: 'unreachable', status: 530 }, usage: { day: '2026-12-23', requests: 85_000, limit: 100_000 } }];
  const secret = 'd'.repeat(64);
  const fetcher = async (url, init) => {
    assert.equal(url, 'https://jc-live.xgfox54.workers.dev/api/standby-health'); assert.equal(init.headers['X-JC-Desktop-Key'], secret);
    return Response.json(answers.shift());
  };
  const handoff = { settings: { endpoint: 'https://jc-live.xgfox54.workers.dev/api/handoff', secret, processor: 'desktop' } };
  const alerts = new OpsAlerts({ scheduler, correctionAI, handoff, fetcher, now: () => now,
    config: { database: join(dir, 'live.sqlite'), backupStatusFile: join(dir, 'backup-status.json') } });
  // A diarizer down for less than two minutes and a single failed check are not alerts yet
  assert.deepEqual(alerts.view().alerts.map(alert => alert.key), ['corrections_held', 'backup']);
  now += 3 * 60_000;
  await alerts.checkRemote(); await alerts.checkRemote();
  writeFileSync(join(dir, 'backup-status.json'), JSON.stringify({ ok: true, finished_ms: now - 3_600_000 }));
  const view = alerts.view({ admin: true });
  assert.deepEqual(view.alerts.map(alert => alert.key).sort(), ['corrections_held', 'diarization', 'standby_path', 'worker_usage']);
  assert.equal(view.alerts.find(alert => alert.key === 'worker_usage').level, 'critical');
  assert.equal(view.alerts.find(alert => alert.key === 'diarization').value, 3);
  assert.equal(view.alerts.find(alert => alert.key === 'corrections_held').meetings.length, 1);
  // The local health route gives counts and messages only
  assert.equal(alerts.view().alerts.find(alert => alert.key === 'corrections_held').meetings, undefined);
  // A failed backup and a laptop that answers again
  writeFileSync(join(dir, 'backup-status.json'), JSON.stringify({ ok: false, finished_ms: now, error: 'disk full' }));
  answers.push({ laptop: { state: 'ok', leased: false }, usage: { day: '2026-12-23', requests: 1000, limit: 100_000 } });
  await alerts.checkRemote();
  const after = alerts.view();
  assert.deepEqual(after.alerts.map(alert => alert.key).sort(), ['backup', 'corrections_held', 'diarization']);
  assert.match(after.alerts.find(alert => alert.key === 'backup').message, /disk full/);
});

test('the standby laptop does not ask the Worker for the desktop check', () => {
  const alerts = new OpsAlerts({ scheduler: { engine: { ready: true }, states: () => [] }, config: { manualMode: true },
    handoff: { settings: { endpoint: 'https://jc-live.xgfox54.workers.dev/api/handoff', secret: 'e'.repeat(64), processor: 'laptop' } } });
  assert.equal(alerts.remoteEndpoint, null);
  alerts.start(); assert.equal(alerts.timer, undefined);
  assert.deepEqual(alerts.view().alerts, []);
});
