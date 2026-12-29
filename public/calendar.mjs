import { createLiveTransport } from './live-transport.mjs';
import { retryWithJitter } from './polling.mjs';

export const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];
const DAY = 86_400_000;
const at = date => Date.parse(date + 'T00:00:00Z');
export const addDays = (date, days) => new Date(at(date) + days * DAY).toISOString().slice(0, 10);
export const moveMonth = (month, count) => { const [y, m] = month.split('-').map(Number); return new Date(Date.UTC(y, m - 1 + count, 1)).toISOString().slice(0, 7); };
export const monthName = month => month.slice(0, 4) + '년 ' + Number(month.slice(5, 7)) + '월';
export const dayName = date => Number(date.slice(5, 7)) + '월 ' + Number(date.slice(8, 10)) + '일(' + WEEKDAYS[new Date(at(date)).getUTCDay()] + ')';
export const periodName = ({ start, end }) => start.slice(0, 4) + '년 ' + dayName(start) + (end === start ? '' : ' ~ ' + (end.slice(0, 4) === start.slice(0, 4) ? '' : end.slice(0, 4) + '년 ') + dayName(end));
// Weeks of the month from Sunday; the last week is left out when it lies wholly in the next month.
export function monthWeeks({ month, from, items, sessions }, committee = '') {
  const weeks = [];
  for (let week = 0; week < 6; week++) {
    const start = addDays(from, week * 7); const end = addDays(start, 6);
    if (week && start.slice(0, 7) > month) break;
    const days = WEEKDAYS.map((_, index) => {
      const date = addDays(start, index);
      return { date, inside: date.slice(0, 7) === month, items: items.filter(item => item.date === date && (!committee || item.committee === committee)) };
    });
    // Parts of the row covered by a session, and the free days between them, in column counts.
    const bands = []; let column = 0;
    for (const session of sessions.filter(item => item.start <= end && item.end >= start)) {
      const first = Math.max(column, (at(session.start) - at(start)) / DAY); const last = Math.min(6, (at(session.end) - at(start)) / DAY);
      if (last < first) continue;
      if (first > column) bands.push({ span: first - column }); bands.push({ span: last - first + 1, session }); column = last + 1;
    }
    if (bands.length && column < 7) bands.push({ span: 7 - column });
    weeks.push({ start, days, bands });
  }
  return weeks;
}
export const committeeOptions = items => [...new Set(items.map(item => item.committee).filter(Boolean))]
  .sort((a, b) => Number(b === '본회의') - Number(a === '본회의') || a.localeCompare(b, 'ko'));
// An entry without its committee in the title ("현장방문") names it.
export const subtitle = item => item.committee && !item.title.includes(item.committee) ? item.committee : '';
export const timeName = item => item.time ?? item.time_note ?? '시간 미정';

const make = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; };
const external = (href, text) => { const link = make('a', '', text); link.href = href; link.target = '_blank'; link.rel = 'noopener noreferrer'; return link; };
const official = href => /^https:\/\/www\.council\.jeju\.kr\//.test(href ?? '');

