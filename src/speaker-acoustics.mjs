import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { spawn, execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// v2 (2026-12-15): recordings over six hours in equal windows, per-sentence voice changes (turns).
export const ACOUSTIC_METHOD = 'offline-pyannote-windowed-v2';
export const SPEAKER_MODELS = Object.freeze({
  segmentation: '220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079',
  embedding: '5ef208a9da1453335308a6b6f4e6dfbd7e183a38b604de0a57664f45d257fe94',
});
export const cosine = (a, b) => {
  if (!a?.length || a.length !== b?.length) return -1;
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; aa += a[i] ** 2; bb += b[i] ** 2; }
  return aa && bb ? dot / Math.sqrt(aa * bb) : -1;
};
export function acousticFeatures(raw, rows) {
  if (!raw || raw.method !== ACOUSTIC_METHOD || !Array.isArray(raw.features) || raw.features.length > rows.length) throw new Error('Invalid acoustic result');
  const known = new Map(rows.map(row => [row.segment_id, row])); const seen = new Set();
  return raw.features.map(item => {
    const row = known.get(item.segment_id);
    if (!row || seen.has(item.segment_id) || item.session_id !== row.session_id || (row.timeline_epoch ?? 0) !== 0
      || typeof item.cluster !== 'string' || !/^voice-[0-9]{1,5}$/.test(item.cluster)
      || !Number.isFinite(item.voiced_s) || item.voiced_s < 0 || item.voiced_s > (row.end_ms - row.start_ms) / 1000 + .1
      || !Number.isFinite(item.purity) || item.purity < 0 || item.purity > 1
      || !Array.isArray(item.vector) || item.vector.length !== (raw.dim ?? 256) || item.vector.some(x => !Number.isFinite(x))
      || (item.turns !== undefined && (!Array.isArray(item.turns) || item.turns.length > 40 || item.turns.some(turn => !Array.isArray(turn)
        || !Number.isFinite(turn[0]) || !Number.isFinite(turn[1]) || turn[1] <= turn[0] || turn[0] < row.start_ms - 100 || turn[1] > row.end_ms + 100
        || typeof turn[2] !== 'string' || !/^voice-[0-9]{1,5}$/.test(turn[2]))))
      || typeof item.mixed !== 'boolean') throw new Error('Invalid acoustic feature');
    seen.add(item.segment_id);
    return { ...item, cluster: row.session_id + ':' + item.cluster, version: row.version,
      ...(item.turns ? { turns: item.turns.map(([start_ms, end_ms, cluster]) => ({ start_ms, end_ms, cluster: row.session_id + ':' + cluster })) } : {}) };
  });
}
export function acousticOverlay(rows, features) {
  const lookup = new Map(features.map(feature => [feature.segment_id, feature]));
  return rows.map(row => {
    const feature = lookup.get(row.segment_id);
    if (!feature) return row;
    return { ...row, acoustic_cluster: feature.cluster,
      speaker_scope: 'offline:' + row.session_id, speaker_id: feature.cluster,
      speaker_state: feature.mixed || feature.purity < .85 ? 'multiple' : 'assigned', speaker_turns: [] };
  });
}
// Enrollment is limited to evidence from this meeting. A cluster is never itself a person's identity.
export function voiceCandidates(rows, features, assignments, { threshold = .8, margin = .12 } = {}) {
  const known = new Map(rows.map(row => [row.segment_id, row])); const samples = new Map();
  const usable = feature => !feature.mixed && feature.voiced_s >= 3 && feature.purity >= .9;
  for (const feature of features.filter(usable)) {
    const identity = assignments[feature.segment_id];
    if (!identity?.name || !known.has(feature.segment_id) || identity.blocked) continue;
    const group = samples.get(identity.name) ?? [];
    group.push({ feature, identity }); samples.set(identity.name, group);
  }
  const profiles = [];
  for (const [name, samplesForName] of samples) {
    // Two separate source sentences must agree; one short introduction cannot enroll a voice alone.
    const stable = samplesForName.filter(a => samplesForName.some(b => a !== b && cosine(a.feature.vector, b.feature.vector) >= threshold));
    if (stable.length < 2) continue;
    profiles.push({ name, samples: stable });
  }
  const matches = {};
  for (const feature of features.filter(usable)) {
    const scored = profiles.map(profile => {
      const ranked = profile.samples.filter(sample => sample.feature.segment_id !== feature.segment_id)
        .map(sample => ({ ...sample, score: cosine(feature.vector, sample.feature.vector) })).sort((a, b) => b.score - a.score);
      // Average the best two independent examples, rather than accepting one accidental match.
      return { name: profile.name, ranked, score: ranked.length >= 2 ? (ranked[0].score + ranked[1].score) / 2 : -1 };
    }).sort((a, b) => b.score - a.score);
    const best = scored[0]; const runnerUp = scored[1]?.score ?? 0;
    if (!best || best.score < threshold || best.score - runnerUp < margin) continue;
    // Conflicting direct evidence is preserved for administrator review, not silently overwritten.
    if (assignments[feature.segment_id]?.name && assignments[feature.segment_id].name !== best.name) continue;
    matches[feature.segment_id] = { ...best.ranked[0].identity, evidence_id: best.ranked[0].feature.segment_id,
      evidence_ids: best.ranked.slice(0, 2).map(sample => sample.feature.segment_id), method: 'same-meeting-voice',
      similarity: Math.round(best.score * 1000) / 1000, margin: Math.round((best.score - runnerUp) * 1000) / 1000 };
  }
  return matches;
}
// Same-meeting voice groups named by reviewed sentences (2026-12-15). The post-meeting groups were pure against the official
// minutes of 24 November (every clean sentence of a group was one person), so a group takes the name that at least two of
// its clean reviewed sentences agree on (80% of its named sentences), from at least two separate pieces of evidence.
// An unnamed group joins a named one when their voice centroids are very close (0.9) and clearly closer than to anyone else
// (0.08). Such a linked member name is used only in that member's own turn (final-speakers.mjs): a link joined a female
// official's group to the female chair (21 wrong sentences on the 24 November 행정자치위원회 gold), while links added a
// quarter of the named sentences there. Sentences of a named group take the name when one voice holds 70% of them.
export const GROUP_NAMING = Object.freeze({ share: .8, minSeeds: 2, link: .9, linkMargin: .08, assignPurity: .7, clean: .9, minVoiced: 2 });
const centroid = vectors => { const out = new Array(vectors[0].length).fill(0); for (const v of vectors) for (let i = 0; i < v.length; i++) out[i] += v[i];
  const norm = Math.hypot(...out) || 1; return out.map(x => x / norm); };
