import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DiarizationEngine } from '../src/diarization-engine.mjs';

async function until(check, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) { assert.ok(Date.now() < end, 'condition timed out'); await new Promise(resolve => setTimeout(resolve, 5)); }
}
// A stand-in for worker/diarization_stream.py: it reports ready, then answers each request line unless told not to.
function fakeProcess(answer) {
  const child = new EventEmitter();
  Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 0x7fff0000, exitCode: null, signalCode: null });
  child.kill = () => { if (child.exitCode !== null) return; child.exitCode = 1; setImmediate(() => child.emit('exit', 1, null)); };
  let buffer = '';
  child.stdin.on('data', data => {
    buffer += data;
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const [id, , key] = buffer.slice(0, end).split('\t'); buffer = buffer.slice(end + 1);
      if (answer) child.stdout.write(JSON.stringify({ id, key, processed_s: 0, segments: [], inference_ms: 1 }) + '\n');
    }
  });
  child.stdin.on('finish', () => child.kill());
  setImmediate(() => child.stdout.write(JSON.stringify({ ready: true, speakers: 8 }) + '\n'));
  return child;
}

test('a diarizer that exits or misses its deadline is started again, and a stopped engine stays stopped', async t => {
  // Given an engine whose second process never answers (2026-12-21: one request passed the deadline and nothing restarted it)
  const dir = mkdtempSync(join(tmpdir(), 'jc-diarizer-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const children = [];
  const engine = new DiarizationEngine({ diarizationLog: join(dir, 'diarization.log'), diarizationRestartBaseMs: 10, diarizationRestartMaxMs: 40,
    diarizationRequestMs: 60 }, { spawnProcess: () => { const child = fakeProcess(children.length !== 1); children.push(child); return child; }, verifyModel: async () => {} });
  const write = process.stderr.write; const notes = [];
  process.stderr.write = chunk => { notes.push(String(chunk)); return true; }; t.after(() => { process.stderr.write = write; });
  await engine.start(); assert.equal(engine.ready, true);
  // When the process exits
  children[0].kill();
  // Then a new one starts and requests work again
  await until(() => engine.ready && children.length === 2);
  assert.equal(engine.view().restarts, 1); assert.equal(engine.generation, 2); assert.equal(engine.view().exits, 1);
  // When a request passes its deadline, the silent process is ended and a third one starts
  await assert.rejects(engine.request('open', 'scope-a'), /deadline/);
  await until(() => engine.ready && children.length === 3);
  assert.equal((await engine.request('open', 'scope-b')).key, 'scope-b');
  assert.ok(notes.some(note => note.includes('diarization.exit')) && notes.some(note => note.includes('diarization.restarted')));
  // When the engine stops, its process ends and no new one starts
  await engine.stop(); const started = children.length;
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(children.length, started); assert.equal(engine.ready, false);
});

test('requests fail at once while the diarizer is starting again', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jc-diarizer-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const engine = new DiarizationEngine({ diarizationLog: join(dir, 'diarization.log'), diarizationRestartBaseMs: 5000 },
    { spawnProcess: () => fakeProcess(true), verifyModel: async () => {} });
  const write = process.stderr.write; process.stderr.write = () => true; t.after(() => { process.stderr.write = write; });
  await engine.start(); engine.child.kill();
  await until(() => !engine.ready);
  const started = Date.now();
  await assert.rejects(engine.request('push', 'scope-a', Buffer.alloc(2)), /unavailable/);
  assert.ok(Date.now() - started < 1000); assert.equal(engine.view().restart_pending, true);
  await engine.stop();
});
