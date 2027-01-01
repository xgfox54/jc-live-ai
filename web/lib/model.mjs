export class CloudError extends Error {
  constructor(status, message, code, retryAfter) { super(message); this.status = status; this.code = code; this.retryAfter = retryAfter; }
}
const fail = () => { throw new CloudError(400, 'Invalid public data'); };
const obj = value => value && typeof value === 'object' && !Array.isArray(value) ? value : fail();
const str = (value, max = 5000) => typeof value === 'string' && value.length <= max ? value : fail();
const num = (value, max = Number.MAX_SAFE_INTEGER) => Number.isFinite(value) && value >= 0 && value <= max ? value : fail();
const int = value => Number.isSafeInteger(value) ? num(value) : fail();
const list = (value, max, project) => Array.isArray(value) && value.length <= max ? value.map(project) : fail();
const optional = (value, project) => value === null || value === undefined ? null : project(value);
const publishedSegments = (value, max) => list(value, max, obj).filter(s => s.ai_corrected === true && typeof s.text === 'string' && s.text.trim()).map(publicSegment);
// ch0 (broadcasts of no committee), ch1~ch12 (committees) and ch13 (본회의, 2026-12-09). An engine from before ch13 sends 13 channels.
export const CHANNEL_COUNT = 14;
export const channelId = value => /^ch(?:[0-9]|1[0-3])$/.test(value) ? value : fail();
export const broadcastId = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : fail();
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value) ? value : fail();
const source = value => {
  let url;
  try { url = new URL(str(value, 1000)); } catch { fail(); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port
    || !['www.youtube.com', 'youtube.com', 'youtu.be', 'www.council.jeju.kr'].includes(url.hostname)) fail();
  return url.href;
};
const video = value => typeof value === 'string' && /^[A-Za-z0-9_-]{11}$/.test(value) ? value : fail();
// A minutes file of the council's electronic minutes (record.council.jeju.kr, src/official-minutes.mjs).
export const OFFICIAL_MINUTES_URL = /^https:\/\/record\.council\.jeju\.kr\/CLRecords\/Retrieval2\/index\.php\?hfile=[0-9A-Z]{8,24}\.html&daesu=\d{1,2}$/;
const officialMinutes = value => {
  const s = obj(value);
  if (!OFFICIAL_MINUTES_URL.test(str(s.url, 300)) || !/^\d{4}-\d{2}-\d{2}$/.test(str(s.date, 10)) || typeof s.provisional !== 'boolean') fail();
  return { url: s.url, title: str(s.title, 300), date: s.date, provisional: s.provisional };
};
// Official council replay playlists only; src/council.mjs councilReplay uses the same path rule.
// Meetings held between sessions are filed under the session number with END ("/2026/455END/20261105_3_moon/").
export const REPLAY_PATH = /^\/vod\/_definst_\/\/?\d{4}\/(?:\d{1,4}(?:END)?|[a-z]{2,20})\/[A-Za-z0-9_-]+\/playlist\.m3u8$/;
const replayUrl = value => {
  let url;
  try { url = new URL(str(value, 1000)); } catch { fail(); }
  if (url.protocol !== 'https:' || url.hostname !== 'vod.council.jeju.kr' || url.port || url.username || url.password || url.search || url.hash
    || !REPLAY_PATH.test(url.pathname)) fail();
  return url.href;
};
// A replay that covers only the meeting can start after the recording, so its offset may be negative.
const alignedSessions = value => list(value, 20, item => {
  const session = obj(item); const offset = session.offset_ms;
  return { session_number: int(session.session_number), offset_ms: Number.isFinite(offset) && Math.abs(offset) <= 1e10 ? offset : fail() }; });
