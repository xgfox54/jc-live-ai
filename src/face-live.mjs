import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { constants, setPriority } from 'node:os';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { FaceReview, clipSpeaker } from './face-review.mjs';
import { validateMediaUrl } from './youtube.mjs';
import { videoId } from './validate.mjs';

// Speaker names during a meeting (2026-12-19). Every few seconds one collected channel is checked: two seconds of its live
// stream (picture and sound) from about fifteen seconds behind the live edge go to worker/face_live.py, which finds that
// sound in the session recording (placing the clip on the session clock), and finds, names and scores the talking face as
// the post-meeting check does (src/face-review.mjs). A talking face that matches one reference names the sentence it falls
// in; a live speaker number that two or more recent checks gave the same person (70%) names that number's next sentences.
// Live numbers are reused for other people within a meeting, so only checks from the last five minutes count.
export const FACE_LIVE = Object.freeze({ intervalMs: 12_000, lagMs: 15_000, searchMs: 120_000, locate: 0.5, keepMs: 600_000,
  voteMs: 300_000, votes: 2, share: 0.7, idleMs: 600_000, width: 854 });

// The decision whose clip middle falls inside a sentence.
export function clipDecision(decisions, segment) {
  return (decisions ?? []).filter(item => item.session_id === segment.session_id && item.mid_ms >= segment.start_ms && item.mid_ms <= segment.end_ms)
    .sort((a, b) => b.similarity - a.similarity)[0] ?? null;
}
// The person most recent checks name for a live speaker number, or null.
export function numberName(votes, now, rules = FACE_LIVE) {
  const recent = (votes ?? []).filter(vote => now - vote.at <= rules.voteMs);
  if (recent.length < rules.votes) return null;
  const counts = new Map(); for (const vote of recent) counts.set(vote.key, (counts.get(vote.key) ?? 0) + 1);
  const [key, count] = [...counts].sort((a, b) => b[1] - a[1])[0];
  if (count < rules.votes || count / recent.length < rules.share || recent.at(-1).key !== key) return null;
  return recent.findLast(vote => vote.key === key).identity;
}
const speakerNumber = segment => segment.speaker_state === 'assigned' && segment.speaker_id && segment.speaker_scope ? segment.speaker_scope + ':' + segment.speaker_id : null;
const LIVE_SOURCE = /^https:\/\/vod\.council\.jeju\.kr\/live\/[A-Za-z0-9_]+\/(?:playlist|chunklist[A-Za-z0-9_]*)\.m3u8$/;
// A YouTube live playlist lists about an hour of one-second segments with long addresses (3.6 MB on 2026-12-19).
const fetchText = async (url, signal, limit = 8_388_608) => {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) });
  if (!response.ok) throw new Error('Live playlist request failed: ' + response.status);
  const text = await response.text(); if (text.length > limit) throw new Error('Live playlist too large'); return text;
};
const fetchBytes = async (url, signal) => {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) });
  if (!response.ok) throw new Error('Live segment request failed: ' + response.status);
  const bytes = Buffer.from(await response.arrayBuffer()); if (bytes.length > 33_554_432) throw new Error('Live segment too large'); return bytes;
};
export function playlistEntries(text, base) {
  const entries = []; let duration = null; const sequence = Number(text.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/)?.[1] ?? 0);
  for (const line of text.split(/\r?\n/).map(item => item.trim())) {
    const length = line.match(/^#EXTINF:([\d.]+)/); if (length) { duration = Number(length[1]); continue; }
    if (!line || line.startsWith('#')) continue;
    entries.push({ url: new URL(line, base).href, duration_ms: Math.round((duration ?? 0) * 1000), sequence: sequence + entries.length }); duration = null;
  }
  return entries;
}
const ytFormat = (config, page, format, signal) => new Promise((done, reject) => {
  const child = spawn(config.ytdlp, ['--ignore-config', '--no-plugin-dirs', '--no-playlist', '--no-progress', '--socket-timeout', '15', '--retries', '1',
    '--js-runtimes', 'node:' + process.execPath, '--skip-download', '-f', format, '--get-url', page], { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'ignore'], signal });
  let output = ''; const timer = setTimeout(() => child.kill(), 60000);
  child.stdout.on('data', part => { output += part; if (output.length > 32768) child.kill(); });
  child.once('error', reject);
  child.once('close', code => { clearTimeout(timer); const lines = output.trim().split(/\r?\n/);
    code === 0 && lines.length === 1 ? validateMediaUrl(lines[0]).then(done, reject) : reject(new Error('YouTube live format unavailable')); });
});

