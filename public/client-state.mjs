// Elapsed time as 00:00:00, shared by the minutes page and the minutes export.
export const clockTime = ms => { const s = Math.floor(ms / 1000); return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(n => String(n).padStart(2, '0')).join(':'); };
// "02시간 05분": a meeting's length in the minutes list, in whole minutes.
export const hoursMinutes = ms => { const minutes = Math.floor(ms / 60_000); return String(Math.floor(minutes / 60)).padStart(2, '0') + '시간 ' + String(minutes % 60).padStart(2, '0') + '분'; };
const summaryMessages = {
  awaiting_text: '요약에 사용할 후보정 문장을 기다립니다.', queued: '회의록 요약을 시작할 차례입니다.',
  waiting_resource: '다른 작업이 끝나면 회의록 요약을 시작합니다.', summarizing: '발언을 묶어 시간순 요약을 작성하고 있습니다.',
  composing: '시간순 요약을 바탕으로 전체 회의 요약을 작성하고 있습니다.', saved: '전체 회의 요약을 저장했습니다.',
  notes_saved: '시간순 요약을 저장했습니다. 전체 요약은 아직 없습니다.', paused: '관리자가 회의록 요약을 일시 중지했습니다.',
  retry: '요약 작업에 실패해 다시 시도할 차례를 기다립니다.', manual: '자동 요약을 실행할 수 없습니다. 관리자 설정을 확인해 주세요.'
};
export function viewerHealthMessage(health, now = Date.now()) {
  if (health?.summary_stage && summaryMessages[health.summary_stage]) {
    const correction = ['processing', 'delayed'].includes(health.stages?.correction) ? ' 일부 문장은 후보정을 기다립니다.' : '';
    return '받아쓰기가 끝났습니다. ' + summaryMessages[health.summary_stage] + correction;
  }
  if (health?.stages?.ingestion === 'stopped' && health.stages.transcription === 'stopped'
    && health.status === 'correction_delayed')
    return '방송 기록 수집이 종료되었습니다. 일부 문장은 AI 후보정을 기다리고 있습니다.';
  switch (health?.status) {
    case 'waiting': return '방송 음성 수신을 기다립니다.';
    case 'silent': return '음성을 수신하고 있습니다. 현재 감지된 발언이 없습니다.';
    case 'processing': return health.stage === 'correction' ? '받아쓰기 내용을 AI가 후보정하고 있습니다.' : '수신한 음성을 받아쓰고 있습니다.';
    case 'correction_delayed': return Number.isFinite(health.last_corrected_ms) && Number.isFinite(health.last_received_ms)
      && health.last_corrected_ms >= health.last_received_ms - 60000 && now - health.last_corrected_ms <= 180000
      ? '일부 문장의 후보정이 지연되고 있습니다. 새로 완료된 문장은 계속 표시합니다.'
      : 'AI 후보정이 지연되고 있습니다. 완료된 문장은 계속 표시합니다.';
    case 'delayed': return health.stage === 'ingestion' ? '방송 음성 수신이 지연되고 있습니다. 공식 영상에서 방송 상태를 확인해 주세요.'
      : health.stage === 'publication' ? '새 받아쓰기 자료의 게시가 지연되고 있습니다. 마지막 게시 자료를 표시합니다.'
        : '회의록 받아쓰기가 지연되고 있습니다. 완료된 문장은 계속 표시합니다.';
    case 'ready': return 'AI 후보정이 완료된 받아쓰기 내용을 표시합니다.';
    case 'stopped': return '방송 기록 수집이 종료되었습니다.';
    default: return '';
  }
}

export function transcriptionBusy(health, pending, pause, state) {
  if (pause || health?.summary_stage || ['stopped', 'interrupted'].includes(state) || health?.stages?.transcription === 'stopped') return false;
  return health?.stages?.transcription === 'processing' || (pending && !health?.stages && health?.status === 'processing');
}

export function publicationConnectionMessage(delivery, publication, received, now = Date.now()) {
  if (!received) return '새 자료 수신이 지연되고 있습니다';
  const published = delivery?.published_ms;
  const threshold = Number.isFinite(publication?.stale_after_ms) && publication.stale_after_ms > 0 ? publication.stale_after_ms : 120_000;
  if (!Number.isFinite(published) || published <= 0) return '게시 시각을 확인할 수 없습니다';
  if (publication?.content_driven === true && publication.active === false)
    return '저장된 자료 · 최근 변경 ' + new Date(published).toLocaleTimeString('ko-KR');
  if (now - published > threshold) return '새 자료 게시가 지연되고 있습니다 · 최근 갱신 ' + new Date(published).toLocaleTimeString('ko-KR');
  return '최근 갱신 ' + new Date(published).toLocaleTimeString('ko-KR');
}