function start() {
  const byId = id => document.getElementById(id); const transport = createLiveTransport();
  const section = byId('calendar'); const body = byId('calendar-body'); const title = byId('calendar-title'); const notice = byId('calendar-notice');
  const committee = byId('calendar-committee'); const detail = byId('calendar-detail'); const status = byId('calendar-status'); const unread = byId('calendar-unread');
  const requested = () => { const month = new URLSearchParams(location.search).get('month'); return /^20\d{2}-(?:0[1-9]|1[0-2])$/.test(month ?? '') ? month : null; };
  let view = null; let controller = null; let timer = null;

  const closing = () => { const form = make('form', 'calendar-close'); form.method = 'dialog'; form.append(make('button', 'secondary', '닫기')); return form; };
  const facts = rows => { const list = make('dl', 'meeting-facts'); for (const [name, value] of rows) if (value) list.append(make('dt', '', name), make('dd', '', value)); return list; };
  const heading = text => { const node = make('h2', '', text); node.id = 'calendar-detail-title'; return node; };
  // The dialog is inside the full screen section, or it would not be visible there.
  const open = nodes => { (document.fullscreenElement ?? document.querySelector('main')).append(detail); detail.replaceChildren(...nodes, closing()); detail.showModal(); detail.scrollTop = 0; };
  function showItem(item) {
    const session = view.sessions.find(value => value.number === item.session);
    const nodes = [heading(item.title), facts([['일시', dayName(item.date) + ' ' + timeName(item)], ['회기', session?.name ?? (item.session ? '제' + item.session + '회' : '')],
      ['위원회', subtitle(item)], ['장소', item.place]])];
    if (item.agenda.length) {
      const list = make('ul', 'calendar-agenda');
      for (const line of item.agenda) list.append(make('li', /^[【\[《□]/.test(line) ? 'calendar-agenda-group' : '', line));
      nodes.push(make('h3', '', item.group === 'event' ? '행사 내용' : '안건과 내용'), list);
    } else nodes.push(make('p', 'help', '의회 누리집에 안건이 올라오지 않았습니다.'));
    const links = make('p', 'calendar-links');
    if (item.date === view.today && item.source === 'broadcast') { const live = make('a', '', '방송 시청 화면으로 이동'); live.href = '/'; links.append(live); }
    if (official(item.source_url)) links.append(external(item.source_url, item.source === 'broadcast' ? '의회 생방송 일정 원문' : '의회 의사일정 공지 원문'));
    if (official(item.notice_url)) links.append(external(item.notice_url, '의회 의사일정 공지 원문'));
    nodes.push(links, make('p', 'help', item.source === 'broadcast' ? '의회 생방송 일정에 등록된 일정입니다.' : '의회 의사일정 공지에 실린 일정입니다. 생방송 일정에는 올라오지 않았습니다.'));
    open(nodes);
  }
  function showSession(session) {
    const nodes = [heading(session.name), facts([['기간', periodName(session)]])];
    if (session.notes.length) { const list = make('ul', 'calendar-agenda'); for (const line of session.notes) list.append(make('li', '', line)); nodes.push(make('h3', '', '주요 처리안건'), list); }
    const links = make('p', 'calendar-links'); if (official(session.source_url)) links.append(external(session.source_url, '의회 연간일정 원문')); nodes.push(links); open(nodes);
  }
  function itemButton(item) {
    const button = make('button', 'calendar-item'); button.type = 'button'; button.dataset.group = item.group;
    if (item.date < view.today) button.classList.add('past');
    if (!item.time) button.classList.add('untimed');
    button.append(make('span', 'calendar-time', timeName(item)), make('span', 'calendar-name', item.title));
    if (subtitle(item)) button.append(make('span', 'calendar-sub', subtitle(item)));
    button.addEventListener('click', () => showItem(item)); return button;
  }
  function sessionButton(session) {
    const button = make('button', 'calendar-session', session.name); button.type = 'button';
    button.setAttribute('aria-label', session.name + ', ' + periodName(session)); button.addEventListener('click', () => showSession(session)); return button;
  }
  function table(weeks) {
    const node = make('table', 'calendar-grid'); node.append(make('caption', 'visually-hidden', monthName(view.month) + ' 의사일정'));
    const head = make('tr'); for (const name of WEEKDAYS) { const cell = make('th', '', name); cell.scope = 'col'; cell.abbr = name + '요일'; head.append(cell); }
    const top = make('thead'); top.append(head); node.append(top); const rows = make('tbody');
    for (const week of weeks) {
      if (week.bands.length) {
        const row = make('tr', 'calendar-bands');
        for (const band of week.bands) { const cell = make('td'); cell.colSpan = band.span; if (band.session) cell.append(sessionButton(band.session)); row.append(cell); }
        rows.append(row);
      }
      const row = make('tr', 'calendar-week');
      for (const day of week.days) {
        const cell = make('td', day.inside ? '' : 'outside'); const number = make('time', 'calendar-date', String(Number(day.date.slice(8)))); number.dateTime = day.date;
        if (!day.inside) number.textContent = Number(day.date.slice(5, 7)) + '.' + number.textContent;
        if (day.date === view.today) { cell.classList.add('today'); cell.setAttribute('aria-current', 'date'); number.append(make('span', 'calendar-today', '오늘')); }
        cell.append(number, ...day.items.map(itemButton)); row.append(cell);
      }
      rows.append(row);
    }
    node.append(rows); return node;
  }
  // Narrow screens show the days with entries one below the other.
  function agenda(weeks) {
    const node = make('div', 'calendar-list');
    for (const session of view.sessions.filter(item => item.start.slice(0, 7) <= view.month && item.end.slice(0, 7) >= view.month)) node.append(sessionButton(session));
    for (const day of weeks.flatMap(week => week.days).filter(item => item.inside && item.items.length)) {
      const group = make('section', day.date === view.today ? 'today' : ''); group.append(make('h3', '', dayName(day.date) + (day.date === view.today ? ' 오늘' : '')), ...day.items.map(itemButton)); node.append(group);
    }
    return node;
  }
  const moment = ms => new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);
  function render() {
    const month = view.items.filter(item => item.date.slice(0, 7) === view.month); const chosen = committee.value;
    const names = committeeOptions(month); if (chosen && !names.includes(chosen)) names.push(chosen);
    committee.replaceChildren(new Option('전체', ''), ...names.map(name => new Option(name, name))); committee.value = chosen;
    title.textContent = monthName(view.month); document.title = 'JC-LIVE · ' + monthName(view.month) + ' 의사일정';
    byId('calendar-prev').disabled = view.month <= view.first_month; byId('calendar-next').disabled = view.month >= view.last_month;
    byId('calendar-today').disabled = view.month === view.today.slice(0, 7);
    const weeks = monthWeeks(view, chosen); body.replaceChildren(table(weeks), agenda(weeks)); body.setAttribute('aria-busy', 'false');
    notice.replaceChildren(); notice.hidden = month.some(item => !chosen || item.committee === chosen);
    if (!notice.hidden) {
      const next = view.next_session;
      notice.append(make('span', '', !view.status.checked_ms && !view.items.length ? '의사일정을 아직 받지 못했습니다. 잠시 뒤 다시 확인해 주세요.' : chosen ? '이 달에는 ' + chosen + ' 일정이 없습니다.' : '이 달에 등록된 회의 일정이 없습니다.'));
      if (next && next.start.slice(0, 7) > view.month) {
        notice.append(make('span', '', '다음 회기는 ' + next.name + '(' + periodName(next) + ')입니다.'));
        const go = make('button', 'secondary', monthName(next.start.slice(0, 7)) + ' 보기'); go.type = 'button'; go.addEventListener('click', () => move(next.start.slice(0, 7))); notice.append(go);
      }
    }
    const { checked_ms, next_ms, late, failed } = view.status;
    status.textContent = (checked_ms ? '마지막 확인 ' + moment(checked_ms) + ', ' : '') + '다음 확인 ' + moment(next_ms) + '.'
      + (late && failed.length ? ' ' + failed.join(', ') + ' 자료를 받지 못해 이전 내용을 표시합니다. 자동으로 다시 확인합니다.' : late && checked_ms ? ' 오늘 오전 11시 자료를 확인하고 있습니다.' : '');
    unread.hidden = !view.unread.length; unread.replaceChildren();
    if (view.unread.length) {
      unread.append(make('p', '', '첨부 문서를 열 수 없어 달력에 넣지 못한 공지입니다. 원문을 확인해 주세요.')); const list = make('ul');
      for (const item of view.unread) if (official(item.source_url)) { const row = make('li'); row.append(external(item.source_url, item.title)); list.append(row); }
      unread.append(list);
    }
  }
  // A page left open reads the new schedule a few minutes after the collection at 11:00; the random delay spreads the viewers.
  function plan() {
    clearTimeout(timer); const wait = view.status.late ? 10 * 60_000 : Math.max(60_000, view.status.next_ms - Date.now() + 3 * 60_000);
    timer = setTimeout(() => load(followsToday ? null : view.month, { quiet: true }), Math.min(wait + Math.random() * 3 * 60_000, 2_000_000_000));
  }
  let followsToday = !requested();
  async function load(month, { quiet = false } = {}) {
    controller?.abort(); const current = controller = new AbortController(); if (!quiet) body.setAttribute('aria-busy', 'true');
    try {
      const value = await retryWithJitter(async () => {
        const response = await transport.fetch('/api/calendar' + (month ? '?month=' + month : ''), { signal: AbortSignal.any([current.signal, AbortSignal.timeout(20_000)]) });
        if (!response.ok) { const error = new Error('HTTP ' + response.status); error.retry = response.status >= 500 || response.status === 429; throw error; }
        return response.json();
      }, { signal: current.signal, attempts: 3 });
      if (current !== controller) return;
      view = value; render();
    } catch {
      if (current !== controller) return;
      body.setAttribute('aria-busy', 'false');
      if (!quiet) {
        if (view) title.textContent = monthName(view.month); else body.replaceChildren();
        const retry = make('button', 'secondary', '다시 불러오기'); retry.type = 'button'; retry.addEventListener('click', () => load(month));
        notice.hidden = false; notice.replaceChildren(make('span', '', '의사일정을 불러오지 못했습니다.' + (view ? ' ' + monthName(view.month) + ' 일정을 계속 표시합니다.' : '')), retry);
      }
    }
    if (view) plan(); else { clearTimeout(timer); timer = setTimeout(() => load(month), 5 * 60_000); }
  }
  function move(month) { followsToday = month === view?.today.slice(0, 7); history.pushState(null, '', followsToday ? '/calendar' : '/calendar?month=' + month); load(month); }
  byId('calendar-prev').addEventListener('click', () => view && move(moveMonth(view.month, -1)));
  byId('calendar-next').addEventListener('click', () => view && move(moveMonth(view.month, 1)));
  byId('calendar-today').addEventListener('click', () => view && move(view.today.slice(0, 7)));
  committee.addEventListener('change', () => view && render());
  detail.addEventListener('click', event => { if (event.target === detail) detail.close(); });
  addEventListener('popstate', () => { followsToday = !requested(); load(requested()); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && view && Date.now() > view.status.next_ms + 3 * 60_000) load(followsToday ? null : view.month, { quiet: true }); });
  const full = byId('calendar-full');
  if (document.fullscreenEnabled) {
    full.hidden = false; full.addEventListener('click', () => (document.fullscreenElement ? document.exitFullscreen() : section.requestFullscreen()).catch(() => {}));
    document.addEventListener('fullscreenchange', () => {
      if (detail.open) detail.close(); full.textContent = document.fullscreenElement ? '전체 화면 닫기' : '전체 화면';
      if (document.fullscreenElement) body.querySelector('.calendar-grid .today')?.scrollIntoView({ block: 'nearest' });
    });
  }
  load(requested());
}
if (typeof document !== 'undefined') start();