export function publicStream(value) {
  const s = obj(value);
  return { stream_id: channelId(s.stream_id), name: str(s.name, 300), page_url: s.page_url ? source(s.page_url) : '',
    video_id: optional(s.video_id, video), broadcast_id: optional(s.broadcast_id, broadcastId) };
}
export function publicSegment(value) {
  const s = obj(value); const start_ms = num(s.start_ms); const end_ms = num(s.end_ms);
  if (end_ms < start_ms || s.ai_corrected !== true || typeof s.text !== 'string' || !s.text.trim()) fail();
  return { stream_id: channelId(s.stream_id), session_id: identifier(s.session_id), segment_id: identifier(s.segment_id),
    timeline_epoch: int(s.timeline_epoch ?? 0), start_ms, end_ms, text: str(s.text), ai_corrected: true,
    audio_received_ms: optional(s.audio_received_ms, int),
    sequence: optional(s.sequence, int),
    version: int(s.version), speaker_id: optional(s.speaker_id, value => { if (value < 1 || value > 8) fail(); return int(value); }),
    ...speakerFields(s),
    // A name found during the meeting from the talking face (src/face-live.mjs). Left out when absent, so a publisher that does
    // not send it and a reader that knows it compute the same publication hash.
    ...(s.speaker_name === undefined || s.speaker_name === null ? {} : { speaker_name: str(s.speaker_name, 60),
      speaker_role: ['member', 'official'].includes(s.speaker_role) ? s.speaker_role : fail() }) };
}
function speakerFields(s) {
  if (!s.speaker_state) return {};
  if (!['pending', 'assigned', 'multiple', 'unknown', 'unavailable'].includes(s.speaker_state)) fail();
  return { speaker_scope: optional(s.speaker_scope, identifier), speaker_state: s.speaker_state,
    speaker_ids: list(s.speaker_ids ?? [], 8, value => { if (value < 1 || value > 8) fail(); return int(value); }) };
}
export function publicState(value) {
  const s = obj(value);
  if (!['running', 'draining', 'stopped', 'degraded', 'interrupted', 'reconnecting'].includes(s.state)) fail();
  return { stream_id: channelId(s.stream_id), session_id: identifier(s.session_id), state: s.state,
    timeline_epoch: int(s.timeline_epoch ?? 0), started_ms: num(s.started_ms ?? 0),
    last_receive_ms: optional(s.last_receive_ms, num), partial: null };
}
export function publicLiveSegment(value) {
  const s = obj(value);
  if (s.display_state === 'corrected') return { ...publicSegment(s), display_state: 'corrected' };
  if (!['draft', 'removed'].includes(s.display_state) || s.ai_corrected !== false
    || (s.display_state === 'removed' && s.text !== '') || (s.display_state === 'draft' && !str(s.text).trim())) fail();
  const projected = publicSegment({ ...s, text: s.text || 'removed', ai_corrected: true });
  return { ...projected, text: s.text, ai_corrected: false, display_state: s.display_state };
}
export function publicGap(value) {
  const s = obj(value);
  return { stream_id: channelId(s.stream_id), session_id: identifier(s.session_id), timeline_epoch: int(s.timeline_epoch ?? 0),
    start_ms: optional(s.start_ms, num), end_ms: optional(s.end_ms, num) };
}
const scheduleItem = value => {
  const s = obj(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str(s.date, 10)) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(str(s.time, 5))
    || !['scheduled', 'live'].includes(s.status)) fail();
  return { date: s.date, time: s.time, starts_at: s.date + 'T' + s.time + ':00+09:00', title: str(s.title, 300),
    status: s.status, stream_id: optional(s.stream_id, channelId) };
};
export function publicSchedule(value) {
  const s = obj(value);
  if (s.source_url !== 'https://www.council.jeju.kr/broadcast/schedule.do') fail();
  return { source_url: s.source_url, updated_ms: optional(s.updated_ms, int), items: list(s.items, 60, scheduleItem) };
}
export function publicSnapshot(value) {
  const s = obj(value); const streams = list(s.streams, CHANNEL_COUNT, publicStream);
  if (new Set(streams.map(item => item.stream_id)).size !== streams.length) fail();
  return { publication_policy: 'ai-corrected-v1', event_id: int(s.event_id), streams, schedule: optional(s.schedule, publicSchedule),
    live_policy: 'whisper-draft-v1', live_segments: s.live_policy === 'whisper-draft-v1' ? list(s.live_segments ?? [], CHANNEL_COUNT * 200, publicLiveSegment) : [],
    live_pending: s.live_policy === 'whisper-draft-v1' ? list(s.live_pending ?? [], CHANNEL_COUNT, value => {
      const entry = obj(value); if (typeof entry.complete !== 'boolean') fail();
      return { stream_id: channelId(entry.stream_id), broadcast_id: optional(entry.broadcast_id, broadcastId),
        complete: entry.complete, segment_ids: list(entry.segment_ids, 10000, identifier) };
    }) : [],
    segments: publishedSegments(s.segments, CHANNEL_COUNT * 100),
    states: list(s.states, CHANNEL_COUNT, publicState), gaps: list(s.gaps, CHANNEL_COUNT, publicGap),
    health: list(s.health ?? [], CHANNEL_COUNT, publicHealth), publication: optional(s.publication, publicPublication),
    before: Object.fromEntries(streams.map(stream => [stream.stream_id, int(s.before?.[stream.stream_id] ?? 0)])) };
}
const choice = (value, values) => values.includes(value) ? value : fail();
function publicPublication(value) {
  const s = obj(value);
  return { status: choice(s.status, ['disabled', 'waiting', 'publishing', 'published', 'delayed']),
    ...(s.content_driven === true ? { content_driven: true, active: typeof s.active === 'boolean' ? s.active : fail() } : {}),
    last_published_ms: optional(s.last_published_ms, num), stale_after_ms: num(s.stale_after_ms, 10800000) };
}
const latencySummary = value => { const s = obj(value); return { avg_ms: num(s.avg_ms), max_ms: num(s.max_ms), count: int(s.count) }; };
function publicHealth(value) {
  const s = obj(value); const stages = obj(s.stages);
  return { stream_id: channelId(s.stream_id),
    ...(s.summary_stage ? { summary_stage: choice(s.summary_stage, ['awaiting_text', 'queued', 'waiting_resource', 'summarizing',
      'composing', 'saved', 'notes_saved', 'paused', 'retry', 'manual']) } : {}),
    status: choice(s.status, ['waiting', 'silent', 'processing', 'correction_delayed', 'delayed', 'ready', 'stopped']),
    stage: optional(s.stage, value => choice(value, ['ingestion', 'transcription', 'correction', 'publication'])),
    last_received_ms: optional(s.last_received_ms, num), last_processed_ms: optional(s.last_processed_ms, num),
    last_corrected_ms: optional(s.last_corrected_ms, num),
    latency: optional(s.latency, value => { const latency = obj(value);
      return { window_ms: int(latency.window_ms), draft: optional(latency.draft, latencySummary), corrected: optional(latency.corrected, latencySummary) }; }),
    last_speech_ms: optional(s.last_speech_ms, num), backlog_ms: optional(s.backlog_ms, num),
    stages: Object.fromEntries(['ingestion', 'transcription', 'correction', 'publication'].map(key =>
      [key, choice(stages[key], ['disabled', 'waiting', 'publishing', 'published', 'delayed', 'ready', 'stopped', 'silent', 'processing'])])) };
}
const excerpt = value => {
  const s = obj(value);
  return { session_number: int(s.session_number), epoch: int(s.epoch), start_ms: num(s.start_ms),
    end_ms: num(s.end_ms), text: str(s.text), ai_corrected: s.ai_corrected === true,
    ...(s.segment_id ? { segment_id: identifier(s.segment_id), corrected: s.corrected === true } : {}),
    ...(Array.isArray(s.segment_ids) ? { segment_ids: list(s.segment_ids, 400, identifier) } : {}),
    speaker_key: optional(s.speaker_key, speakerKey), ...finalSpeakerFields(s),
    ...(s.video_time === true ? { video_time: true } : {}),
    speaker_id: optional(s.speaker_id, value => { if (value < 1 || value > 8) fail(); return int(value); }), ...speakerFields(s) };
};
const speakerKey = value => typeof value === 'string' && /^[A-Za-z0-9-]{0,40}:[1-8]$/.test(value) ? value : fail();
function finalSpeakerFields(s) {
  return { speaker_final: s.speaker_final === true, speaker_name: optional(s.speaker_name, value => str(value, 60)),
    speaker_role: optional(s.speaker_role, value => ['member', 'official', 'unknown'].includes(value) ? value : fail()) };
}
const participant = value => {
  const s = obj(value);
  return { key: speakerKey(s.key), speaker_id: int(s.speaker_id), label: str(s.label, 80), named: s.named === true, ...finalSpeakerFields(s),
    paragraph_count: int(s.paragraph_count), first_ms: num(s.first_ms), seconds: int(s.seconds) };
};
const publicSummary = value => {
  const s = obj(value);
  return { method: 'grounded_ai', model: str(s.model ?? '', 200), updated_ms: int(s.updated_ms),
    items: list(s.items, 1000, value => { const item = obj(value); return { text: str(item.text, 2000), quote: str(item.quote ?? '', 2000), source_id: str(item.source_id ?? '', 120) }; }) };
};
const evidence = value => { const e = obj(value); return { segment_id: optional(e.segment_id, identifier), quote: str(e.quote, 2000) }; };
const digestItem = (value, max) => { const item = obj(value); return { text: str(item.text, max), evidence: list(item.evidence, 30, evidence) }; };
const publicDigest = value => {
  const d = obj(value);
  return { overview: digestItem(d.overview, 260), topics: list(d.topics, 6, value => {
    const topic = obj(value); return { title: str(topic.title, 80), items: list(topic.items, 3, item => digestItem(item, 180)) };
  }) };
};
const timelineGroup = value => {
  const g = obj(value);
  return { group: int(g.group), title: str(g.title ?? '', 100), session_number: int(g.session_number), start_ms: num(g.start_ms),
    ...(typeof g.video_time === 'boolean' ? { video_time: g.video_time } : {}),
    items: list(g.items, 100, value => { const item = obj(value); return { text: str(item.text, 2000), quote: str(item.quote, 2000), segment_id: optional(item.segment_id, identifier) }; }) };
};
export function minutesSummary(value) {
  const s = obj(value);
  if (!['in_progress', 'draft'].includes(s.status)) fail();
  return { id: broadcastId(s.id), title: str(s.title, 300), scheduled_at: str(s.scheduled_at ?? '', 300),
    status: s.status, updated_ms: int(s.updated_ms), segment_count: s.publication_policy === 'ai-corrected-v1' ? int(s.segment_count) : 0,
    session_count: int(s.session_count), publication_policy: 'ai-corrected-v1',
    // Broadcast time the minutes cover (src/viewer-minutes.mjs). Left out when absent, so a publisher that does not send it and
    // a reader that knows it compute the same publication hash.
    ...(s.duration_ms === undefined || s.duration_ms === null ? {} : { duration_ms: int(s.duration_ms) }),
    // On-air times of an ended meeting (first published sentence, end of recording), kept out the same way when absent.
    ...(s.first_speech_ms === undefined || s.first_speech_ms === null ? {} : { first_speech_ms: int(s.first_speech_ms) }),
    ...(s.recorded_until_ms === undefined || s.recorded_until_ms === null ? {} : { recorded_until_ms: int(s.recorded_until_ms) }),
    // Session, committee and a one-line summary for the list filters and groups (2026-12-25), kept out the same way when absent
    // or empty. A whole minutes document passes its own fields again below, so its hash does not change.
    ...Object.fromEntries([['meeting_round', 300], ['meeting_type', 300], ['committee', 300], ['overview', 260]]
      .filter(([key]) => typeof s[key] === 'string' && s[key]).map(([key, max]) => [key, str(s[key], max)])) };
}
export function publicMinutes(value) {
  const s = obj(value); const summary = minutesSummary(s);
  const safe = s.publication_policy === 'ai-corrected-v1' && ['transcript', 'discussion', 'paragraphs']
    .every(key => list(s[key] ?? [], 60000, obj).every(item => item.ai_corrected === true));
  const reasons = new Set(['process_restart', 'queue_overflow', 'inference_failed', 'input_discontinuity',
    'collector_failed', 'source_resolution_failed', 'capture_transport_loss', 'beginning_collection_failed']);
  return { ...summary, segment_count: safe ? summary.segment_count : 0,
    pending_segment_count: int(s.pending_segment_count ?? 0), sources: list(s.sources, 16, source), meeting_round: str(s.meeting_round ?? '', 300),
    meeting_type: str(s.meeting_type ?? '', 300), committee: str(s.committee ?? '', 300), agenda: str(s.agenda ?? '', 30000),
    // When the agenda was read from the council site, and the council's own minutes once published (2026-12-25). Left out when
    // absent, so a document from an older publisher keeps its hash.
    ...(s.agenda_checked_ms === undefined || s.agenda_checked_ms === null ? {} : { agenda_checked_ms: int(s.agenda_checked_ms) }),
    ...(s.official_minutes === undefined || s.official_minutes === null ? {} : { official_minutes: officialMinutes(s.official_minutes) }),
    method: safe && s.method === 'grounded_ai' ? 'grounded_ai' : 'extractive_transcript',
    warnings: safe ? list(s.warnings, 20, v => str(v, 2000)) : ['AI 후보정이 완료된 공개 자료를 기다립니다.'],
    structured: optional(safe ? s.structured : null, value => {
      const note = obj(value);
      return { stale: note.stale === true, sources: list(note.sources, 60000, value => {
        const source = obj(value); return { id: identifier(source.id), segment_id: identifier(source.segment_id), start_ms: num(source.start_ms) };
      }), notes: list(note.notes, 10000, value => {
        const batch = obj(value); return Object.fromEntries(['summary','decisions','proposals','actions','numbers','open_questions'].map(key => [key,
          list(batch[key], 100, value => { const fact = obj(value); return { text: str(fact.text, 2000), source_id: identifier(fact.source_id), quote: str(fact.quote, 2000), owner: optional(fact.owner, str), due: optional(fact.due, str) }; })]));
      }) };
    }),
    discussion: list(safe ? s.discussion : [], 20, excerpt), paragraphs: list(safe ? s.paragraphs ?? [] : [], 60000, excerpt),
    participants: list(safe ? s.participants ?? [] : [], 160, participant), summary: optional(safe ? s.summary : null, publicSummary),
    digest: optional(safe ? s.digest : null, publicDigest), timeline: list(safe ? s.timeline ?? [] : [], 500, timelineGroup),
    final_speakers: optional(safe ? s.final_speakers : null, value => {
      const review = obj(value); if (!['live', 'pending', 'partial', 'complete'].includes(review.phase)) fail();
      return { phase: review.phase, assigned: int(review.assigned), unresolved: int(review.unresolved), updated_ms: int(review.updated_ms) };
    }),
    transcript: list(safe ? s.transcript : [], 60000, excerpt),
    video_alignment: optional(safe ? s.video_alignment : null, value => {
      const alignment = obj(value); return { video_id: video(alignment.video_id), sessions: alignedSessions(alignment.sessions) };
    }),
    replay: optional(safe ? s.replay : null, value => {
      const replay = obj(value);
      return { media_url: replayUrl(replay.media_url), page_url: optional(replay.page_url, source), sessions: alignedSessions(replay.sessions) };
    }),
    gaps: list(s.gaps, 20000, value => {
      const g = obj(value); return { session_number: int(g.session_number), epoch: int(g.epoch),
        start_ms: optional(g.start_ms, num), end_ms: optional(g.end_ms, num),
        reason: reasons.has(g.reason) ? g.reason : 'input_discontinuity' };
    }), markdown: safe ? str(s.markdown, 16000000) : 'AI 후보정이 완료된 공개 자료를 기다립니다.\n' };
}
// The minutes page shows these fields. The .json and .md downloads keep the whole document; the page copy leaves out the
// sentence-level transcript, the Markdown text, the internal notes and the summary sources, about 70% of a meeting's size
// (2026-11-16: 364 KB of 5차 본회의 compressed, of which the page used 102 KB).
const PAGE_FIELDS = ['id', 'title', 'scheduled_at', 'status', 'updated_ms', 'segment_count', 'session_count', 'duration_ms', 'publication_policy',
  'sources', 'meeting_round', 'meeting_type', 'committee', 'agenda', 'agenda_checked_ms', 'official_minutes', 'warnings', 'gaps', 'participants',
  'final_speakers', 'video_alignment', 'replay'];