// Header indicator of the desktop transcription engine. Values other than 'running' and 'stopped'
// (an older desktop, or a published snapshot without the field) hide it.
const ENGINE_VIEWS = new Map([
  ['running', { label: '정상', title: '실시간 받아쓰기가 정상 작동 중입니다.' }],
  ['stopped', { label: '일시중단', title: '실시간 받아쓰기가 일시 중단되었습니다. 저장된 회의록은 계속 볼 수 있습니다.' }],
]);
// The live proxy answers 502-504 when the desktop or its tunnel cannot be reached.
export const engineFromStatus = status => [502, 503, 504].includes(status) ? 'stopped' : null;
export function showEngineStatus(element, value) {
  const view = ENGINE_VIEWS.get(value);
  element.hidden = !view; if (!view) return;
  element.dataset.engine = value; element.title = view.title;
  element.querySelector('.engine-label').textContent = view.label;
}

function durationText(milliseconds) {
  const total = Math.max(0, Math.round(milliseconds / 1000));
  if (total < 60) return total + '초';
  const minutes = Math.floor(total / 60); const seconds = total % 60;
  if (minutes < 60) return minutes + '분' + (seconds ? ' ' + seconds + '초' : '');
  return Math.floor(minutes / 60) + '시간' + (minutes % 60 ? ' ' + (minutes % 60) + '분' : '');
}

// Measured from the start of each recognized audio chunk, so it covers the wait a viewer actually sees.
export function deliveryMetricsText(health) {
  const parts = [];
  for (const [label, value] of [['1차 받아쓰기', health?.latency?.draft], ['AI 후보정', health?.latency?.corrected]])
    if (value) parts.push(label + ' 평균 ' + durationText(value.avg_ms) + ', 최대 ' + durationText(value.max_ms));
  return parts.length ? '발언 후 표시까지 걸린 시간(최근 10분) · ' + parts.join(' · ') : '';
}

const RECESS = /정회(?:를|함을)?\s*선포/;
const ADJOURN = /산회(?:를|함을)?\s*선포/;
// Courtesy replies never resume a meeting, and neither does a remark received within a minute of the declaration
// (2026-10-23: "산회를 선포합니다." was followed five seconds later by "수고하셨습니다. 시간 너무 길어.").
const COURTESY = /^(?:\s*(?:감사합니다|고맙습니다|수고하셨습니다|수고 많으셨습니다|네|예)[.,!?…~\s]*)+$/;
const TRAILING_MS = 60_000;
export const publicItem = item => (item.ai_corrected === true || item.display_state === 'draft') && Boolean(item.text?.trim());
// 'recess' or 'adjourned' while a chair's 정회·산회 declaration is still the newest speech of the broadcast, otherwise null.
// Six newer sentences mean the meeting went on, whatever their timing.
export function meetingPause(items) {
  const after = [];
  for (let index = items.length - 1; index >= 0 && after.length < 6; index--) {
    const item = items[index];
    if (!publicItem(item) || COURTESY.test(item.text)) continue;
    const pause = ADJOURN.test(item.text) ? 'adjourned' : RECESS.test(item.text) ? 'recess' : null;
    if (pause) return after.every(next => next.audio_received_ms - item.audio_received_ms <= TRAILING_MS) ? pause : null;
    after.push(item);
  }
  return null;
}
export function meetingStateText(health, pause, now = Date.now()) {
  if (!health || health.status === 'stopped' || health.stages?.ingestion === 'stopped') return '';
  if (health.backlog_ms >= 60_000) return '받아쓰기가 방송보다 약 ' + durationText(health.backlog_ms) + ' 늦습니다. 받은 순서대로 처리하고 있습니다.';
  if (pause === 'adjourned') return '산회가 선포되었습니다.';
  if (pause === 'recess') return '정회가 선포된 뒤 새 발언이 없습니다.';
  const last = health.last_speech_ms;
  if (Number.isFinite(last) && now - last >= 60_000 && ['silent', 'ready', 'waiting'].includes(health.status))
    return '마지막 발언은 ' + durationText(now - last) + ' 전에 받았습니다. 새 발언을 기다립니다.';
  return '';
}
// Minutes list: newest meeting first by its scheduled date, or the collection start of a broadcast without a schedule.
// Entries without a readable date go last; equal dates keep the server order.
const meetingDate = item => {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}))?/.exec(item.scheduled_at ?? '');
  return match ? Date.UTC(match[1], match[2] - 1, match[3], match[4] ?? 0, match[5] ?? 0) : -Infinity;
};
export const newestMeetingsFirst = items => [...items].sort((a, b) => (meetingDate(b) - meetingDate(a)) || 0);

export function mergeTranscriptItems(current, incoming, prepend = false) {
  const values = new Map();
  for (const item of prepend ? [...incoming, ...current] : [...current, ...incoming]) {
    const previous = values.get(item.segment_id);
    if (!previous || previous.version <= item.version) values.set(item.segment_id, item);
  }
  return [...values.values()].sort((a, b) => Number.isSafeInteger(a.sequence) && Number.isSafeInteger(b.sequence) ? a.sequence - b.sequence : 0);
}