export class FaceLive {
  constructor({ store, scheduler, config, review, registry }) {
    Object.assign(this, { store, scheduler, config, review, registry });
    this.faces = new FaceReview({ registry, review, config, scheduler });
    this.decisions = []; this.votes = new Map(); this.voted = new Set(); this.sources = new Map(); this.last = new Map();
    this.metrics = { checks: 0, located: 0, named: 0, numbered: 0, failures: 0 };
    this.onEvent = event => { if (event.kind === 'segment') this.apply(event.payload); };
  }
  available() { return this.config.faceLive !== false && this.faces.available(); }
  start() {
    if (!this.available()) return false;
    this.store.on('event', this.onEvent);
    this.timer = setInterval(() => this.tick().catch(() => {}), 3000); this.timer.unref(); return true;
  }
  async close() { clearInterval(this.timer); this.store.off('event', this.onEvent); this.closed = true; this.controller?.abort(); this.worker?.kill(); this.worker = null; }
  view() { return { enabled: Boolean(this.timer), worker: Boolean(this.worker), ...this.metrics }; }
  async tick() {
    if (this.busy || this.closed) return;
    const now = Date.now();
    const running = this.scheduler.states().filter(state => state.state === 'running' && !state.input_stale && (state.timeline_epoch ?? 0) === 0);
    if (!running.length) { if (this.worker && now - (this.usedAt ?? 0) > FACE_LIVE.idleMs) { this.worker.kill(); this.worker = null; } return; }
    const due = running.filter(state => now - (this.last.get(state.stream_id) ?? 0) >= FACE_LIVE.intervalMs)
      .sort((a, b) => (this.last.get(a.stream_id) ?? 0) - (this.last.get(b.stream_id) ?? 0))[0];
    if (!due) return;
    this.busy = true; this.last.set(due.stream_id, now); this.controller = new AbortController();
    try { await this.check(due, this.controller.signal); }
    catch { this.metrics.failures++; this.sources.delete(due.session_id); }
    finally { this.busy = false; this.usedAt = Date.now(); this.decisions = this.decisions.filter(item => Date.now() - item.at <= FACE_LIVE.keepMs); }
  }
  async ask(request) {
    if (!this.worker) {
      const paths = this.faces.paths();
      const child = spawn(paths.python, ['-B', '-u', '-s', fileURLToPath(new URL('../worker/face_live.py', import.meta.url))], { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'] });
      try { setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* priority is best effort */ }
      const waiting = []; child.waiting = waiting;
      createInterface({ input: child.stdout }).on('line', line => { const next = waiting.shift(); try { next?.resolve(JSON.parse(line)); } catch (error) { next?.reject(error); } });
      child.once('exit', () => { for (const item of waiting.splice(0)) item.reject(new Error('Face check stopped')); if (this.worker === child) this.worker = null; });
      this.worker = child; this.galleryHash = null;
    }
    const gallery = this.faces.gallery();
    if (this.galleryHash !== gallery.hash) {
      const paths = this.faces.paths();
      await this.send({ type: 'gallery', detector: paths.detector, recognizer: paths.recognizer, talking: paths.talking, threads: this.config.faceLiveThreads ?? 2, gallery: gallery.request });
      this.galleryHash = gallery.hash; this.people = gallery.people;
    }
    return this.send(request);
  }
  send(request) {
    const child = this.worker;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error('Face check timed out')); }, 120_000);
      child.waiting.push({ resolve: value => { clearTimeout(timer); resolvePromise(value); }, reject: error => { clearTimeout(timer); reject(error); } });
      child.stdin.write(JSON.stringify(request) + '\n');
    });
  }
  // The live stream of a session: council HLS, or YouTube's video-only and audio-only renditions (one-second segments with
  // shared sequence numbers). Resolved addresses are kept for twenty minutes.
  async source(state, signal) {
    const cached = this.sources.get(state.session_id); if (cached && Date.now() - cached.at < 1_200_000) return cached;
    const stream = this.store.streams().find(item => item.stream_id === state.stream_id); if (!stream) throw new Error('Unknown stream');
    let source;
    if (stream.resolved_kind === 'hls' && LIVE_SOURCE.test(stream.media_url ?? '')) source = { kind: 'hls', url: stream.media_url };
    else if (stream.video_id && videoId('https://www.youtube.com/watch?v=' + stream.video_id) && this.config.ytdlp) {
      const page = 'https://www.youtube.com/watch?v=' + stream.video_id;
      source = { kind: 'youtube', video: await ytFormat(this.config, page, '231/230/232/best[height<=720]', signal), audio: await ytFormat(this.config, page, '234/233/bestaudio', signal) };
    } else throw new Error('No live picture for this channel');
    source.at = Date.now(); this.sources.set(state.session_id, source); return source;
  }
  async check(state, signal) {
    const pcm = resolve(this.config.recordings ?? 'data/recordings', state.stream_id, state.session_id, 'audio.pcm');
    if (!existsSync(pcm)) return;
    const source = await this.source(state, signal);
    const directory = resolve(this.config.analysisDirectory ?? 'data/analysis', 'face-live-' + randomUUID()); await mkdir(directory, { recursive: true });
    try {
      const inputs = []; let offset = 0;
      if (source.kind === 'youtube') {
        const video = playlistEntries(await fetchText(source.video, signal), source.video); const audio = playlistEntries(await fetchText(source.audio, signal), source.audio);
        const lastShared = Math.min(video.at(-1)?.sequence ?? -1, audio.at(-1)?.sequence ?? -1);
        const step = Math.max(1, video.at(-1)?.duration_ms || 1000); const first = lastShared - Math.ceil(FACE_LIVE.lagMs / step);
        const pick = (list, from) => list.filter(item => item.sequence >= from && item.sequence < from + Math.ceil(2000 / step));
        const parts = [pick(video, first), pick(audio, first)];
        if (parts.some(list => list.length < Math.ceil(2000 / step))) return;
        for (const [index, list] of parts.entries()) {
          const file = resolve(directory, index ? 'audio.bin' : 'video.bin'); const chunks = [];
          for (const item of list) chunks.push(await fetchBytes(item.url, signal));
          await writeFile(file, Buffer.concat(chunks)); inputs.push('-i', file);
        }
      } else {
        let playlist = await fetchText(source.url, signal); let base = source.url;
        if (/#EXT-X-STREAM-INF/.test(playlist)) { base = playlistEntries(playlist, source.url)[0]?.url; if (!base || !LIVE_SOURCE.test(base)) throw new Error('Unexpected live playlist'); playlist = await fetchText(base, signal); }
        const entries = playlistEntries(playlist, base); let behind = 0; let chosen = null;
        for (const entry of [...entries].reverse()) { behind += entry.duration_ms; if (behind >= FACE_LIVE.lagMs && entry.duration_ms >= 2000) { chosen = entry; break; } }
        if (!chosen || new URL(chosen.url).origin !== 'https://vod.council.jeju.kr') return;
        const file = resolve(directory, 'segment.ts'); await writeFile(file, await fetchBytes(chosen.url, signal)); inputs.push('-i', file);
        offset = Math.max(0, chosen.duration_ms / 2 - 1000) / 1000;
      }
      const audioInput = source.kind === 'youtube' ? '1:a' : '0:a';
      await new Promise((done, reject) => {
        const child = spawn(resolve(this.config.ffmpeg ?? 'bin/ffmpeg.exe'), ['-hide_banner', '-loglevel', 'error', '-y', ...inputs,
          '-map', '0:v', '-ss', offset.toFixed(2), '-t', '2', '-vf', 'fps=25,scale=' + FACE_LIVE.width + ':-2', '-q:v', '4', resolve(directory, '%03d.jpg'),
          '-map', audioInput, '-ss', offset.toFixed(2), '-t', '2', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', resolve(directory, 'sound.wav')],
        { windowsHide: true, shell: false, stdio: 'ignore', signal });
        child.once('error', reject); child.once('close', code => code === 0 ? done() : reject(new Error('Live clip extraction failed')));
      });
      const frames = (await readdir(directory)).filter(name => name.endsWith('.jpg')).sort().map(name => resolve(directory, name));
      if (frames.length < 10) return;
      const to_ms = Math.floor(statSync(pcm).size / 32);
      const reply = await this.ask({ type: 'clip', id: state.session_id, frames, audio: resolve(directory, 'sound.wav'), pcm, from_ms: Math.max(0, to_ms - FACE_LIVE.searchMs), to_ms });
      this.metrics.checks++;
      if (reply.type !== 'clip' || !(reply.locate?.score >= FACE_LIVE.locate)) return;
      this.metrics.located++;
      const speaker = clipSpeaker({ tracks: reply.tracks }); const person = speaker && this.people?.[speaker.key];
      if (!person) return;
      const decision = { session_id: state.session_id, mid_ms: reply.locate.at_ms + 1000, key: speaker.key, similarity: speaker.similarity, at: Date.now(),
        identity: { ...person, key: speaker.key, via: 'clip', similarity: speaker.similarity } };
      this.decisions.push(decision); this.metrics.named++;
      for (const segment of this.store.segments({ stream: state.stream_id, session: state.session_id, limit: 40 }).items)
        if (segment.start_ms <= decision.mid_ms && segment.end_ms >= decision.mid_ms) this.apply(segment);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
  // Names one stored sentence from a clip that fell in it, or from its live speaker number.
  apply(segment) {
    if (!segment?.segment_id || (segment.timeline_epoch ?? 0) !== 0) return;
    const number = speakerNumber(segment); const decision = clipDecision(this.decisions, segment);
    if (decision && number && !this.voted.has(segment.segment_id)) {
      this.voted.add(segment.segment_id); const list = this.votes.get(number) ?? []; list.push({ key: decision.key, identity: decision.identity, at: Date.now() });
      this.votes.set(number, list.slice(-12));
    }
    if (segment.live_speaker) return;
    const identity = decision?.identity ?? (number ? numberName(this.votes.get(number), Date.now()) && { ...numberName(this.votes.get(number), Date.now()), via: 'speaker-number' } : null);
    if (!identity) return;
    try { if (this.store.annotateLiveSpeaker(segment.segment_id, identity) && identity.via === 'speaker-number') this.metrics.numbered++; } catch { /* the sentence changed; the next event retries */ }
  }
}