export function minutesPage(document) {
  const paragraphs = document.paragraphs?.length ? document.paragraphs : document.transcript ?? [];
  // A citation names a recognition segment. It is pointed at the paragraph that contains the segment, so the page finds it by
  // the paragraph id and the paragraphs' segment lists stay out of the page copy.
  const holder = new Map();
  for (const item of paragraphs) for (const id of item.segment_ids ?? []) if (item.segment_id) holder.set(id, item.segment_id);
  const cite = items => (items ?? []).map(item => holder.has(item.segment_id) ? { ...item, segment_id: holder.get(item.segment_id) } : item);
  const digest = document.digest ? { ...document.digest,
    ...(document.digest.overview ? { overview: { ...document.digest.overview, evidence: cite(document.digest.overview.evidence) } } : {}),
    topics: (document.digest.topics ?? []).map(topic => ({ ...topic, items: (topic.items ?? []).map(item => ({ ...item, evidence: cite(item.evidence) })) })) } : null;
  return { ...Object.fromEntries(PAGE_FIELDS.filter(key => document[key] !== undefined).map(key => [key, document[key]])),
    summary: document.summary ? { updated_ms: document.summary.updated_ms } : null, digest,
    // A minutes page opened before 2026-11-16 draws a meeting only when it carries a transcript list. An empty list lets such a
    // page draw the paragraphs, which publicMinutes has already limited to AI-corrected text. Without paragraphs the list is
    // left out, so both the older and the current page keep showing that the minutes are being prepared.
    ...(paragraphs.length ? { transcript: [] } : {}),
    timeline: (document.timeline ?? []).map(group => ({ ...group, items: cite(group.items) })),
    // The speaker scope is needed only where it names the participant, that is without a speaker_key.
    paragraphs: paragraphs.map(({ segment_ids, speaker_scope, ...item }) => item.speaker_key || !item.speaker_id ? item : { ...item, speaker_scope }) };
}
export function publicUpdate(value) {
  const s = obj(value); const published_ms = int(s.published_ms);
  const envelope = s.publication === undefined ? {} : publicationEnvelope(s);
  if (s.kind === 'snapshot') return { kind: s.kind, published_ms, ...envelope, publication_policy: 'ai-corrected-v1', snapshot: publicSnapshot(s.snapshot),
    minutes_index: list(s.minutes_index, 20000, minutesSummary) };
  if (s.kind === 'minutes') return { kind: s.kind, published_ms, ...envelope, publication_policy: 'ai-corrected-v1', document: publicMinutes(s.document),
    segments: publishedSegments(s.segments, 60000) };
  fail();
}
function publicationEnvelope(s) {
  const p = obj(s.publication);
  const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value) ? value.toLowerCase() : fail();
  if (int(p.revision) < 1) fail();
  return { sent_ms: int(s.sent_ms), publication: { publisher_id: uuid(p.publisher_id), revision: p.revision,
    request_id: uuid(p.request_id), content_hash: broadcastId(p.content_hash) } };
}
