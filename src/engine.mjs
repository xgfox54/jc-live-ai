import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boundedLog } from './bounded-log.mjs';

const unavailable = message => Object.assign(new Error(message), { code: 'ENGINE_UNAVAILABLE' });
const filled = value => typeof value === 'string' && value.trim() !== '';
// config.recognizer selects the transcription worker at engine start: 'whisper' (default; config.worker and config.model) or
// 'cohere' (config.cohere). Both speak the same line protocol, so changing this one value and restarting the engine goes back.
export function checkRecognizer(config) {
  const recognizer = config.recognizer ?? 'whisper';
  if (!['whisper', 'cohere'].includes(recognizer)) throw new Error('Invalid recognizer');
  if (recognizer === 'cohere' && !['python', 'directory', 'model'].every(key => filled(config.cohere?.[key])))
    throw new Error('The cohere recognizer needs cohere.python, cohere.directory and cohere.model');
  return recognizer;
}
export const recognizerModel = config => basename((config.recognizer === 'cohere' ? config.cohere?.model : config.model) ?? '');
export function recognizerCommand(config) {
  if (checkRecognizer(config) === 'cohere') return { command: config.cohere.python, args: ['-I', '-B', '-u', '-X', 'utf8',
    fileURLToPath(new URL('../worker/cohere_worker.py', import.meta.url)), resolve(config.cohere.directory), resolve(config.cohere.model), config.device] };
  return { command: config.worker, args: [config.model, String(config.beam), config.device, ...(config.flashAttention === true ? ['flash'] : [])] };
}
// Runs the worker selected by config.recognizer. The name dates from when Whisper was the only one.
export class WhisperEngine {
  constructor(config) {
    this.config = config; this.ready = false; this.pending = null; this.metadata = null;
    this.stopping = false; this.restartAttempts = 0;
  }
  async start() {
    if (this.stopping) throw unavailable('Engine stopped');
    const started = Date.now();
    this.log?.end(); this.log = boundedLog(this.config.engineLog);
    const { command, args } = recognizerCommand(this.config);
    const child = spawn(command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], shell: false });
    this.child = child;
    child.stderr.pipe(this.log);
    const ready = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.fail(unavailable('Model startup timeout')); child.kill();
      }, this.config.startupTimeoutMs ?? 180_000);
      this.startup = { resolve: value => { clearTimeout(timeout); resolve(value); },
        reject: error => { clearTimeout(timeout); reject(error); } };
    });
    const failed = error => {
      if (this.child !== child) return;
      this.fail(unavailable(error.message)); this.restart();
    };
    child.on('error', failed);
    child.on('exit', (code, signal) => failed(new Error(`Inference process exited: ${code ?? signal}`)));
    child.stdin.on('error', error => { failed(error); child.kill(); });
    createInterface({ input: child.stdout }).on('line', line => {
      if (this.child !== child || this.stopping) return;
      try {
        const reply = JSON.parse(line);
        if (reply.ready) {
          this.ready = true; this.metadata = { ...reply, startup_ms: Date.now() - started };
          this.startup.resolve(this.metadata); return;
        }
        if (reply.id !== this.pending?.id) return;
        const pending = this.pending; this.pending = null; clearTimeout(pending.timer);
        if (reply.error) pending.reject(new Error(reply.error));
        else { this.restartAttempts = 0; pending.resolve(reply); }
      } catch (error) { failed(new Error('Invalid inference reply', { cause: error })); child.kill(); }
    });
    return ready;
  }
  fail(error) {
    this.ready = false; this.startup?.reject(error);
    if (this.pending) { clearTimeout(this.pending.timer); this.pending.reject(error); this.pending = null; }
  }
  restart() {
    if (this.stopping || !this.metadata || this.restartTimer) return;
    // After restartLimit failed starts in a row (about three minutes with the defaults) the worker is left stopped and the
    // engine is told, so the process ends with an error and the desktop watchdog starts it again (scripts/start-cloudflare.ps1).
    // Before 2026-12-23 the process kept answering HTTP without a worker and nothing started it again.
    if (this.restartAttempts >= (this.config.restartLimit ?? 8)) {
      if (!this.exhausted) { this.exhausted = true; this.onExhausted?.(new Error('Transcription worker restart limit reached')); }
      return;
    }
    const delay = Math.min(this.config.restartMaxMs ?? 60_000,
      (this.config.restartBaseMs ?? 1000) * 2 ** this.restartAttempts++);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.stopping) this.start().catch(() => this.restart());
    }, delay);
  }
  transcribe(job) {
    if (!this.ready || this.pending) return Promise.reject(unavailable('Engine unavailable'));
    return new Promise((resolve, reject) => {
      const id = randomUUID(); const child = this.child;
      const timer = setTimeout(() => {
        this.fail(unavailable('Inference deadline exceeded')); child.kill();
      }, this.config.inferenceTimeoutMs ?? 90_000);
      this.pending = { id, timer, resolve, reject };
      const decode = this.config.decode ? { decode: this.config.decode } : {};
      child.stdin.write(JSON.stringify({ id, pcm: job.pcm.toString('base64'), prompt: job.prompt, ...decode }) + '\n',
        error => { if (error) { this.fail(unavailable(error.message)); child.kill(); } });
    });
  }
  async stop() {
    this.stopping = true; clearTimeout(this.restartTimer);
    this.fail(unavailable('Engine stopped'));
    const child = this.child;
    if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) { this.log?.end(); return; }
    await new Promise(resolve => {
      const timer = setTimeout(() => child.kill(), 3000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      child.stdin.end();
    });
    this.log?.end();
  }
}
export class EnginePool {
  constructor(config, count = config.workers ?? 1) {
    this.engines = Array.from({ length: count }, (_, index) =>
      new WhisperEngine(index ? { ...config, engineLog: config.engineLog + '.' + index } : config));
  }
  set onExhausted(callback) { for (const engine of this.engines) engine.onExhausted = callback; }
  get capacity() { return this.engines.length; }
  get available() { return this.engines.filter(engine => engine.ready && !engine.pending).length; }
  get ready() { return this.engines.some(engine => engine.ready); }
  get metadata() { return this.engines[0].metadata && { ...this.engines[0].metadata, workers: this.engines.length }; }
  async start() { await Promise.all(this.engines.map(engine => engine.start())); return this.metadata; }
  transcribe(job) {
    const engine = this.engines.find(item => item.ready && !item.pending);
    return engine ? engine.transcribe(job) : Promise.reject(unavailable('Engine unavailable'));
  }
  async stop() { await Promise.all(this.engines.map(engine => engine.stop())); }
}