export function groupIdentities(features, seeds, options = {}) {
  const { share, minSeeds, link, linkMargin, assignPurity, clean, minVoiced } = { ...GROUP_NAMING, ...options };
  const isClean = f => !f.mixed && f.voiced_s >= minVoiced && f.purity >= clean;
  const groups = new Map();
  for (const f of features) { const g = groups.get(f.cluster) ?? { id: f.cluster, rows: [], clean: [], votes: new Map() }; g.rows.push(f); if (isClean(f)) g.clean.push(f); groups.set(f.cluster, g); }
  for (const g of groups.values()) {
    for (const f of g.clean) { const identity = seeds[f.segment_id]; if (identity?.name) g.votes.set(identity.name, [...(g.votes.get(identity.name) ?? []), identity]); }
    g.centroid = g.clean.length ? centroid(g.clean.map(f => f.vector)) : null;
    const ranked = [...g.votes].sort((a, b) => b[1].length - a[1].length); const total = ranked.reduce((sum, [, list]) => sum + list.length, 0);
    // Seeds must rest on separate evidence: two sentences linked to one introduction named a whole wrong group (69 sentences).
    const evidence = ranked.length ? new Set(ranked[0][1].map(identity => identity.evidence_id ?? identity.key)).size : 0;
    if (ranked.length && evidence >= minSeeds && ranked[0][1].length / total >= share) { g.identity = ranked[0][1][0]; g.via = 'group'; g.seeds = ranked[0][1].length; }
  }
  const named = [...groups.values()].filter(g => g.identity && g.centroid);
  for (const g of groups.values()) {
    if (g.identity || !g.centroid || g.clean.length < 2) continue;
    const byName = new Map();
    for (const h of named) { const score = cosine(g.centroid, h.centroid); if (score > (byName.get(h.identity.name)?.score ?? -1)) byName.set(h.identity.name, { score, group: h }); }
    const ranked = [...byName.values()].sort((a, b) => b.score - a.score);
    if (ranked.length && ranked[0].score >= link && ranked[0].score - (ranked[1]?.score ?? 0) >= linkMargin) {
      g.identity = ranked[0].group.identity; g.via = 'link'; g.similarity = Math.round(ranked[0].score * 1000) / 1000; }
  }
  return groups;
}
export function groupNames(features, seeds, options = {}) {
  const { assignPurity, clean, minVoiced } = { ...GROUP_NAMING, ...options };
  const isClean = f => !f.mixed && f.voiced_s >= minVoiced && f.purity >= clean;
  const out = {};
  for (const g of groupIdentities(features, seeds, options).values()) {
    if (!g.identity) continue;
    for (const f of g.rows) {
      if (!isClean(f) && f.purity < assignPurity) continue;
      const { name, role, title, key } = g.identity;
      out[f.segment_id] = { name, role, title, key, method: 'same-meeting-voice-group', group: g.id, via: g.via,
        ...(g.via === 'link' ? { similarity: g.similarity } : { seeds: g.seeds }) };
    }
  }
  return out;
}
// Splits a reviewed sentence at the voice changes found after the meeting (2026-12-15). Whisper's pieces (recognized_spans)
// go to the voice that covers most of each piece; neighbouring pieces of one voice are joined. The corrected text is cut where
// the recognized text of each part ends, found by aligning the two texts character by character.
const letters = value => [...String(value ?? '')].map((ch, index) => ({ ch, index })).filter(item => /[가-힣0-9A-Za-z]/.test(item.ch));
export function cutText(text, pieces) {
  const target = letters(text); const sources = pieces.map(letters); const source = sources.flat(); const ends = [];
  let at = 0; for (const piece of sources) { at += piece.length; ends.push(at); }
  const n = source.length, m = target.length; if (!n || !m || n * m > 2_000_000) return null;
  // Longest common subsequence; map each source position to the target position matched at or before it.
  const table = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    table[i][j] = source[i].ch === target[j].ch ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  const mapped = new Array(n + 1).fill(0); let i = 0, j = 0;
  while (i < n && j < m) { if (source[i].ch === target[j].ch) { mapped[i + 1] = j + 1; i++; j++; } else if (table[i + 1][j] >= table[i][j + 1]) { mapped[i + 1] = mapped[i]; i++; } else j++; }
  for (; i < n; i++) mapped[i + 1] = mapped[i];
  const cuts = ends.slice(0, -1).map(end => {
    // Cut after the last letter of the part, keeping the punctuation that closes it ("…입니까?").
    const k = mapped[end]; let position = k > 0 ? target[k - 1].index + 1 : 0;
    while (position < text.length && /[.!?,…'"”’)\]]/.test(text[position])) position++;
    return position;
  });
  const parts = []; let from = 0;
  for (const cut of [...cuts, text.length]) { parts.push(text.slice(from, Math.max(from, cut)).trim()); from = Math.max(from, cut); }
  return parts.every(Boolean) ? parts : null;
}
export function sentenceParts(row, feature, identities) {
  const spans = row.recognized_spans; const turns = feature?.turns;
  if (!Array.isArray(spans) || spans.length < 2 || !Array.isArray(turns) || new Set(turns.map(turn => turn.cluster)).size < 2) return null;
  const pieces = [];
  for (const span of spans) {
    const cover = new Map();
    for (const turn of turns) { const ms = Math.min(span.end_ms, turn.end_ms) - Math.max(span.start_ms, turn.start_ms); if (ms > 0) cover.set(turn.cluster, (cover.get(turn.cluster) ?? 0) + ms); }
    const cluster = [...cover].sort((a, b) => b[1] - a[1])[0]?.[0] ?? pieces.at(-1)?.cluster;
    if (!cluster) continue;
    const last = pieces.at(-1);
    if (last && last.cluster === cluster) { last.end_ms = span.end_ms; last.raw.push(span.text); }
    else pieces.push({ cluster, start_ms: span.start_ms, end_ms: span.end_ms, raw: [span.text] });
  }
  if (pieces.length < 2) return null;
  const texts = cutText(row.corrected_text ?? row.raw_text, pieces.map(piece => piece.raw.join(' ')));
  if (!texts) return null;
  const parts = pieces.map((piece, index) => { const identity = identities.get(piece.cluster)?.identity;
    return { start_ms: piece.start_ms, end_ms: piece.end_ms, text: texts[index],
      ...(identity ? { name: identity.name, role: identity.role, title: identity.title, key: identity.key } : { name: null }) }; });
  return parts.some(part => part.name) ? parts : null;
}
// Voice records across meetings (2026-12-15). Only sentences named by rule evidence (introduction, call, presiding phrase,
// answer request) or by an administrator enroll a voice; names from voice matching never do, so a mistake cannot spread
// itself. Records stay on this PC in review_state ('speaker-profiles'), are tied to the analysis method and feature size,
// keep at most 24 recent sentences per person, and match only people on the roster of the meeting being reviewed.
export const PROFILE_EVIDENCE = new Set(['self', 'floor', 'chair', 'reply', 'administrator']);
export function updateProfiles(previous, features, assignments, meetingId, now = Date.now()) {
  const dim = features.find(f => !f.mixed)?.vector.length;
  const base = previous?.method === ACOUSTIC_METHOD && previous.dim === dim ? previous : { method: ACOUSTIC_METHOD, dim, people: {} };
  const people = structuredClone(base.people);
  for (const f of features) {
    const identity = assignments[f.segment_id];
    if (!identity?.name || f.mixed || f.voiced_s < 3 || f.purity < .9 || !PROFILE_EVIDENCE.has(identity.evidence_kind)) continue;
    const person = people[identity.name] ?? { role: identity.role, title: identity.title, samples: [] };
    person.samples = person.samples.filter(sample => !(sample.meeting === meetingId && sample.segment_id === f.segment_id));
    person.samples.push({ meeting: meetingId, segment_id: f.segment_id, vector: f.vector }); person.updated_ms = now;
    // Recent meetings first; one meeting may hold at most half of a person's record.
    const own = person.samples.filter(sample => sample.meeting === meetingId).slice(-12);
    person.samples = [...person.samples.filter(sample => sample.meeting !== meetingId), ...own].slice(-24);
    people[identity.name] = person;
  }
  return { ...base, dim, people, updated_ms: now };
}
export function profileMatches(features, profiles, roster, { threshold = .8, margin = .12, exclude = new Set() } = {}) {
  if (!profiles?.people || profiles.method !== ACOUSTIC_METHOD) return {};
  const allowed = new Map(roster.map(person => [person.name, person]));
  const enrolled = Object.entries(profiles.people).filter(([name, person]) => allowed.has(name) && person.samples.length >= 2
    && new Set(person.samples.map(sample => sample.meeting)).size >= 1 && person.samples.every(sample => sample.vector.length === profiles.dim));
  const out = {};
  for (const f of features) {
    if (f.mixed || f.voiced_s < 3 || f.purity < .9 || exclude.has(f.meeting_of) || f.vector.length !== profiles.dim) continue;
    const scored = enrolled.map(([name, person]) => { const top = person.samples.map(sample => cosine(f.vector, sample.vector)).sort((a, b) => b - a);
      return { name, score: (top[0] + top[1]) / 2 }; }).sort((a, b) => b.score - a.score);
    const best = scored[0]; if (!best || best.score < threshold || best.score - (scored[1]?.score ?? 0) < margin) continue;
    const person = allowed.get(best.name);
    out[f.segment_id] = { name: person.name, role: person.role, title: person.title, key: 'person-' + createHash('sha256').update(JSON.stringify(person.name)).digest('hex').slice(0, 24) + ':1',
      evidence_id: 'profile:' + f.segment_id, method: 'earlier-meeting-voice', similarity: Math.round(best.score * 1000) / 1000 };
  }
  return out;
}
const digest = async file => { const h = createHash('sha256'); for await (const part of createReadStream(file)) h.update(part); return h.digest('hex'); };
// Analysis after a meeting gives way to collection only while a channel is taking in speech. A running channel that has received
// QUIET_MS of audio since its last recognized sentence does not count: on 2026-11-24 the 교육위원회 broadcast stayed on through a
// recess from 12:05 into the evening, and every speaker review and video alignment waited for it. When speech comes back, an
// analysis in progress stops within 2 seconds and is tried again later.
export const QUIET_MS = 600_000;
export const speakingCapture = (scheduler, quietMs = QUIET_MS) => Boolean(scheduler?.states?.().some(s => ['draining', 'degraded', 'reconnecting'].includes(s.state)
  || (s.state === 'running' && !(s.audio_received_until - (s.last_speech_segment_end ?? 0) >= quietMs))));
const capturePriority = () => Object.assign(new Error('Live capture has priority'), { code: 'CAPTURE_PRIORITY' });

// The speaker-review environment (worker/speaker-review-requirements.txt) also provides numpy for the video alignment script.
export const speakerReviewPython = config =>
  resolve(config.speakerReviewPython ?? resolve(config.speakerReviewDirectory ?? 'bin/speaker-review') + '/venv/Scripts/python.exe');
export class SpeakerAcoustics {
  constructor({ registry, review, audioReview, config, scheduler }) { Object.assign(this, { registry, review, audioReview, config, scheduler }); }
  // True while a review that analyzes the recordings would be refused: the analysis models are installed and a channel is
  // taking in speech.
  deferred() { return this.config.speakerReview !== false && Object.values(this.paths()).every(existsSync) && speakingCapture(this.scheduler); }
  paths() {
    const root = resolve(this.config.speakerReviewDirectory ?? 'bin/speaker-review');
    return { python: speakerReviewPython(this.config),
      segmentation: resolve(root, 'sherpa-onnx-pyannote-segmentation-3-0/model.onnx'), embedding: resolve(root, 'embedding.onnx') };
  }
  async prepare(id, rows, sourceHash, signal, progress = () => {}) {
    const previous = this.review.get('speaker-acoustics:' + id);
    const paths = this.paths();
    if (this.config.speakerReview === false || !Object.values(paths).every(existsSync)) return { phase: 'unconfigured', features: [] };
    if (speakingCapture(this.scheduler)) throw capturePriority();
    const sessions = this.registry.sessions(id); const recordings = []; const missing = [];
    for (const session of sessions) {
      signal.throwIfAborted();
      if (!rows.some(row => row.session_id === session.session_id)) continue;
      if ((session.timeline_epoch ?? 0) !== 0 || rows.some(row => row.session_id === session.session_id && (row.timeline_epoch ?? 0) !== 0)) { missing.push(session.session_id); continue; }
      try {
        const source = session.source_session ? { ...session, session_id: session.source_session } : session;
        const recording = await this.audioReview.recording(source);
        if (recording.bytes % 2 || recording.bytes < 32000 || recording.bytes > 32000 * 21600) throw new Error('Recording length limit');
        recordings.push({ ...recording, session_id: session.session_id, sha256: await digest(recording.file) });
      } catch { missing.push(session.session_id); }
    }
    const signature = createHash('sha256').update(JSON.stringify([ACOUSTIC_METHOD, sourceHash, recordings.map(r => [r.session_id, r.sha256])])).digest('hex');
    if (previous?.signature === signature && previous.phase === 'complete') return previous;
    if (!recordings.length) return { phase: 'unavailable', missing, features: [] };
    for (const key of ['segmentation', 'embedding']) if (await digest(paths[key]) !== SPEAKER_MODELS[key]) throw new Error('Speaker model integrity failed');
    signal.throwIfAborted();
    const directory = resolve(this.config.analysisDirectory ?? 'data/analysis'); await mkdir(directory, { recursive: true });
    const requestFile = resolve(directory, randomUUID() + '.json'); const outputFile = requestFile + '.result';
    await writeFile(requestFile, JSON.stringify({ ...paths, recordings, rows: rows.map(({ segment_id, session_id, start_ms, end_ms, timeline_epoch }) =>
      ({ segment_id, session_id, start_ms, end_ms, timeline_epoch: timeline_epoch ?? 0 })) }), { flag: 'wx' });
    try {
      await new Promise((done, reject) => {
        const child = spawn(paths.python, ['-B', '-u', '-s', fileURLToPath(new URL('../worker/speaker_offline.py', import.meta.url)), requestFile, outputFile],
          { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'ignore'] });
        let tail = '', failure; const stop = (reason = new Error('Speaker analysis stopped')) => {
          if (failure) return;
          failure = reason;
          // Windows venv launchers spawn the interpreter; terminate only this owned process tree.
          if (process.platform === 'win32' && child.pid) execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
          else child.kill();
        };
        const interval = setInterval(() => { if (speakingCapture(this.scheduler)) stop(capturePriority()); }, 2000); interval.unref();
        const timeout = setTimeout(stop, 7_200_000); timeout.unref();
        signal.addEventListener('abort', stop, { once: true }); if (signal.aborted) stop();
        child.stdout.on('data', part => {
          tail += part.toString(); if (tail.length > 4096) { stop(); return; }
          let at; while ((at = tail.indexOf('\n')) >= 0) {
            const line = tail.slice(0, at); tail = tail.slice(at + 1);
            try { const value = JSON.parse(line); if (Number.isFinite(value.completed) && Number.isFinite(value.total)) progress(value); }
            catch { stop(); }
          }
        });
        child.once('error', error => { failure = error; });
        child.once('close', code => { clearInterval(interval); clearTimeout(timeout); signal.removeEventListener('abort', stop);
          failure || code !== 0 ? reject(failure ?? new Error('Speaker analysis failed')) : done(); });
      });
      signal.throwIfAborted();
      const raw = JSON.parse(await readFile(outputFile, 'utf8'));
      const features = acousticFeatures(raw, rows);
      const result = { method: ACOUSTIC_METHOD, phase: 'complete', signature, source_hash: sourceHash, missing,
        features, stats: raw.stats, updated_ms: Date.now() };
      this.review.save('speaker-acoustics:' + id, result);
      return result;
    } finally { await unlink(requestFile).catch(() => {}); await unlink(outputFile).catch(() => {}); }
  }
}
