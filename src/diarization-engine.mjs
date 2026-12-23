import { spawn } from 'node:child_process';
import { constants, setPriority } from 'node:os';
import { createInterface } from 'node:readline';
import { createReadStream, statSync } from 'node:fs';
import { boundedLog } from './bounded-log.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { diarizationHash } from './diarization.mjs';

const MODEL = 'Nemotron-3-Diarization.q8_0.gguf';

// Speaker labels may arrive late or not at all (2026-12-19 request: transcription and AI correction come first). A diarizer
// process that exits, misses a deadline or answers out of protocol is started again after 2, 4, 8 ... seconds (at most two
// minutes) for as long as the engine runs. Until it is ready, speaker requests fail at once and sentences are stored
// without a live speaker. On 2026-12-21 at 17:40 one request passed the 30-second deadline during a recess; the process was
// killed and never started again, and every capture start was refused for 42 hours while the public status said running.
export class DiarizationEngine {
  constructor(config, { spawnProcess = spawn, verifyModel = null, now = Date.now } = {}) {
    this.config = config; this.ready = false; this.tail = Promise.resolve(); this.queued = 0;
    this.spawnProcess = spawnProcess; this.verifyModel = verifyModel ?? (directory => this.checkModel(directory)); this.now = now;
    this.generation = 0; this.stopping = false; this.restartTimer = null; this.attempts = 0;
    this.stats = { starts: 0, restarts: 0, exits: 0, last_exit: null, last_error: null, ready_ms: null, down_since_ms: null };
  }
  // The model file is hashed once; a restart hashes it again only when its size or modification time changed.
  async checkModel(directory) {
    const file = resolve(directory, MODEL); const { size, mtimeMs } = statSync(file);
    if (this.verified?.size === size && this.verified.mtimeMs === mtimeMs) return;
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(file)) hash.update(bytes);
    if (hash.digest('hex') !== diarizationHash) throw new Error('화자분리 모델 무결성 검사에 실패했습니다.');
    this.verified = { size, mtimeMs };
  }
  // First start. A failure is reported to the caller and the engine keeps trying in the background.
  async start() {
    if (this.stopping) throw new Error('Diarization engine stopped');
    try { return await this.launch(); }
    catch (error) { this.down(error); this.scheduleRestart(); throw error; }
  }
  async launch() {
    const directory = resolve(this.config.diarizationDirectory ?? 'bin/diarization');
    await this.verifyModel(directory);
    const chunk = this.config.diarizationChunkFrames ?? 64;
    if (!Number.isInteger(chunk) || chunk < 6 || chunk > 125) throw new Error('Invalid diarization chunk geometry');
    if (this.stopping) throw new Error('Diarization engine stopped');
    this.log ??= boundedLog(this.config.diarizationLog ?? 'data/diarization.log');
    const child = this.spawnProcess(this.config.diarizationPython ?? 'python', ['-B', '-u', '-s',
      fileURLToPath(new URL('../worker/diarization_stream.py', import.meta.url)), directory, String(chunk)],
    { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child; this.generation++; this.stats.starts++;
    child.stderr?.pipe(this.log, { end: false });
    // The model loads at normal priority and the deadline allows three minutes: on 2026-12-23 at 13:27, with the desktop CPU at
    // 83%, a diarizer already lowered while it loaded missed the 60-second deadline twice. Once ready it gives way to audio
    // input, the Whisper worker and the server, like the talking-face check (src/face-live.mjs).
    const startup = new Promise((resolveReady, reject) => {
      const timer = setTimeout(() => { this.fail(new Error('Diarization startup deadline exceeded'), child); }, this.config.diarizationStartupMs ?? 180_000);
      this.startup = { resolve: value => { clearTimeout(timer); resolveReady(value); }, reject: error => { clearTimeout(timer); reject(error); } };
    });
    child.on('error', error => this.fail(error, child));
    child.on('exit', (code, signal) => this.exited(child, code, signal));
    child.stdin.on('error', error => this.fail(error, child));
    createInterface({ input: child.stdout }).on('line', line => {
      if (this.child !== child) return;
      try {
        if (line.length > 1000000) throw new Error('Diarization reply limit exceeded');
        const reply = JSON.parse(line);
        if (reply.ready && reply.speakers === 8) {
          try { setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* priority is best effort */ }
          this.ready = true; this.metadata = reply; this.stats.ready_ms = this.now(); this.stats.down_since_ms = null;
          this.startup.resolve(reply); return;
        }
        const pending = this.pending;
        if (!pending || reply.id !== pending.id) throw new Error('Diarization reply identity mismatch');
        clearTimeout(pending.timer); this.pending = null;
        if (reply.error) pending.reject(new Error(reply.error));
        else if (reply.key !== pending.key) { pending.reject(new Error('Diarization stream identity mismatch')); this.fail(new Error('Diarization stream identity mismatch'), child); }
        else { this.attempts = 0; pending.resolve(reply); }
      } catch (error) { this.fail(error, child); }
    });
    return startup;
  }
  note(entry) {
    try { process.stderr.write(JSON.stringify({ level: 'warn', ...entry, at: new Date(this.now()).toISOString() }) + '\n'); } catch { /* best effort */ }
  }
  down(error) {
    if (this.ready || this.stats.down_since_ms === null) this.stats.down_since_ms = this.now();
    this.ready = false; this.stats.last_error = error.message;
  }
  // A failure of the current process ends it; its exit starts the next one.
  fail(error, child = this.child) {
    if (child !== this.child) return;
    this.down(error); this.startup?.reject(error);
    if (this.pending) { clearTimeout(this.pending.timer); this.pending.reject(error); this.pending = null; }
    try { child?.kill(); } catch { /* already gone */ }
    if (!child?.pid) this.scheduleRestart();
  }
  exited(child, code, signal) {
    if (this.child !== child) return;
    this.stats.exits++; this.stats.last_exit = { code, signal, at_ms: this.now() };
    if (!this.stopping) this.note({ event: 'diarization.exit', code, signal, error: this.stats.last_error });
    this.fail(new Error('Diarization process exited'), child);
    this.scheduleRestart();
  }
  scheduleRestart() {
    if (this.stopping || this.restartTimer) return;
    const delay = Math.min(this.config.diarizationRestartMaxMs ?? 120_000,
      (this.config.diarizationRestartBaseMs ?? 2000) * 2 ** Math.min(this.attempts, 10));
    this.attempts++;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopping) return;
      this.stats.restarts++;
      this.launch().then(() => this.note({ event: 'diarization.restarted', restarts: this.stats.restarts }))
        .catch(error => { this.down(error); this.scheduleRestart(); });
    }, delay);
    this.restartTimer.unref?.();
  }
  view() {
    return { ready: this.ready, generation: this.generation, starts: this.stats.starts, restarts: this.stats.restarts,
      exits: this.stats.exits, last_exit: this.stats.last_exit, last_error: this.stats.last_error,
      down_since_ms: this.ready ? null : this.stats.down_since_ms, restart_pending: Boolean(this.restartTimer) };
  }
  request(operation, key, pcm = Buffer.alloc(0)) {
    if (!['open', 'push', 'finish', 'close'].includes(operation) || !/^[A-Za-z0-9_:-]{1,200}$/.test(key)
      || pcm.length > 352000 || pcm.length % 2) return Promise.reject(new Error('Invalid diarization request'));
    if (this.queued >= 24) return Promise.reject(new Error('Diarization request queue full'));
    this.queued++;
    const task = this.tail.then(() => {
      if (!this.ready) throw new Error('Diarization engine unavailable');
      const child = this.child;
      return new Promise((resolveReply, reject) => {
        const id = randomUUID();
        const timer = setTimeout(() => { this.fail(new Error('Diarization inference deadline exceeded'), child); }, this.config.diarizationRequestMs ?? 30000);
        this.pending = { id, key, timer, resolve: resolveReply, reject };
        child.stdin.write([id, operation, key, pcm.toString('base64')].join('\t') + '\n', error => { if (error) this.fail(error, child); });
      });
    }).finally(() => { this.queued--; });
    this.tail = task.catch(() => {});
    return task;
  }
  async stop() {
    this.stopping = true; clearTimeout(this.restartTimer); this.restartTimer = null;
    await this.tail;
    const child = this.child;
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit'); child.stdin.end();
      const timer = setTimeout(() => child.kill(), 5000);
      await exited; clearTimeout(timer);
    }
    this.ready = false; this.log?.end();
  }
}
