import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { replaySegment, replayVideoSegments } from './council.mjs';
import { speakerReviewPython, speakingCapture } from './speaker-acoustics.mjs';
import { videoOffsets, videoShift } from './video-alignment.mjs';
import { personKey } from './person-key.mjs';

// Face check of the post-meeting speaker review (2026-12-19). Two seconds of the council replay around a sentence (picture at
// 25 frames per second and its sound) go to worker/face_review.py, which finds the faces (YuNet), names them against the
// reference photographs (SFace) and scores which face is talking (Light-ASD, audio and picture together).
// Reference photographs: the council's member list and the official portraits of director-level officials and above on the
// provincial, Jeju City and Seogwipo City web sites (scripts/face-gallery.mjs), plus faces enrolled here from earlier
// meetings where the speaker was named by text evidence. Photographs and faces stay on this PC (data/, review_state).
export const FACE_METHOD = 'yunet-sface-lightasd-v1';
export const FACE_MODELS = Object.freeze({
  detector: { file: 'models/face_detection_yunet_2023mar.onnx', sha256: '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4',
    url: 'https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx' },
  recognizer: { file: 'models/face_recognition_sface_2021dec.onnx', sha256: '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79',
    url: 'https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models/face_recognition_sface/face_recognition_sface_2021dec.onnx' },
  talking: { file: 'light-asd/pretrain_AVA_CVPR.model', sha256: 'd44bc3ea7baa8e0946fa3921311714a630ed8b90a1928fab0dbe30d918909317',
    url: 'https://raw.githubusercontent.com/Junhua-Liao/Light-ASD/ed38c232de5efe0261dbd68627c0ade7cdfe14eb/weight/pretrain_AVA_CVPR.model' },
});
// A face names a sentence when it is the face scored most likely to be talking, that score is positive (Light-ASD's own
// decision line), it is at least 4% of the picture's long side (people seated at the back are smaller), and it matches one
// person's references at 0.45 or more with a lead of 0.08 over the next person. On 750 sentences of three meetings with gold
// names from the official minutes (2026-11-24 and 25) every face named this way was the speaker; see docs/speaker-review.md.
export const FACE_RULES = Object.freeze({ similarity: 0.45, margin: 0.08, talking: 0, size: 0.04, perGroup: 8, unclustered: 120, maxClips: 360,
  groupVotes: 2, groupShare: 0.7, assignPurity: 0.7, enrollTalking: 0.5, profileVectors: 16 });

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const clean = feature => !feature.mixed && feature.voiced_s >= 2;
// The person a clip shows talking, or null.
export function clipSpeaker(clip, rules = FACE_RULES) {
  const tracks = (clip?.tracks ?? []).filter(track => Number.isFinite(track.talking) && track.size >= rules.size)
    .sort((a, b) => b.talking - a.talking);
  const top = tracks[0];
  if (!top || top.talking < rules.talking || !top.best?.key) return null;
  if (!(top.best.similarity >= rules.similarity) || top.best.similarity - (top.second?.similarity ?? 0) < rules.margin) return null;
  return { key: top.best.key, similarity: top.best.similarity, talking: top.talking };
}
// Names from the face check: each checked sentence its own talking face, and a voice group the person most of its checked
// sentences show talking (at least two of them and 70%). people maps a reference key to { name, role, title }.
// A named sentence takes the person key of the rest of the review (src/person-key.mjs); the reference key stays in face_key.
// Before 2026-12-25 the reference key (person:<role>:<name>) was the sentence key, and the public data check refused the
// minutes of 15 meetings.
export function faceNames(clips, features, people, rules = FACE_RULES) {
  const out = {}; const cluster = new Map((features ?? []).map(feature => [feature.segment_id, feature]));
  const votes = new Map();
  for (const clip of clips ?? []) {
    const speaker = clipSpeaker(clip, rules); const person = speaker && people[speaker.key];
    const feature = cluster.get(clip.segment_id);
    if (feature) { const list = votes.get(feature.cluster) ?? []; list.push(person ? speaker.key : null); votes.set(feature.cluster, list); }
    if (!person) continue;
    out[clip.segment_id] = { ...person, key: personKey(person.name), face_key: speaker.key, method: 'face', similarity: speaker.similarity, talking: speaker.talking, via: 'sentence' };
  }
  for (const [group, list] of votes) {
    const decided = list.filter(Boolean); if (decided.length < rules.groupVotes) continue;
    const counts = new Map(); for (const key of decided) counts.set(key, (counts.get(key) ?? 0) + 1);
    const [key, count] = [...counts].sort((a, b) => b[1] - a[1])[0];
    if (count < rules.groupVotes || count / decided.length < rules.groupShare) continue;
    for (const feature of features) {
      if (feature.cluster !== group || out[feature.segment_id] || !(clean(feature) || feature.purity >= rules.assignPurity)) continue;
      out[feature.segment_id] = { ...people[key], key: personKey(people[key].name), face_key: key, method: 'face', via: 'group', group, votes: count, checked: decided.length };
    }
  }
  return out;
}
// Faces of people named by text evidence or by the administrator, kept for later meetings: the face scored clearly talking
// (logit at least 0.5, no other face talking) in a sentence with such a name. A face that matches another person's references
// better than the named person's is not kept.
export function enrollFaces(profiles, clips, confirmed, meetingId, rules = FACE_RULES) {
  const next = structuredClone(profiles ?? { version: 1, people: {} }); next.people ??= {};
  for (const clip of clips ?? []) {
    const identity = confirmed[clip.segment_id]; if (!identity?.name) continue;
    const tracks = (clip.tracks ?? []).filter(track => Number.isFinite(track.talking) && track.size >= rules.size).sort((a, b) => b.talking - a.talking);
    const [top, second] = tracks;
    if (!top?.vector || top.talking < rules.enrollTalking || (second && second.talking >= rules.talking)) continue;
    const key = 'person:' + identity.role + ':' + identity.name;
    if (top.best?.key && top.best.similarity >= rules.similarity && top.best.key !== key) continue;
    const entry = next.people[key] ?? { name: identity.name, role: identity.role, title: identity.title ?? null, vectors: [] };
    entry.vectors = [...entry.vectors, { vector: top.vector, meeting: meetingId, segment_id: clip.segment_id }].slice(-rules.profileVectors);
    entry.updated_ms = Date.now(); next.people[key] = entry;
  }
  return next;
}
// Evenly spread sentences: up to perGroup per voice group, and sentences without a voice group.
export function pickSentences(rows, features, rules = FACE_RULES) {
  const feature = new Map((features ?? []).map(item => [item.segment_id, item]));
  const groups = new Map(); const loose = [];
  for (const row of rows) {
    const item = feature.get(row.segment_id);
    if (item && clean(item)) { const list = groups.get(item.cluster) ?? []; list.push(row); groups.set(item.cluster, list); }
    else if (!item && row.end_ms - row.start_ms >= 2000) loose.push(row);
  }
  const spread = (list, n) => { const count = Math.min(n, list.length); return Array.from({ length: count }, (_, i) => list[Math.floor((i + 0.5) * list.length / count)]); };
  const picked = [...[...groups.values()].flatMap(list => spread(list, rules.perGroup)), ...spread(loose, rules.unclustered)];
  return spread(picked, rules.maxClips);
}
const run = (command, args, signal, timeoutMs = 600_000, onLine = () => {}) => new Promise((done, reject) => {
  const child = spawn(command, args, { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  let tail = ''; let errors = ''; child.stderr.on('data', part => { errors = (errors + part).slice(-600); }); const stop = () => child.kill(); signal?.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(stop, timeoutMs); timer.unref();
  child.stdout.on('data', part => { tail = (tail + part).slice(-4096); let at; while ((at = tail.indexOf('\n')) >= 0) { onLine(tail.slice(0, at)); tail = tail.slice(at + 1); } });
  child.once('error', reject);
  child.once('close', code => { clearTimeout(timer); signal?.removeEventListener('abort', stop); code === 0 && !signal?.aborted ? done() : reject(signal?.reason ?? new Error(command.split(/[\\/]/).at(-1) + ' failed: ' + code + ' ' + errors.trim().split(/\r?\n/).at(-1))); });
});

export class FaceReview {
  constructor({ registry, review, config, scheduler, fetchImpl = fetch }) { Object.assign(this, { registry, review, config, scheduler, fetchImpl }); }
  root() { return resolve(this.config.faceReviewDirectory ?? 'bin/face-review'); }
  galleryFolder() { return resolve(this.config.faceGalleryDirectory ?? 'data/face-gallery'); }
  paths() { return { python: speakerReviewPython(this.config), ...Object.fromEntries(Object.entries(FACE_MODELS).map(([key, model]) => [key, resolve(this.root(), model.file)])) }; }
  available() {
    if (this.config.faceReview === false) return false;
    const paths = this.paths(); return Object.values(paths).every(existsSync) && existsSync(resolve(this.galleryFolder(), 'manifest.json'));
  }
  // Reference people: official photographs from the manifest and faces enrolled in earlier meetings.
  gallery() {
    const manifest = JSON.parse(readFileSync(resolve(this.galleryFolder(), 'manifest.json'), 'utf8'));
    const people = {}; const request = new Map();
    for (const person of manifest.people ?? []) {
      if (!person.file) continue;
      const key = 'person:' + person.role + ':' + person.name;
      people[key] = { name: person.name, role: person.role, title: person.title ?? null };
      const entry = request.get(key) ?? { key, images: [], vectors: [] }; entry.images.push(resolve(this.galleryFolder(), person.file)); request.set(key, entry);
    }
    for (const [key, profile] of Object.entries(this.review.get('face-profiles')?.people ?? {})) {
      people[key] ??= { name: profile.name, role: profile.role, title: profile.title ?? null };
      const entry = request.get(key) ?? { key, images: [], vectors: [] }; entry.vectors.push(...profile.vectors.map(item => item.vector)); request.set(key, entry);
    }
    return { people, request: [...request.values()], hash: sha256(JSON.stringify([...request.values()].map(item => [item.key, item.images.length, item.vectors.length]))
      + JSON.stringify((manifest.people ?? []).map(person => person.sha256))) };
  }
  async prepare(id, rows, features, sourceHash, signal, progress = () => {}) {
    if (!this.available()) return { phase: 'unconfigured', clips: [] };
    const record = this.registry.get(id);
    if (!record?.replay_url) return { phase: 'unavailable', reason: 'no-replay', clips: [] };
    const offsets = videoOffsets(this.registry.reviewState('video-alignment:' + id), this.registry.sessions(id), rows);
    if (!offsets.size) return { phase: 'unavailable', reason: 'no-alignment', clips: [] };
    const gallery = this.gallery();
    const picks = pickSentences(rows.filter(row => offsets.has(row.session_id)), features).flatMap(row => {
      const shift = videoShift(offsets.get(row.session_id), row.start_ms, row.end_ms);
      return shift === null ? [] : [{ segment_id: row.segment_id, at_ms: Math.round((row.start_ms + row.end_ms) / 2 + shift) }];
    });
    const signature = sha256(JSON.stringify([FACE_METHOD, FACE_RULES, sourceHash, gallery.hash, record.replay_url, picks]));
    const previous = this.review.get('face-review:' + id);
    if (previous?.signature === signature && previous.phase === 'complete') return previous;
    if (!picks.length) return { phase: 'unavailable', reason: 'no-sentences', clips: [] };
    if (speakingCapture(this.scheduler)) throw Object.assign(new Error('Live capture has priority'), { code: 'CAPTURE_PRIORITY' });
    const paths = this.paths();
    for (const [key, model] of Object.entries(FACE_MODELS)) if (sha256(await readFile(paths[key])) !== model.sha256) throw new Error('Face model integrity failed');
    const directory = resolve(this.config.analysisDirectory ?? 'data/analysis', 'face-' + randomUUID()); await mkdir(directory, { recursive: true });
    try {
      const segments = await replayVideoSegments(record.replay_url, { signal, fetchImpl: this.fetchImpl });
      const ffmpeg = resolve(this.config.ffmpeg ?? 'bin/ffmpeg.exe'); const clips = []; const cache = new Map(); let downloaded = 0;
      for (const [index, pick] of picks.entries()) {
        signal.throwIfAborted();
        if (speakingCapture(this.scheduler)) throw Object.assign(new Error('Live capture has priority'), { code: 'CAPTURE_PRIORITY' });
        const segment = segments.find(item => pick.at_ms >= item.start_ms && pick.at_ms < item.start_ms + item.duration_ms);
        if (!segment || segment.duration_ms < 2000) continue;
        let file = cache.get(segment.url);
        if (!file) {
          file = resolve(directory, 'segment-' + downloaded++ + '.ts'); await writeFile(file, await replaySegment(segment.url, signal, this.fetchImpl));
          // Neighbouring sentences often share a segment; only the last few are kept on disk.
          cache.set(segment.url, file); if (cache.size > 6) { const [oldest, path] = cache.entries().next().value; cache.delete(oldest); await rm(path, { force: true }); }
        }
        const offset = Math.min(Math.max(0, pick.at_ms - segment.start_ms - 1000), segment.duration_ms - 2000) / 1000;
        const clipDirectory = resolve(directory, 'clip-' + index); await mkdir(clipDirectory);
        await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-ss', offset.toFixed(2), '-t', '2', '-vf', 'fps=25,scale=1280:-2', '-q:v', '4',
          resolve(clipDirectory, '%03d.jpg'), '-ss', offset.toFixed(2), '-t', '2', '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', resolve(clipDirectory, 'sound.wav')], signal, 60_000);
        const frames = (await readdir(clipDirectory)).filter(name => name.endsWith('.jpg')).sort().map(name => resolve(clipDirectory, name));
        if (frames.length >= 10 && existsSync(resolve(clipDirectory, 'sound.wav'))) clips.push({ id: pick.segment_id, frames, audio: resolve(clipDirectory, 'sound.wav') });
        progress({ stage: 'video', completed: index + 1, total: picks.length });
      }
      const requestFile = resolve(directory, 'request.json'); const outputFile = resolve(directory, 'result.json');
      await writeFile(requestFile, JSON.stringify({ detector: paths.detector, recognizer: paths.recognizer, talking: paths.talking,
        threads: this.config.faceReviewThreads ?? 2, gallery: gallery.request, clips }), { flag: 'wx' });
      await run(paths.python, ['-B', '-u', '-s', fileURLToPath(new URL('../worker/face_review.py', import.meta.url)), requestFile, outputFile], signal, 7_200_000, line => {
        try { const value = JSON.parse(line); if (Number.isFinite(value.completed)) progress({ stage: 'faces', ...value }); } catch { /* progress only */ }
      });
      const raw = JSON.parse(await readFile(outputFile, 'utf8'));
      // Vectors are kept only for the face scored most likely to be talking, for enrollment (enrollFaces).
      const kept = raw.clips.map(clip => ({ segment_id: clip.id, tracks: clip.tracks.map((track, index) => {
        const { vector, ...rest } = track; return index === 0 ? track : rest; }) }));
      const result = { method: FACE_METHOD, phase: 'complete', signature, source_hash: sourceHash, gallery_hash: gallery.hash, checked: picks.length,
        clips: kept, people: gallery.people, references: raw.gallery.filter(item => item.embedded).length, updated_ms: Date.now() };
      this.review.save('face-review:' + id, result);
      return result;
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
}
