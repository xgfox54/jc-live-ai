import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, openSync, readSync, closeSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Scheduler } from '../src/scheduler.mjs';
import { WhisperEngine, checkRecognizer, recognizerCommand, recognizerModel } from '../src/engine.mjs';
import { settingsView } from '../src/settings.mjs';

const python = ['python3', 'python'].find(name => {
  try { return /^ok/.test(execFileSync(name, ['-I', '-c', 'import sys; print("ok" if sys.version_info >= (3, 10) else "old")'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString()); }
  catch { return false; }
});
// Stands in for the transcribe_cpp bindings, so the worker's protocol runs without the model. The first sample picks the case.
const BINDINGS = `
import os, sys, time
__version__ = "fake"
class TranscribeError(RuntimeError): pass
class OutputTruncated(TranscribeError): partial_result = None
class Word:
    def __init__(self, text, t0, t1): self.text, self.t0_ms, self.t1_ms = text, t0, t1
class Result:
    def __init__(self, text, words): self.text, self.words = text, words
class Session:
    def run(self, samples, language, timestamps):
        assert language == "ko" and timestamps == "word" and samples.itemsize == 4
        kind = round(samples[0] * 32768)
        flag = os.path.join(os.path.dirname(__file__), "failed-once")
        if kind == 0: return Result("", ())
        if kind == 2 and not os.path.exists(flag):
            open(flag, "w").close(); raise TranscribeError("CUDA out of memory")
        if kind == 3: return Result("시각 없는 문장입니다.", ())
        if kind == 4:
            error = OutputTruncated("limit"); error.partial_result = Result("잘린 문장", (Word("잘린", 0, 200), Word("문장", 200, 400))); raise error
        if kind == 5: time.sleep(0.3)
        return Result("예산은 얼마입니까? 예, 3086건입니다.", (Word("예산은", 100, 500), Word("얼마입니까?", 500, 1200), Word("예,", 1500, 1700), Word("3086건입니다.", 1700, 2600)))
    def close(self): pass
class Model:
    def __init__(self, path, backend):
        assert backend == "cuda"
        print("라이브러리 출력")
        with open(os.path.join(os.path.dirname(__file__), "loads"), "a") as log: log.write("x")
    def session(self): return Session()
    def close(self): pass
`;
const audio = (kind, ms = 3000) => { const pcm = Buffer.alloc(ms * 32); pcm.writeInt16LE(kind, 0); return pcm; };
async function until(check, ms = 20_000) {
  const end = Date.now() + ms;
  while (!check()) { assert.ok(Date.now() < end, 'condition timed out'); await new Promise(resolve => setTimeout(resolve, 20)); }
}
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'jc-cohere-')); const bindings = join(dir, 'python', 'transcribe_cpp');
  mkdirSync(bindings, { recursive: true }); mkdirSync(join(dir, 'lib')); writeFileSync(join(bindings, '__init__.py'), BINDINGS);
  const engine = new WhisperEngine({ recognizer: 'cohere', device: 'gpu', beam: 2, engineLog: join(dir, 'worker.log'), restartBaseMs: 20, restartMaxMs: 40,
    cohere: { python, directory: dir, model: join(dir, 'model.gguf') } });
  t.after(async () => { await engine.stop(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return { dir, engine, loads: () => readFileSync(join(bindings, 'loads'), 'utf8').length };
}
const ask = (engine, pcm) => engine.transcribe({ pcm, prompt: '제주특별자치도' });

test('the recognizer setting alone selects the worker and its model', () => {
  const config = { worker: 'bin/cuda/jc-live-worker.exe', model: 'models/turbo.bin', beam: 2, device: 'gpu', batch: 1, flashAttention: true,
    cohere: { python: 'C:/Python/python.exe', directory: 'bin/cohere', model: 'models/cohere.gguf' } };
  const whisper = { command: 'bin/cuda/jc-live-worker.exe', args: ['models/turbo.bin', '2', 'gpu', 'flash'] };
  assert.deepEqual(recognizerCommand(config), whisper);
  assert.deepEqual(recognizerCommand({ ...config, recognizer: 'whisper' }), whisper);
  const cohere = recognizerCommand({ ...config, recognizer: 'cohere' });
  assert.equal(cohere.command, 'C:/Python/python.exe'); assert.match(cohere.args.join(' '), /cohere_worker\.py .*cohere .*cohere\.gguf gpu$/);
  assert.equal(recognizerModel(config), 'turbo.bin'); assert.equal(settingsView({ ...config, recognizer: 'cohere' }).engine.model, 'cohere.gguf');
  assert.throws(() => checkRecognizer({ recognizer: 'other' }), /Invalid recognizer/);
  assert.throws(() => checkRecognizer({ recognizer: 'cohere', cohere: { python: 'python', directory: '' } }), /needs cohere/);
});

test('the worker answers speech with timed pieces and keeps Korean text intact', { skip: !python && 'Python 3.10 or later is not installed' }, async t => {
  const { engine, loads } = fixture(t); const ready = await engine.start();
  assert.equal(ready.engine, 'transcribe.cpp-fake'); assert.equal(ready.backend, 'cuda');
  const reply = await ask(engine, audio(1));
  assert.deepEqual(reply.spans, [{ start_ms: 100, end_ms: 1200, text: '예산은 얼마입니까?' }, { start_ms: 1500, end_ms: 2600, text: ' 예, 3086건입니다.' }]);
  assert.equal(reply.spans.map(span => span.text).join(''), '예산은 얼마입니까? 예, 3086건입니다.'); assert.ok(Number.isInteger(reply.inference_ms));
  assert.deepEqual((await ask(engine, audio(3))).spans, [{ start_ms: 0, end_ms: 3000, text: '시각 없는 문장입니다.' }]);
  assert.equal((await ask(engine, audio(4))).spans[0].text, '잘린 문장');
  assert.equal(loads(), 1, 'the model is loaded once');
});

test('silence and audio too short for a word give no text, and invalid audio is refused without ending the worker', { skip: !python && 'Python 3.10 or later is not installed' }, async t => {
  const { engine } = fixture(t); await engine.start(); const pid = engine.child.pid;
  assert.deepEqual((await ask(engine, audio(0, 10_000))).spans, []);
  for (const ms of [1, 10, 99]) assert.deepEqual((await ask(engine, audio(1, ms))).spans, []);
  await assert.rejects(ask(engine, Buffer.alloc(0)), /at most 30 seconds/);
  await assert.rejects(ask(engine, Buffer.alloc(3201)), /at most 30 seconds/);
  await assert.rejects(ask(engine, audio(1, 30_001)), /at most 30 seconds/);
  await assert.rejects(engine.transcribe({ pcm: { toString: () => '한글!' }, prompt: '' }), /base64/);
  assert.equal((await ask(engine, audio(1, 30_000))).spans.length, 2); assert.equal(engine.child.pid, pid);
});

test('a line that is not a request ends the worker and the engine starts it again', { skip: !python && 'Python 3.10 or later is not installed' }, async t => {
  const { engine, loads } = fixture(t); await engine.start(); const pid = engine.child.pid;
  engine.child.stdin.write('{"id":"x","pcm":"","prompt":"","other":1}\n');
  await until(() => engine.child.pid !== pid && engine.ready); assert.equal(loads(), 2);
  assert.equal((await ask(engine, audio(1))).spans.length, 2);
});

test('a GPU failure or a killed worker loses no audio', { skip: !python && 'Python 3.10 or later is not installed' }, async t => {
  const { engine } = fixture(t); await engine.start(); const store = new Store(':memory:');
  const scheduler = new Scheduler(store, engine, { chunkSeconds: 5, queueChunks: 2, silenceRms: 0, recoveryRetryMs: 5 }); t.after(async () => { await scheduler.close(); store.close(); });
  const send = (id, kind) => { const c = scheduler.channel(id); for (let n = 0; n < 5; n++) scheduler.feed(id, { session_id: c.session_id, epoch: c.timeline_epoch, seq: c.next_seq, pcm: audio(kind, 1000) }); };
  scheduler.start({ stream_id: 'ch1' }); scheduler.start({ stream_id: 'ch2' });
  send('ch1', 2); await until(() => scheduler.metrics.jobs === 1 && !scheduler.busy);
  send('ch2', 5); await until(() => engine.pending); engine.child.kill();
  await until(() => scheduler.metrics.jobs === 2 && !scheduler.busy);
  assert.equal(scheduler.metrics.gaps, 0); assert.equal(scheduler.metrics.errors, 0);
  const rows = store.snapshot(['ch1', 'ch2']).segments; assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.raw_text === '예산은 얼마입니까? 예, 3086건입니다.' && row.recognized_spans.length === 2));
});

