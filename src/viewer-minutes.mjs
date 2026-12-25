import { buildMinutes } from './minutes.mjs';
import { publicSpeech } from './silence-filter.mjs';
import { heardTerms } from './heard-terms.mjs';
import { committeeForChannel } from '../public/committees.mjs';
import { officialMinutesLabel } from '../public/minutes-list.mjs';
// Every text of a public minutes document (summary, topics, markdown) gets the 민선 9기 spelling the sentences have.
const spelledTerms = value => typeof value === 'string' ? heardTerms(value) : Array.isArray(value) ? value.map(spelledTerms)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, spelledTerms(item)])) : value;
const seoul = ms => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);

const cache = new WeakMap();
const listCache = new WeakMap();
const overviews = new WeakMap();
// publicOrigin: the public site (config.desktopLive.publicOrigin) the Markdown download names as its source.
export function viewerMinutesRegistry(registry, options = {}) {
  return { minuteList: () => viewerMinuteList(registry), minutes: id => viewerMinutes(registry, id, options) };
}
// The one-line summary of the stored minutes (digest.overview), read again only when the meeting's time changes.
function overviewOf(registry, id, updated) {
  let entries = overviews.get(registry); if (!entries) overviews.set(registry, entries = new Map());
  const known = entries.get(id); if (known && known.updated === updated) return known.text;
  let text = '';
  try {
    const row = registry.db.prepare("SELECT json_extract(document,'$.digest.overview.text') AS text FROM minutes WHERE broadcast_id=?").get(id);
    if (typeof row?.text === 'string') text = heardTerms(row.text.replace(/\s+/g, ' ').trim()).slice(0, 260);
  } catch { text = ''; }
  entries.set(id, { updated, text }); return text;
}
// Session, committee and one-line summary for the list filters and groups (2026-12-25). Empty values are left out. A channel 0
// broadcast without an official 소관 has no committee here; its minutes still show the broadcast title as the committee.
function listDetails(registry, summary, record) {
  const channel = committeeForChannel(record?.stream_id);
  const committee = String(record?.committee ?? '').trim() || (channel && !channel.general ? channel.name : '');
  const details = Object.fromEntries([['meeting_round', record?.meeting_round], ['meeting_type', record?.meeting_type], ['committee', committee]]
    .filter(([, value]) => typeof value === 'string' && value.trim()).map(([key, value]) => [key, value.trim().slice(0, 300)]));
  const overview = overviewOf(registry, summary.id, summary.updated_ms);
  return overview ? { ...details, overview } : details;
}
// The Markdown download starts with where it came from and which version it is, so a copy keeps its source (2026-12-25).
// Built from the stored time, so the text of one version stays the same.
export function sourceHeader(value, publicOrigin) {
  let page = null;
  try { const origin = new URL(publicOrigin); if (origin.protocol === 'https:') page = origin.origin + '/minutes?meeting=' + value.id; } catch { /* no public site */ }
  const lines = [...(page ? ['회의록 주소 ' + page] : []), ...(Number.isSafeInteger(value.updated_ms) ? ['자료 갱신 ' + seoul(value.updated_ms) + ' (한국 시각)'] : []),
    ...(value.official_minutes ? [officialMinutesLabel(value.official_minutes) + ' ' + value.official_minutes.url] : [])];
  return '> JC-LIVE AI 회의록 초안입니다. 의회 공식 회의록이 아니므로 이름과 숫자는 원본 영상과 공식 회의록으로 확인해 주세요.'
    + (lines.length ? '\n>\n' + lines.map(line => '> - ' + line).join('\n') : '');
}
export function viewerMinuteList(registry) {
  // Published (AI-corrected) sentences per recording session and timeline epoch. A meeting's length is the broadcast time
  // from the first to the last published sentence of each of them, added up. Positions are broadcast time: a recording that
  // caught up from the start of a live stream covers more broadcast than the clock time it took (2026-11-04 forum: 2 h 25 min
  // of broadcast in 26 minutes).
  const meetings = new Map(); const owners = new Map();
  for (const row of registry.db.prepare('SELECT session_id,broadcast_id FROM broadcast_sessions').all())
    owners.set(row.session_id, [...owners.get(row.session_id) ?? [], row.broadcast_id]);
  let sessions = listCache.get(registry);
  if (!sessions) listCache.set(registry, sessions = new Map());
  const corrected = "json_extract(document,'$.ai_corrected')=1 AND trim(coalesce(json_extract(document,'$.corrected_text'),''))<>''";
  // Both reads stay inside the index segment_published_session (src/store.mjs); a document is read only for a sentence that is
  // new or has a new version since the last pass.
  const versions = registry.db.prepare('SELECT rowid AS row,version FROM segments WHERE session_id=? AND ' + corrected);
  const readRow = registry.db.prepare('SELECT document FROM segments WHERE rowid=?');
  // When a meeting was on air: its first published sentence (recording start plus the sentence position on the first timeline)
  // and the end of its last recording. Collection starts on the waiting screen and the council page's own on-air times are
  // unreliable (2026-12-15: recording from 09:16, page "live" at 09:22, end times at midnight), so neither is shown. Replay
  // recoveries run on the official video's clock and are left out.
  const recordings = new Map(registry.db.prepare("SELECT id,json_extract(document,'$.started_ms') AS started,json_extract(document,'$.ended_ms') AS ended,"
    + "json_extract(document,'$.replay_recovery') IS NOT NULL AS replay FROM sessions").all().map(row => [row.id, row]));
  const ends = new Map();
  for (const [session, ids] of owners) {
    const recording = recordings.get(session); if (!recording || recording.replay) continue;
    for (const id of ids) {
      const end = ends.get(id) ?? { until: 0, open: false }; ends.set(id, end);
      if (Number.isFinite(recording.ended)) end.until = Math.max(end.until, recording.ended); else end.open = true;
    }
  }
  for (const row of registry.db.prepare('SELECT session_id,count(*) AS total,sum(version) AS versions,max(rowid) AS last FROM segments WHERE '
    + corrected + ' GROUP BY session_id').all()) {
    const revision = [row.total,row.versions,row.last].join('/');
    let stats = sessions.get(row.session_id);
    if (stats?.revision !== revision) {
      // Every change to a stored sentence raises its version (src/store.mjs), so an unchanged version means an unchanged row.
      // During a meeting this reads the few new or corrected sentences instead of the whole session on every pass.
      const rows = stats?.rows ?? new Map(); const present = new Set();
      for (const { row: id, version } of versions.iterate(row.session_id)) {
        present.add(id);
        if (rows.get(id)?.version === version) continue;
        const segment = JSON.parse(readRow.get(id).document);
        rows.set(id, { version, speech: publicSpeech(segment), epoch: segment.timeline_epoch ?? 0, start: segment.start_ms, end: segment.end_ms });
      }
      for (const id of rows.keys()) if (!present.has(id)) rows.delete(id);
      const epochs = new Map(); let count = 0;
      for (const segment of rows.values()) {
        if (!segment.speech) continue;
        count++;
        const range = epochs.get(segment.epoch) ?? { first: Infinity, last: 0 };
        range.first = Math.min(range.first,segment.start); range.last = Math.max(range.last,segment.end);
        epochs.set(segment.epoch,range);
      }
      const duration = [...epochs.values()].reduce((sum,range) => sum + Math.max(0,range.last-range.first),0);
      sessions.set(row.session_id, stats = { revision, rows, count, duration, opening: epochs.get(0)?.first ?? Infinity });
    }
    for (const id of owners.get(row.session_id) ?? []) {
      const meeting = meetings.get(id) ?? { count: 0, duration: 0, first: Infinity }; meetings.set(id, meeting);
      meeting.count += stats.count; meeting.duration += stats.duration;
      const recording = recordings.get(row.session_id);
      if (recording && !recording.replay && Number.isFinite(recording.started)) meeting.first = Math.min(meeting.first, recording.started + stats.opening);
    }
  }
  return registry.minuteList().map(summary => [summary, registry.get(summary.id)]).filter(([, record]) => record?.test_run !== true).map(([summary, record]) => {
    const meeting = meetings.get(summary.id); const end = ends.get(summary.id);
    const aired = meeting && Number.isFinite(meeting.first) && end && !end.open && end.until > meeting.first
      ? { first_speech_ms: Math.round(meeting.first), recorded_until_ms: Math.round(end.until) } : {};
    return { ...summary, segment_count: meeting?.count ?? 0, ...(meeting ? { duration_ms: Math.round(meeting.duration) } : {}), ...aired,
      publication_policy: 'ai-corrected-v1', ...listDetails(registry, summary, record) };
  });
}
export function viewerMinutes(registry, id, { publicOrigin } = {}) {
  const stored = registry.minutes(id); if (!stored || registry.get(id)?.test_run === true) return null;
  const revision = registry.revision(id); const key = JSON.stringify([revision, stored.updated_ms, publicOrigin ?? '']);
  let entries = cache.get(registry); if (!entries) { entries = new Map(); cache.set(registry, entries); }
  if (entries.get(id)?.key === key) return entries.get(id).value;
  const rows = registry.segments(id);
  const published = registry.publishedSegments(id);
  const value = buildMinutes(registry.get(id), registry.sessions(id), published, registry.gaps(id),
    { participants: registry.participants(id), summary: registry.summary(id), finalSpeakers: registry.finalSpeakers(id),
      videoAlignment: registry.reviewState('video-alignment:' + id) });
  value.publication_policy = 'ai-corrected-v1'; value.pending_segment_count = rows.length - published.length;
  value.updated_ms = stored.updated_ms;
  const split = value.markdown.indexOf('\n\n');
  value.markdown = split < 0 ? value.markdown + '\n\n' + sourceHeader(value, publicOrigin) + '\n'
    : value.markdown.slice(0, split) + '\n\n' + sourceHeader(value, publicOrigin) + value.markdown.slice(split);
  value.warnings.unshift('AI 후보정이 완료된 문장만 표시합니다. 후보정 전 문장은 공개하지 않습니다.');
  if (published.length && stored.structured?.scope === 'published' && !stored.structured.stale) {
    value.structured = stored.structured; value.method = 'grounded_ai';
  }
  if (!entries.has(id) && entries.size >= 8) entries.delete(entries.keys().next().value);
  const spelled = spelledTerms(value); entries.set(id, { key, value: spelled }); return spelled;
}
