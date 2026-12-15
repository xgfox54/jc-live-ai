import { TranscriptState, publicationConnectionMessage, engineFromStatus, showEngineStatus } from './client-state.mjs';
import { subscribe, RecentEvents } from './subscription.mjs';
import { createLiveTransport } from './live-transport.mjs';
import { toggleSelection } from './selection.mjs';
import { ViewerStage } from './viewer-stage.mjs';
import { pollSnapshots, retryWithJitter } from './polling.mjs';
import './display.mjs';
import { CHANNELS, CHANNEL_IDS, committeeForChannel, channelNumber } from './committees.mjs';
import { KeywordAlerts } from './keyword-alerts.mjs';

const $ = selector => document.querySelector(selector);
const ids = CHANNEL_IDS;
const state = new TranscriptState();
const liveTransport = createLiveTransport();
const choices = new Map(); const stages = new Map();
const withCommittees = values => CHANNELS.map(committee => ({ page_url: '', video_id: null,
  ...values.find(stream => stream.stream_id === committee.stream_id), stream_id: committee.stream_id, name: committee.name }));
let streams = withCommittees([]); let selected = []; let subscription; let before = {};
// Channels the answering engine has. An engine from before the plenary channel (ch13) has 13 channels.
let served = null;
let delivery; let publication; let loaded = false; let schedule = null;
let refreshEpoch = 0; let snapshotKey = ''; let snapshotTag = '';
// While the event stream delivers data (a heartbeat comes every 5 to 10 seconds) the page already has every change, so the
// snapshot is read again only every 5 minutes as a check, and a page shown again keeps its stream. Before 2026-11-26 each
// screen read the snapshot every 2 minutes, hidden tabs included, and reconnected whenever its tab was shown again
// (docs/CLOUDFLARE.md).
let streamAt = 0; let snapshotAt = 0;
const streamAlive = () => Date.now() - streamAt < 20_000;
const SNAPSHOT_CHECK_MS = 300_000;
// The snapshot carries the meeting schedule. Only a source without it (the published copy read in poll mode) is asked separately.
let scheduleInSnapshot = false; let scheduleAsked = false;
// Events of the open stream that a snapshot read meanwhile may not hold yet (subscription.mjs).
const recent = new RecentEvents();
let snapshotRequest;
// A 304 reply means the desktop still reports the engine value of the last full snapshot.
let snapshotEngine;
const message = value => { $('#notice').textContent = value; };
const showEngine = value => showEngineStatus($('#engine-status'), value);
function watchChannels(next) {
  selected = next;
  message('');
  reconcile();
  renderChoices();
  // The open event stream covers every channel, so a new choice reads only the snapshot with the text of the chosen channels.
  // Before 2026-11-26 each choice closed the stream and opened another one.
  if (delivery?.mode === 'poll' || !streamAlive()) { connect(); return; }
  const signal = subscription.signal;
  retryWithJitter(() => refresh({ signal }), { signal }).catch(() => { if (!signal.aborted) connect(); });
}
// Keyword alerts may open a channel that is not selected yet; the two-channel limit still applies.
function openChannel(id, segmentId) {
  if (!selected.includes(id)) {
    const result = toggleSelection(selected, id, streams.map(stream => stream.stream_id));
    if (result.limited) { message('동시 시청은 2개까지 가능합니다. 선택한 방송 하나를 먼저 해제한 뒤 다시 눌러 주세요.'); return; }
    watchChannels(result.ids);
  }
  stages.get(id)?.reveal(segmentId);
}
const alerts = new KeywordAlerts({ open: openChannel, channelName: id => committeeForChannel(id)?.name ?? id });
const seoulToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(Date.now());
const dayLabel = date => {
  const [year, month, day] = date.split('-').map(Number);
  return month + '월 ' + day + '일(' + '일월화수목금토'[new Date(Date.UTC(year, month - 1, day)).getUTCDay()] + ')';
};
// Channel buttons use the short form ("12/22(화)") so the planned time fits one line on a phone.
const shortDay = date => {
  const [year, month, day] = date.split('-').map(Number);
  return month + '/' + day + '(' + '일월화수목금토'[new Date(Date.UTC(year, month - 1, day)).getUTCDay()] + ')';
};
// "12/15(화) 10:03~13:15": an ended meeting's first sentence and the end of its recording, in Seoul time.
const seoulIso = ms => new Date(ms + 9 * 3_600_000).toISOString();
const airedSpan = item => {
  if (!Number.isFinite(item?.first_speech_ms) || !Number.isFinite(item?.recorded_until_ms)) return '';
  const from = seoulIso(item.first_speech_ms); const until = seoulIso(item.recorded_until_ms);
  return shortDay(from.slice(0, 10)) + ' ' + from.slice(11, 16) + '~'
    + (until.slice(0, 10) === from.slice(0, 10) ? '' : shortDay(until.slice(0, 10)) + ' ') + until.slice(11, 16);
};
const upcoming = () => (schedule?.items ?? []).filter(item => item.date >= seoulToday());
async function api(path, options = {}) {
  const response = await liveTransport.fetch(path, options);
  const engine = engineFromStatus(response.status); if (engine) showEngine(engine);
  if (!response.ok && response.status !== 304) throw Object.assign(new Error('방송 정보를 불러오지 못했습니다. 다시 연결해 주세요.'),
    { retry: response.status >= 500 || response.status === 429, status: response.status });
  return response;
}
for (const id of ids) {
  // A card holds the channel button and, after a meeting ends, a link to its minutes (a link cannot sit inside a button).
  const card = document.createElement('div'); card.className = 'channel-card' + (committeeForChannel(id).general ? ' general-channel' : '');
  const choice = document.createElement('button'); choice.className = 'channel-choice'; choice.disabled = true;
  choice.setAttribute('aria-pressed', 'false');
  const number = document.createElement('span'); number.className = 'channel-number'; number.textContent = channelNumber(id);
  const name = document.createElement('strong'); const status = document.createElement('span'); status.className = 'channel-status';
  const minutes = document.createElement('a'); minutes.className = 'channel-minutes'; minutes.textContent = '회의록 보기'; minutes.hidden = true;
  minutes.setAttribute('aria-label', committeeForChannel(id).name + ' 회의록 보기');
  choice.append(number, name, status); card.append(choice, minutes); $('#channels').append(card);
  choices.set(id, { card, choice, name, status, minutes });
  choice.addEventListener('click', () => {
    const result = toggleSelection(selected, id, streams.map(stream => stream.stream_id));
    if (result.limited) { message('동시 시청은 2개까지 가능합니다. 선택한 방송 하나를 먼저 해제해 주세요.'); return; }
    watchChannels(result.ids);
  });
}
let activeOnly = false;
$('#active-filter').addEventListener('click', () => { activeOnly = !activeOnly; renderChoices(); });
// Meetings with published minutes. A channel whose record ended links to its meeting only when the minutes list has it.
let minutesIds = new Map(); let minutesAt = 0; let minutesLoading = false;
async function loadMinutesIds() {
  minutesLoading = true; minutesAt = Date.now();
  try {
    const response = await fetch('/api/viewer/minutes', { signal: AbortSignal.timeout(10_000) });
    if (response.ok) { minutesIds = new Map(((await response.json()).items ?? []).map(item => [item.id, item])); renderChoices(); }
  } catch { /* the link stays hidden; the channel button still works */ } finally { minutesLoading = false; }
}
function renderChoices() {
  const activeStates = ['running', 'draining', 'degraded', 'reconnecting'];
  const hasActive = ids.some(id => activeStates.includes(state.status.get(id)?.state));
  if (!hasActive) activeOnly = false;
  $('#active-filter').hidden = !hasActive;
  $('#active-filter').setAttribute('aria-pressed', String(activeOnly));
  const names = { running: '전사 중', draining: '전사 마무리 중', stopped: '기록 종료',
    degraded: '전사 지연', interrupted: '전사 중단', reconnecting: '재연결 중' };
  let missingMinutes = false;
  for (const id of ids) {
    const { card, choice, name, status, minutes } = choices.get(id); const stream = streams.find(item => item.stream_id === id);
    const chosen = selected.includes(id);
    choice.disabled = !stream || Boolean(served && !served.has(id)); choice.setAttribute('aria-pressed', String(chosen));
    card.classList.toggle('selected', chosen); card.classList.toggle('unavailable', choice.disabled);
    name.textContent = committeeForChannel(id).name;
    const next = upcoming().find(item => item.stream_id === id);
    const planned = next && (next.status === 'live' ? '방송 중 · ' : '방송 예정 · ') + shortDay(next.date) + ' ' + next.time;
    const when = next && shortDay(next.date) + ' ' + next.time;
    const current = state.status.get(id)?.state; const active = activeStates.includes(current);
    card.hidden = activeOnly && !active && !chosen;
    const label = (active ? names[current] : planned ?? names[current]) ?? (stream?.page_url ? '방송 주소 등록됨' : '예정된 방송 없음');
    // The broadcast state is a small label inside a plain card: colour, mark shape and text together (Carbon status
    // indicators, Atlassian Lozenge, Primer StateLabel, 2026-12-15). The card itself is not coloured.
    const broadcast = active || next?.status === 'live' ? 'live' : planned ? 'scheduled'
      : ['stopped', 'interrupted'].includes(current) ? 'ended' : '';
    if (broadcast) card.dataset.broadcast = broadcast; else delete card.dataset.broadcast;
    // The label already names the state, so a planned broadcast shows only its date and time beside it.
    const shown = document.createElement('span');
    if (label === planned) { shown.className = 'channel-when'; shown.textContent = when; } else shown.textContent = label;
    if (label === names.stopped) shown.className = 'record-ended';
    const meeting = label === names.stopped ? stream?.broadcast_id : null;
    const aired = document.createElement('span'); aired.className = 'channel-when'; aired.textContent = meeting ? airedSpan(minutesIds.get(meeting)) : '';
    const pill = document.createElement('span'); pill.className = 'status-pill';
    if (broadcast) { pill.dataset.broadcast = broadcast; pill.textContent = { scheduled: '방송 예정', live: '방송 중', ended: '방송 종료' }[broadcast]; }
    status.replaceChildren(...(broadcast ? [pill] : []), ...(chosen ? ['✓ 시청 선택 · '] : []), shown, ...(aired.textContent ? [aired] : []),
      ...(active && state.health.get(id)?.status === 'correction_delayed' ? [' · 교정 지연'] : []));
    minutes.hidden = !(meeting && minutesIds.has(meeting));
    card.classList.toggle('has-minutes', !minutes.hidden);
    if (!minutes.hidden) minutes.href = '/minutes?meeting=' + encodeURIComponent(meeting);
    if (meeting && !minutesIds.has(meeting)) missingMinutes = true;
  }
  // Read the minutes list on first load and again (at most every 2 minutes) while an ended meeting is not in it yet.
  if (loaded && missingMinutes && !minutesLoading && Date.now() - minutesAt > (minutesAt ? 120_000 : 0)) loadMinutesIds();
  $('#selection-count').textContent = selected.length + ' / 2 선택';
  if (loaded) {
    const available = streams.some(stream => stream.page_url && !['stopped', 'interrupted'].includes(state.status.get(stream.stream_id)?.state));
    $('#empty-view h2').textContent = available ? '시청할 방송을 선택해 주세요' : '현재 진행 중인 방송 채널이 없습니다.';
    $('#empty-view p').hidden = !available;
    $('#empty-view').classList.toggle('compact', !available);
  }
}
function renderSchedule() {
  const items = upcoming(); const days = new Map();
  for (const item of items) days.set(item.date, [...(days.get(item.date) ?? []), item]);
  $('#schedule').hidden = !items.length;
  $('#schedule-list').replaceChildren(...[...days].map(([date, list]) => {
    const day = document.createElement('section'); day.className = 'schedule-day';
    const heading = document.createElement('h3'); heading.textContent = dayLabel(date) + (date === seoulToday() ? ' 오늘' : '');
    const rows = document.createElement('ul');
    for (const item of list) {
      const row = document.createElement('li'); row.className = 'schedule-item';
      const time = document.createElement('time'); time.dateTime = item.starts_at; time.textContent = item.time;
      const title = document.createElement('span'); title.className = 'schedule-title'; title.textContent = item.title;
      const channel = document.createElement('span'); channel.className = 'schedule-channel';
      const committee = item.stream_id && committeeForChannel(item.stream_id);
      channel.textContent = (item.status === 'live' ? '방송 중 · ' : '') + (committee ? channelNumber(item.stream_id) + ' ' + committee.name + ' 채널' : '위원회 채널 외 방송');
      row.append(time, title, channel); rows.append(row);
    }
    day.append(heading, rows); return day;
  }));
}
async function loadSchedule() {
  try { schedule = await (await api('/api/schedule')).json(); } catch { return; }
  renderSchedule(); renderChoices();
}
function useSchedule(value) {
  scheduleInSnapshot = Boolean(value);
  if (value) { schedule = value; renderSchedule(); }
  else if (!scheduleAsked) { scheduleAsked = true; loadSchedule(); }
}
function reconcile() {
  selected = selected.filter(id => streams.some(stream => stream.stream_id === id));
  for (const [id, stage] of stages) if (!selected.includes(id)) { stage.dispose(); stages.delete(id); }
  for (const id of selected) {
    const stream = streams.find(item => item.stream_id === id);
    if (!stages.has(id)) {
      const stage = new ViewerStage({ stream, api, state, message, before: before[id],
        hasSnapshot: () => snapshotKey.split(',').includes(id),
        close: () => { watchChannels(selected.filter(value => value !== id)); choices.get(id).choice.focus(); },
        sound: () => { for (const [otherId, other] of stages) if (otherId !== id) other.setMuted(true); } });
      stages.set(id, stage); $('#watch-grid').append(stage.element);
    } else stages.get(id).update(stream);
    stages.get(id).render();
  }
  $('#watch-grid').classList.toggle('dual', selected.length === 2);
  $('#empty-view').hidden = selected.length > 0;
}
async function refresh({ signal = subscription?.signal } = {}) {
  const epoch = ++refreshEpoch; const key = [...selected].sort().join(',');
  snapshotRequest?.abort(); snapshotRequest = new AbortController();
  const requestSignal = AbortSignal.any([snapshotRequest.signal, AbortSignal.timeout(15000), ...(signal ? [signal] : [])]);
  try {
  const response = await api('/api/snapshot?text_streams=' + encodeURIComponent(key), { signal: requestSignal,
    headers: key === snapshotKey && snapshotTag ? { 'If-None-Match': snapshotTag } : {} });
  requestSignal.throwIfAborted();
  if (epoch !== refreshEpoch) return;
  snapshotAt = Date.now();
  if (response.status === 304) { showEngine(snapshotEngine); if (scheduleInSnapshot) renderSchedule(); reconcile(); renderChoices(); return; }
  const snapshot = await response.json();
  if (epoch !== refreshEpoch || requestSignal.aborted) return;
  snapshotKey = key; snapshotTag = response.headers.get('etag') ?? ''; snapshotEngine = snapshot.engine;
  served = new Set(snapshot.streams.map(stream => stream.stream_id));
  streams = withCommittees(snapshot.streams); before = snapshot.before; delivery = snapshot.delivery; publication = snapshot.publication; state.reset(snapshot); loaded = true;
  showEngine(snapshot.engine); useSchedule(snapshot.schedule);
  // Events the stream delivered after this snapshot was built are applied again. A snapshot older than the kept events
  // (another processor answered) starts the connection again.
  const newer = recent.after(snapshot.event_id);
  if (newer === null) { queueMicrotask(connect); return; }
  // The pending list of the snapshot is older than these sentences and cannot say which of them are still drafts; an event
  // on the stream drops the list of its channel the same way (client-state.mjs).
  for (const event of newer) if (['segment', 'live-segment'].includes(event.kind)) state.livePending.delete(event.payload.stream_id);
  for (const event of newer) if (state.apply(event)) onEvent(event);
  reconcile(); renderChoices();
  } catch (error) {
    // An engine without a chosen channel refuses it (HTTP 400, for example after a switch to an older engine). The choice is
    // dropped and the channels are read again.
    if (error.status === 400 && key && epoch === refreshEpoch) { selected = []; served = null; reconcile(); return refresh({ signal }); }
    if (epoch === refreshEpoch) throw error;
  }
}
function onEvent(event) {
  if (['segment', 'live-segment'].includes(event.kind) && event.payload.ai_corrected === true) alerts.inspect(event.payload);
  if (event.kind === 'stream') {
    const previous = streams.find(stream => stream.stream_id === event.payload.stream_id);
    if (event.payload.deleted || previous?.broadcast_id !== event.payload.broadcast_id) {
      for (const item of [...state.segments.values()]) if (item.stream_id === event.payload.stream_id) state.segments.delete(item.segment_id);
      state.gaps.delete(event.payload.stream_id); state.status.delete(event.payload.stream_id);
      before[event.payload.stream_id] = Number.MAX_SAFE_INTEGER;
    }
    streams = streams.filter(stream => stream.stream_id !== event.payload.stream_id);
    if (!event.payload.deleted) streams.push(event.payload); streams = withCommittees(streams); reconcile();
  } else if (event.kind === 'delivery-health') {
    if (event.payload.engine) showEngine(event.payload.engine);
    for (const stage of stages.values()) stage.render();
  }
  else if (['segment', 'live-segment', 'gap', 'partial', 'session', 'status'].includes(event.kind)) stages.get(event.payload.stream_id)?.render();
  renderChoices();
}
async function connect() {
  subscription?.abort(); subscription = new AbortController(); recent.clear();
  const signal = subscription.signal;
  $('#retry').hidden = true; $('#connection').textContent = '연결 중';
  try {
    await retryWithJitter(() => refresh({ signal }), { signal });
    if (signal.aborted) return;
    message('');
    if (delivery?.mode === 'poll') {
      const showConnection = ok => {
        $('#connection').textContent = publicationConnectionMessage(delivery, publication, ok);
      };
      showConnection(true);
      pollSnapshots({ refresh, signal, interval: delivery.interval_ms, connection: showConnection,
        hidden: () => document.visibilityState === 'hidden' });
      return;
    }
    pollSnapshots({ interval: liveTransport.recoveryInterval, maxInterval: liveTransport.recoveryInterval, signal, connection: () => {}, refresh,
      hidden: () => document.visibilityState === 'hidden', skip: () => streamAlive() && Date.now() - snapshotAt < SNAPSHOT_CHECK_MS });
    // A 'reset' answer means the server cannot continue from the last event; the kept events no longer match its snapshot.
    subscribe({ api, state, signal, recent, refresh: () => { recent.clear(); return refresh({ signal }); },
      received: () => { streamAt = Date.now(); }, changed: onEvent,
      connection: value => { $('#connection').textContent = value === '연결됨' ? '' : '다시 연결하는 중입니다'; }
    }).catch(() => { if (!signal.aborted) { message('연결이 끊겼습니다. 다시 연결해 주세요.'); $('#retry').hidden = false; } });
  } catch (error) {
    if (signal.aborted) return;
    message(error.message); $('#connection').textContent = '연결하지 못했습니다'; $('#retry').hidden = false;
    if (!scheduleAsked) { scheduleAsked = true; loadSchedule(); }
  }
}
$('#retry').addEventListener('click', connect);
setInterval(() => { if (document.visibilityState !== 'hidden' && !scheduleInSnapshot) loadSchedule(); }, 600_000);
window.addEventListener('pagehide', () => { subscription?.abort(); for (const stage of stages.values()) stage.dispose(); stages.clear(); });
window.addEventListener('pageshow', event => { if (event.persisted) connect(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { if (delivery?.mode === 'poll' || !streamAlive()) connect(); }
  else if (delivery?.mode === 'poll') subscription?.abort();
});
renderChoices(); connect();