// The installed model itself, on the CPU so a running engine keeps the GPU.
const local = existsSync('config.local.json') ? JSON.parse(readFileSync('config.local.json', 'utf8')) : {};
const installed = { python: local.cohere?.python ?? local.diarizationPython, directory: local.cohere?.directory ?? 'bin/cohere', model: local.cohere?.model ?? 'models/cohere-transcribe-2.0-Q8_0.gguf' };
const clip = 'reports/accuracy/test/3926.pcm';
test('the installed model writes Korean speech and nothing over silence or noise', { timeout: 180_000,
  skip: !(installed.python && existsSync(installed.model) && existsSync(join(installed.directory, 'lib', 'transcribe.dll')) && existsSync(clip)) && 'model files are not installed' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jc-cohere-model-')); const engine = new WhisperEngine({ recognizer: 'cohere', device: 'cpu', beam: 2, engineLog: join(dir, 'worker.log'), cohere: installed });
  t.after(async () => { await engine.stop(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  await engine.start(); const pcm = Buffer.alloc(192_000); const file = openSync(clip, 'r'); readSync(file, pcm, 0, pcm.length, 0); closeSync(file);
  const noise = Buffer.alloc(64_000); for (let i = 0; i < noise.length; i += 2) noise.writeInt16LE(Math.round(Math.sin(i * i) * 150), i);
  const speech = await ask(engine, pcm); const text = speech.spans.map(span => span.text).join('');
  assert.match(text, /송창권/); assert.ok(speech.spans.length >= 1 && speech.spans.every(span => span.start_ms >= 0 && span.start_ms <= span.end_ms && span.end_ms <= 6000));
  assert.deepEqual((await ask(engine, Buffer.alloc(64_000))).spans, []); assert.deepEqual((await ask(engine, noise)).spans, []);
});