export class TranscriptHistory {
  constructor() { this.items = []; this.before = null; this.bridge = null; }
  reconcilePending(manifest, broadcastId) {
    if (manifest?.complete !== true || (manifest.broadcast_id ?? null) !== (broadcastId ?? null)) return;
    const pending = new Set(manifest.segment_ids);
    this.items = this.items.map(item => item.stream_id === manifest.stream_id && item.display_state === 'draft' && !pending.has(item.segment_id)
      ? { ...item, display_state: 'reconciling', text: '' } : item);
  }
  update(items, before) {
    // Only published sentences of the snapshot and of pages are contiguous. A live preview (display_state) can be an old
    // sentence whose text changed lately; counting it made the record look complete back to that sentence (2026-11-21:
    // a preview from 4,000 sequences back hid about 1,000 sentences in between).
    const ordered = items.filter(item => Number.isSafeInteger(item.sequence) && item.sequence > 0 && !item.display_state);
    const oldest = ordered.length ? Math.min(...ordered.map(item => item.sequence)) : before;
    const newest = this.items.reduce((last, item) => Math.max(last, item.sequence ?? 0), 0);
    // A record read to its start without any sentence keeps cursor 0 until a published sentence arrives. Moving it back to
    // the newest page made every open channel without sentences ask again as soon as the empty answer arrived (2026-11-25:
    // 47,144 Worker requests in one hour before the first sentences of the day, docs/CLOUDFLARE.md).
    if (this.before === null || (!this.items.length && ordered.length)) this.before = oldest ?? Number.MAX_SAFE_INTEGER;
    else if (newest && ordered.length && oldest > newest) {
      this.bridge = { before: Math.max(oldest, this.bridge?.before ?? 0), target: Math.min(newest, this.bridge?.target ?? newest) };
    }
    this.items = mergeTranscriptItems(this.items, items);
  }
  get cursor() { return this.bridge?.before ?? this.before ?? Number.MAX_SAFE_INTEGER; }
  addPage(page, requested) {
    const next = page.before ?? 0;
    if (!Number.isSafeInteger(next) || next < 0 || next >= requested) throw new Error('이전 기록 조회 위치를 확인하지 못했습니다. 다시 시도해 주세요.');
    this.items = mergeTranscriptItems(this.items, page.items, true);
    if (this.bridge && next > this.bridge.target) this.bridge.before = next;
    else { this.bridge = null; this.before = Math.min(this.before ?? requested, next); }
  }
}

export class TranscriptState {
  constructor() { this.cursor = 0; this.segments = new Map(); this.status = new Map(); this.gaps = new Map(); this.partials = new Map(); this.health = new Map(); this.livePending = new Map(); }
  updateHealth(snapshot) {
    this.health.clear();
    for (const health of snapshot.health ?? []) this.health.set(health.stream_id, health);
  }
  reset(snapshot) {
    this.segments.clear(); this.status.clear(); this.gaps.clear(); this.partials.clear();
    this.cursor = snapshot.event_id;
    this.updateHealth(snapshot);
    this.livePending = new Map((snapshot.live_pending ?? []).map(item => [item.stream_id, item]));
    for (const segment of snapshot.segments) this.put(segment);
    for (const segment of snapshot.live_segments ?? []) this.put(segment);
    for (const state of snapshot.states ?? []) { this.status.set(state.stream_id, state); if (state.partial) this.partials.set(state.stream_id, state.partial); }
    for (const gap of snapshot.gaps ?? []) this.gaps.set(gap.stream_id, gap);
  }
  put(segment) {
    const current = this.segments.get(segment.segment_id);
    if (!current || current.version < segment.version) this.segments.set(segment.segment_id, segment);
    const channel = [...this.segments.values()].filter(s => s.stream_id === segment.stream_id);
    for (const old of channel.slice(0, Math.max(0, channel.length - 200))) this.segments.delete(old.segment_id);
  }
  apply(event) {
    if (event.kind === 'delivery-health') { this.updateHealth(event.payload); return true; }
    if (event.event_id <= this.cursor) return false;
    switch (event.kind) {
      case 'segment': case 'live-segment': this.put(event.payload); this.partials.delete(event.payload.stream_id); this.livePending.delete(event.payload.stream_id); break;
      case 'partial': this.partials.set(event.payload.stream_id, event.payload); break;
      case 'session': case 'status': this.status.set(event.payload.stream_id, event.payload); if (!event.payload.partial) this.partials.delete(event.payload.stream_id); break;
      case 'gap': this.gaps.set(event.payload.stream_id, event.payload); break;
      case 'heartbeat': break;
      case 'stream': break;
      case 'reset': return false;
      default: return false;
    }
    this.cursor = event.event_id; return true;
  }
}
