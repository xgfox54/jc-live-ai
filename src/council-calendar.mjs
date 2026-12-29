import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { plain, withoutScripts } from './official-directory.mjs';
import { broadcastRows, seoulDate, SCHEDULE_URL } from './council-schedule.mjs';
import { matchCommittee, normalize } from './committees.mjs';
import { GENERAL_CHANNEL, PLENARY_CHANNEL } from '../public/committees.mjs';
import { readHangul } from './hangul-document.mjs';

// The council calendar page (public/calendar.html). Collected once a day at 11:00 Seoul time from three official sources:
// the live broadcast schedule (meeting times and agendas), the schedule notices with their HWP or HWPX tables (the whole
// session, committee visits and meetings that are not broadcast) and the annual plan (session periods).
export const NOTICE_URL = 'https://www.council.jeju.kr/activity/schedule/session.do';
export const ANNUAL_URL = 'https://www.council.jeju.kr/activity/schedule/year/';
export const COLLECT_HOUR = 11;
const DAY = 86_400_000; const HOUR = 3_600_000; const SEOUL = 9 * HOUR;
const VERSION = 1; const READER = 2; const PAST_MONTHS = 6; const NEXT_MONTHS = 3; const REREAD_DAYS = 14; const NOTICE_PAGES = 12;
const PLENARY = PLENARY_CHANNEL.name;

const dateMs = date => Date.parse(date + 'T00:00:00Z');
const isoDate = ms => new Date(ms).toISOString().slice(0, 10);
export const addDays = (date, days) => isoDate(dateMs(date) + days * DAY);
const addMonths = (month, count) => { const [y, m] = month.split('-').map(Number); return isoDate(Date.UTC(y, m - 1 + count, 1)).slice(0, 7); };
// The latest 11:00 in Seoul that has passed.
export function latestSlot(now) {
  const local = now + SEOUL; const today = Math.floor(local / DAY) * DAY + COLLECT_HOUR * HOUR;
  return (today <= local ? today : today - DAY) - SEOUL;
}
const validDate = (year, month, day) => {
  const ms = Date.UTC(year, month - 1, day); const date = new Date(ms);
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? isoDate(ms) : null;
};
const WEEKDAYS = '일월화수목금토';
const weekday = date => WEEKDAYS[new Date(dateMs(date)).getUTCDay()];

export async function councilFetch(url, signal, { binary = false } = {}) {
  const target = new URL(url);
  if (target.origin !== 'https://www.council.jeju.kr' || !/^\/(?:broadcast\/schedule|activity\/schedule\/session|activity\/schedule\/year\/\d{4})\.do$/.test(target.pathname))
    throw new Error('공식 의사일정 주소만 조회합니다.');
  const response = await fetch(target, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) });
  const html = response.headers.get('content-type')?.includes('text/html');
  if (!response.ok || (!binary && !html)) { await response.body?.cancel(); throw new Error('의회 의사일정 조회에 실패했습니다.'); }
  if (binary && html) { await response.body?.cancel(); return null; } // A notice without an attached file answers with a page.
  let size = 0; const parts = [];
  for await (const part of response.body) {
    size += part.length; if (size > (binary ? 20_971_520 : 2_097_152)) throw new Error('의회 의사일정 크기 제한을 넘었습니다.');
    parts.push(part);
  }
  const data = Buffer.concat(parts); if (binary) return data;
  const text = data.toString('utf8');
  if (/contrary to the Web firewall|security policies have been blocked/i.test(text)) throw new Error('의회 홈페이지에서 조회를 차단했습니다.');
  return text;
}

// ---- Text of one schedule entry ----
// The documents mark entries with symbols of Hangul fonts in the private use areas; those have no shape in other fonts.
const ENTRY_MARK = /^(?:\u{F03DA}|\uF09E|[□▣▢■◈◇◆❐❏❑])\s*/u;
const tidy = text => text.replace(/^[\s]*[\uE000-\uF8FF\u{F0000}-\u{FFFFD}]\s*/u, '· ').replace(/[\uE000-\uF8FF\u{F0000}-\u{FFFFD}]/gu, ' ').replace(/\s+/g, ' ').trim();
const LIST_MARK = /^(?:\d{1,3}\s*[.)]|[【\[《<〈(❍○●◦▶►·∙․*※\-–‧「｢~])/;
// A line without a number or mark continues the line above it (long titles are broken by hand in the tables).
export function agendaLines(text) {
  const lines = [];
  for (const raw of text.split('\n')) {
    const line = tidy(raw); if (!line || line === '·') continue;
    if (lines.length && !LIST_MARK.test(line) && !ENTRY_MARK.test(raw.trim())) lines[lines.length - 1] = (lines.at(-1) + ' ' + line).slice(0, 400);
    else lines.push(line.slice(0, 400));
    if (lines.length >= 200) break;
  }
  return lines;
}
const TIME = /(\d{1,2}):(\d{2})/;
const clock = text => { const m = TIME.exec(text ?? ''); return m && Number(m[1]) < 24 && Number(m[2]) < 60 ? m[1].padStart(2, '0') + ':' + m[2] : null; };

// "행정자치위원회 제1차 회의", "제1차 행정자치위원회" and "1차 행정자치위원회" are the same meeting.
export function describe(value, column = null) {
  const title = tidy(value); const round = Number(/(?:^|[^\d])(\d{1,2})\s*차/.exec(title)?.[1]) || null;
  const rest = title.replace(/제?\s*\d{1,2}\s*차\s*(?:회의)?/, ' ').replace(/\s+/g, ' ').trim();
  const named = /^(본회의|[가-힣0-9·ㆍ‧․∙\s]{1,30}?위원회)(?:\s*(회의|활동))?(?=$|[\s(])\s*(.*)$/.exec(rest);
  const name = named && officialName(named[1]);
  if (name && round && !named[3]) return { title: '제' + round + '차 ' + name, committee: name, round, kind: 'meeting' };
  if (name && named[2] === '활동' && !named[3]) return { title: name + ' 활동', committee: name, round: null, kind: 'activity' };
  if (name && !named[3]) return { title: name, committee: name, round, kind: 'meeting' };
  if (name && round) return { title: '제' + round + '차 ' + name + ' ' + named[3], committee: name, round, kind: 'meeting' };
  const kind = /현장\s*방문|현장\s*점검|현지/.test(title) ? 'visit' : /행정사무감사|감사종료/.test(title) ? 'audit' : /토론회|세미나|포럼|간담회|공청회|설명회/.test(title) ? 'event'
    : /활동$/.test(title) ? 'activity' : 'other';
  // "2026년도 제주특별자치도 행정사무감사" and "현장 방문" are written in several ways.
  const short = /^(?:\d{4}년도\s*)?(?:제주특별자치도(?:교육청)?\s*)?행정사무감사$/.test(title) ? '행정사무감사' : title.replace(/^현장\s+방문$/, '현장방문');
  return { title: short, committee: name ?? column, round, kind };
}
export function officialName(value) {
  const channel = matchCommittee({ committee: value });
  return channel === GENERAL_CHANNEL ? value.replace(/\s+/g, ' ').trim() : channel.name;
}
const streamOf = committee => { const channel = committee && matchCommittee({ committee }); return channel && channel !== GENERAL_CHANNEL ? channel.stream_id : null; };

// ---- Live broadcast schedule ----
export function broadcastItems(html) {
  const { items, unread } = broadcastRows(html);
  if (unread) throw new Error('의회 생방송 일정 표의 구조를 확인해 주세요.');
  return items.map(item => {
    const entry = describe(item.title); const lines = item.agenda.split('\n');
    // The agenda starts by repeating the meeting ("▣ 제1차 행정자치위원회 (16:00)").
    const first = lines.findIndex(line => line.trim());
    if (first >= 0 && ENTRY_MARK.test(lines[first].trim()) && (TIME.test(lines[first]) || normalize(lines[first]).includes(normalize(entry.title)))) lines.splice(0, first + 1);
    const place = entry.committee ? null : /장\s*소\s*[:：]\s*([^\n]{2,120})/.exec(item.agenda)?.[1].replace(/^.*\d{1,2}:\d{2}[^/]*\/\s*/, '').trim() ?? null;
    return { date: item.date, time: item.time, ...entry, kind: entry.committee ? entry.kind : 'event', place, agenda: agendaLines(lines.join('\n')) };
  });
}

// ---- Annual plan ----
const PERIOD = /(\d{1,2})\s*\.\s*(\d{1,2})\s*\.\s*\(([일월화수목금토])\)(?:\s*[~∼～〜]\s*(\d{1,2})\s*\.\s*(\d{1,2})\s*\.\s*\(([일월화수목금토])\))?/;
export function parseAnnual(html, year) {
  const sessions = [];
  for (const row of withoutScripts(html).match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) ?? []) {
    const cells = [...row.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(cell => plain(cell[1]));
    const at = cells.findIndex(cell => /^제\s*\d{3,4}\s*회/.test(cell)); if (at < 0) continue;
    const name = cells[at].replace(/\s+/g, ' ').match(/^제\s*(\d{3,4})\s*회\s*(.*)$/);
    const period = PERIOD.exec(cells[at + 1] ?? ''); if (!name || !period) continue;
    const start = validDate(year, Number(period[1]), Number(period[2]));
    const end = period[4] ? validDate(year, Number(period[4]), Number(period[5])) : start;
    if (!start || !end || end < start || weekday(start) !== period[3] || (period[6] && weekday(end) !== period[6])) continue;
    sessions.push({ number: Number(name[1]), name: '제' + name[1] + '회 ' + name[2].trim(), start, end,
      notes: (cells.at(-1) ?? '').split('\n').map(line => tidy(line).replace(/^[∙․·\-]\s*/, '')).filter(Boolean).slice(0, 12), source_url: ANNUAL_URL + year + '.do' });
  }
  return sessions;
}

// ---- Schedule notices and their documents ----
export function parseNoticeList(html) {
  const clean = withoutScripts(html); const notices = [];
  if (!/회기별 의사일정/.test(plain(clean))) throw new Error('의회 회기별 의사일정 형식을 확인해 주세요.');
  for (const row of clean.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) ?? []) {
    const link = /href="[^"]*act=view(?:&amp;|&)seq=(\d{1,9})"[^>]*>([\s\S]*?)<\/a>/i.exec(row); const posted = /\d{4}-\d{2}-\d{2}/.exec(plain(row.slice(row.indexOf('</a>'))))?.[0];
    if (link && posted) notices.push({ seq: Number(link[1]), title: plain(link[2]).replace(/\s+/g, ' ').slice(0, 300), posted });
  }
  return notices;
}
// What a notice describes. Later notices replace earlier ones within the same scope only.
export function noticeScope(title) {
  const session = Number(/제\s*(\d{3,4})\s*회/.exec(title)?.[1]) || null;
  const plenary = /제\s*(\d{1,2})\s*차\s*본회의\s*의사일정/.exec(title);
  if (/진행계획|연간/.test(title) || !session) return null;
  if (plenary) return { type: 'plenary-agenda', session, round: Number(plenary[1]) };
  if (/생중계\s*일정/.test(title)) return { type: 'outline', session };
  if (/전체\s*의사일정/.test(title)) return { type: 'full', session };
  const committee = /([가-힣0-9·ㆍ]+위원회)\s*의사일정/.exec(title.replace(/제주특별자치도의회/g, ' '))?.[1];
  if (committee) return { type: 'committee', session, committee: officialName(committee) };
  return /의사일정/.test(title) ? { type: 'plenary', session } : null;
}
const SKIP = /자료\s*수집$|^[토일]요일$|공휴일|^휴\s*회|^휴일/;
const RECOGNIZED = new Set(['meeting', 'visit', 'audit', 'event', 'activity']);
function entries(text, column) {
  const result = []; let current = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim(); if (!line) continue;
    if (!current || ENTRY_MARK.test(line)) { current = { head: line.replace(ENTRY_MARK, '').replace(/^❍\s*/u, ''), body: [] }; result.push(current); }
    else current.body.push(raw);
  }
  const found = [];
  for (const { head, body } of result) {
    let title = head; let time = null; let time_note = null; let place = null; let note = '';
    const timed = /^(.*?)\s*\((\s*\d{1,2}:\d{2}[^()※]*)\)?\s*(.*)$/.exec(head) ?? /^(.*?)\s*\(([^()]*\d{1,2}:\d{2}[^()]*)\)\s*(.*)$/.exec(head);
    const after = /^(.*?)\s*\(([^()]*(?:직후|종료 후|산회 후|이후))\)\s*(.*)$/.exec(head);
    if (timed) {
      title = timed[1]; time = clock(timed[2]); note = timed[3];
      place = tidy(timed[2].replace(TIME, '').replace(/^[\s,~∼]+|[\s,~∼]+$/g, '')) || null;
    } else if (after) { title = after[1]; time_note = tidy(after[2]); note = after[3]; }
    if (place && !/[가-힣]{2}/.test(place)) place = null;
    if (!place && /^\/\s*/.test(note)) { place = tidy(note.replace(/^\/\s*/, '')) || null; note = ''; }
    title = tidy(title).replace(/^[·∙․*]\s*/, ''); if (!title || SKIP.test(title)) continue;
    // An audit or visit written over all columns names its committee in the room ("의회운영위원회 회의실").
    const entry = describe(title, column ?? (/^([가-힣·]+위원회)\s*회의실/.exec(place ?? '')?.[1] || null)); const lines = [note, ...body];
    // Some committees mark the groups of their agenda like an entry ("▣ 조례안 3건"); those belong to the entry above.
    // A first line that is no meeting and has no time is a holiday or a remark.
    if (!time && !time_note && !RECOGNIZED.has(entry.kind) && !/^개회식/.test(title)) found.at(-1)?.lines.push(head, ...lines);
    else found.push({ time, time_note, place, ...entry, lines });
  }
  return found.map(({ lines, ...entry }) => ({ ...entry, agenda: agendaLines(lines.join('\n')) }));
}
const DATES = /(\d{1,2})\s*\.\s*(\d{1,2})\s*\.?\s*\(\s*([일월화수목금토])\s*\)/g;
// The year is not written next to the dates; the weekday confirms it.
function dateNear(month, day, name, posted) {
  const year = Number(posted.slice(0, 4));
  return [year, year + 1, year - 1].map(y => validDate(y, month, day)).filter(date => date && weekday(date) === name)
    .sort((a, b) => Math.abs(dateMs(a) - dateMs(posted)) - Math.abs(dateMs(b) - dateMs(posted)))
    .find(date => Math.abs(dateMs(date) - dateMs(posted)) < 200 * DAY) ?? null;
}
export function parseDocument(blocks, { title, posted }) {
  const scope = noticeScope(title); if (!scope) return null;
  if (scope.type === 'plenary-agenda') {
    const agenda = [];
    for (const { cells } of blocks.filter(block => block.cells)) {
      const rows = new Map();
      for (const cell of [...cells].sort((a, b) => a.row - b.row || a.col - b.col)) rows.set(cell.row, [...rows.get(cell.row) ?? [], cell.text]);
      for (const texts of rows.values()) agenda.push(texts.map(text => text.trim()).filter(Boolean).join(texts.length > 1 ? ' ' : '\n'));
    }
    return { ...scope, items: [], period: null, agenda: agendaLines(agenda.join('\n')).filter(line => !/^의\s*사\s*일\s*정(?:\s|$)/.test(line)) };
  }
  const line = blocks.map(block => block.text ?? '').find(text => /기\s*간\s*[:：]|회\s*기\s*[:：]|임시회\s*[:：]|정례회\s*[:：]/.test(text)) ?? '';
  const range = PERIOD.exec(line); let period = null;
  if (range) {
    const start = dateNear(Number(range[1]), Number(range[2]), range[3], posted); const end = range[4] ? dateNear(Number(range[4]), Number(range[5]), range[6], posted) : start;
    if (start && end && end >= start && dateMs(end) - dateMs(start) < 100 * DAY) period = { start, end };
  }
  const items = []; const dates = new Set();
  for (const { cells } of blocks.filter(block => block.cells)) {
    const days = cells.filter(cell => cell.col === 0).map(cell => {
      const found = [...cell.text.matchAll(DATES)].map(m => dateNear(Number(m[1]), Number(m[2]), m[3], posted)).filter(Boolean);
      const list = found.length === 2 && /[~∼～〜]/.test(cell.text) && found[1] > found[0] && dateMs(found[1]) - dateMs(found[0]) <= 31 * DAY
        ? Array.from({ length: (dateMs(found[1]) - dateMs(found[0])) / DAY + 1 }, (_, i) => addDays(found[0], i)) : found;
      return { from: cell.row, to: cell.row + cell.rowSpan, list, time: clock(cell.text) };
    }).filter(day => day.list.length);
    if (!days.length) continue;
    const headers = cells.filter(cell => cell.col > 0 && cell.row < days[0].from); const bare = cell => cell.text.replace(/\s+/g, '');
    const columns = new Map(headers.filter(cell => /위원회$/.test(bare(cell))).map(cell => [cell.col, officialName(bare(cell))]));
    const changed = headers.find(cell => /^변경/.test(bare(cell))); const main = headers.find(cell => /의사일정$|^내용$/.test(bare(cell)));
    for (const day of days) for (const date of day.list) dates.add(date);
    const add = (day, text, committee) => {
      for (const item of entries(text, committee))
        for (const date of day.list) items.push({ date, ...item, time: item.time ?? (day.list.length === 1 && !item.time_note ? day.time : null) });
    };
    const within = day => cells.filter(cell => cell.col > 0 && cell.row >= day.from && cell.row < day.to).sort((a, b) => a.row - b.row || a.col - b.col);
    if (columns.size) { for (const day of days) for (const cell of within(day)) add(day, cell.text, cell.colSpan === 1 ? columns.get(cell.col) ?? null : null); continue; }
    // One content column; it can be divided into cells for the number and the title of each agenda item. "좌동" in the
    // column of a change repeats the column before it.
    const column = changed ?? main ?? { col: 1, colSpan: 1 };
    for (const day of days) {
      const inside = within(day); const rows = new Map();
      for (const cell of inside) {
        if (cell.col < column.col || cell.col >= column.col + column.colSpan) continue;
        const text = changed && bare(cell) === '좌동' ? inside.filter(other => other.row === cell.row && other.col < cell.col).at(-1)?.text ?? '' : cell.text;
        rows.set(cell.row, [...rows.get(cell.row) ?? [], text.trim()]);
      }
      add(day, [...rows.values()].map(texts => texts.filter(Boolean).join(' ')).join('\n'), null);
    }
  }
  if (!dates.size) throw new Error('의사일정 표에서 날짜를 읽지 못했습니다.');
  const sorted = [...dates].sort();
  return { ...scope, period: scope.type === 'committee' ? null : period, from: period?.start ?? sorted[0], to: [period?.end ?? '', sorted.at(-1)].sort().at(-1), items: withOpening(items) };
}
// "개회식 (14:00)" is followed by "제1차 본회의" without a time: the plenary opens with the ceremony.
function withOpening(items) {
  return items.filter(item => {
    if (!/^개회식/.test(item.title)) return true;
    const plenary = items.find(other => other.date === item.date && other.committee === PLENARY);
    if (!plenary) { item.committee = PLENARY; return true; }
    plenary.time ??= item.time; plenary.agenda.unshift('개회식' + (item.time ? ' ' + item.time : '')); return false;
  });
}

// ---- One calendar from all sources ----
// The latest notice is used for the agenda unless the broadcast schedule lists more numbered items.
const numbered = agenda => agenda.filter(line => /^\d{1,3}\s*[.)]/.test(line)).length;
const agendaOf = (notice, listed) => notice?.length && (numbered(notice) > numbered(listed) || (numbered(notice) === numbered(listed) && (numbered(notice) || notice.length >= listed.length))) ? notice : listed;
export function buildCalendar({ broadcast = {}, documents = {}, annual = {} }) {
  const sessions = new Map(); for (const session of Object.values(annual).flat()) sessions.set(session.number, session);
  let planned = []; const agendas = new Map(); const full = new Set(); const unread = [];
  for (const [seq, document] of Object.entries(documents).sort((a, b) => Number(a[0]) - Number(b[0]))) {
    const source_url = NOTICE_URL + '?act=view&seq=' + seq;
    if (!document) continue;
    if (document.unread) { unread.push({ seq: Number(seq), title: document.title, posted: document.posted, source_url, ...noticeScope(document.title) }); continue; }
    if (document.type === 'plenary-agenda') { agendas.set(document.session + ':' + document.round, { agenda: document.agenda, source_url }); continue; }
    if (document.type === 'outline' && full.has(document.session)) continue;
    if (document.type === 'full') full.add(document.session);
    if (document.period && sessions.has(document.session)) sessions.set(document.session, { ...sessions.get(document.session), ...document.period });
    const own = item => document.type === 'committee' ? item.committee === document.committee || !item.committee
      : document.type === 'plenary' ? item.committee === PLENARY : true;
    const replaced = item => document.type === 'committee' ? item.committee === document.committee : own(item);
    planned = planned.filter(item => item.date < document.from || item.date > document.to || !replaced(item));
    planned.push(...document.items.filter(own).map(item => ({ ...item, committee: item.committee ?? (document.type === 'committee' ? document.committee : null),
      session: document.session, source: 'notice', source_url })));
  }
  const periods = [...sessions.values()].sort((a, b) => a.start.localeCompare(b.start));
  const sessionOn = date => periods.find(session => date >= session.start && date <= session.end)?.number ?? null;
  // Of the notices, only the last plan of a meeting counts; the broadcast schedule decides the date and time once it lists it.
  const live = Object.entries(broadcast).flatMap(([month, items]) => items.map(item => {
    const session = sessionOn(item.date);
    const same = planned.filter(plan => plan.committee && plan.committee === item.committee && plan.kind !== 'visit');
    const plan = item.committee && (same.find(plan => plan.date === item.date && plan.round && plan.round === item.round)
      ?? same.find(plan => item.round && plan.round === item.round && session && plan.session === session && sessionOn(plan.date) === session)
      ?? same.find(plan => plan.date === item.date && plan.kind !== 'activity' && plan.time === item.time)
      ?? (item.round ? null : same.find(plan => plan.date === item.date && plan.kind === 'audit')));
    if (plan) planned.splice(planned.indexOf(plan), 1);
    const [year, number] = month.split('-').map(Number);
    return { ...item, ...(plan && !item.round && ['audit', 'other'].includes(plan.kind) ? { title: plan.title, kind: plan.kind } : {}),
      session: session ?? plan?.session ?? null, time_note: null, place: item.place ?? plan?.place ?? null,
      agenda: agendaOf(plan?.agenda, item.agenda),
      source: 'broadcast', source_url: SCHEDULE_URL + '?year=' + year + '&month=' + number, notice_url: plan?.source_url ?? null };
  }));
  const items = [...live, ...planned];
  const busy = new Set(items.filter(item => item.kind !== 'activity' && item.committee).map(item => item.date + item.committee));
  const standing = new Set(items.filter(item => item.kind !== 'activity' && item.committee && !/특별위원회|본회의/.test(item.committee)).map(item => item.date));
  const dated = new Set(items.filter(item => item.kind !== 'activity').map(item => item.date));
  const result = items.filter(item => item.kind !== 'activity' || !(busy.has(item.date + item.committee) || (!item.committee && dated.has(item.date))
    || (item.committee === '상임위원회' && standing.has(item.date)))).map(item => {
    const known = item.committee === PLENARY && item.round ? agendas.get(item.session + ':' + item.round) : null;
    const group = item.committee === PLENARY ? 'plenary' : ['visit', 'other', 'activity'].includes(item.kind) ? 'activity' : !item.committee || item.kind === 'event' ? 'event'
      : /특별위원회|인사청문위원회/.test(item.committee) ? 'special' : 'standing';
    return { date: item.date, time: item.time ?? null, time_note: item.time_note ?? null, title: item.title, kind: item.kind, group, committee: item.committee ?? null,
      stream_id: streamOf(item.committee), session: item.session ?? null, place: item.place ?? null,
      agenda: agendaOf(known?.agenda, item.agenda), source: item.source, source_url: item.source_url,
      notice_url: known?.source_url ?? item.notice_url ?? null };
  });
  const order = item => (item.group === 'plenary' ? '0' : item.group === 'standing' ? '1' : '2') + String(item.stream_id ?? 'zz').padStart(5, '0') + item.title;
  result.sort((a, b) => a.date.localeCompare(b.date) || (a.time ?? '99').localeCompare(b.time ?? '99') || order(a).localeCompare(order(b), 'ko'));
  const count = new Map();
  for (const item of result) {
    const key = [item.date, item.time ?? '', normalize(item.committee ?? ''), normalize(item.title)].join('|'); const number = (count.get(key) ?? 0) + 1; count.set(key, number);
    item.id = key + (number > 1 ? '|' + number : '');
  }
  // A later plan of the whole session, or of the same committee, already covers a notice that could not be opened.
  const covered = notice => Object.entries(documents).some(([seq, document]) => Number(seq) > notice.seq && document && !document.unread && document.session === notice.session
    && (document.type === 'full' || (notice.committee && document.committee === notice.committee)));
  return { sessions: periods, items: result, unread: unread.filter(notice => !covered(notice)).map(({ title, posted, source_url }) => ({ title, posted, source_url })) };
}

export class CouncilCalendar {
  constructor({ file = 'data/council-calendar.json', fetchPage = councilFetch, now = Date.now, tick = 30_000, pause = 300 } = {}) {
    Object.assign(this, { file: resolve(file), fetchPage, now, tick, pause }); this.reset(); this.failures = 0; this.retryAt = 0;
  }
  reset() { this.data = { version: VERSION, reader: READER, slot: 0, checked_ms: null, updated_ms: null, broadcast: {}, documents: {}, annual: {}, failed: [] }; this.calendar = buildCalendar(this.data); }
  async load() {
    try {
      const data = JSON.parse(await readFile(this.file, 'utf8'));
      if (data.version !== VERSION) return;
      // After a change in how the pages are read (READER), the saved calendar stays on screen while it is collected again.
      if (data.reader !== READER) Object.assign(data, { reader: READER, slot: 0 });
      this.calendar = buildCalendar(data); this.data = data;
    } catch (error) { if (error.code !== 'ENOENT') this.log('calendar.load_failed', error); }
  }
  log(event, error) { process.stderr.write(JSON.stringify({ level: 'warn', event, time: new Date(this.now()).toISOString(), error: String(error?.message ?? error).slice(0, 300) }) + '\n'); }
  async start() {
    if (this.timer || this.closed) return; this.timer = setInterval(() => this.check(), this.tick); this.timer.unref();
    await this.load(); this.check();
  }
  // Runs at 11:00, or as soon as the engine is up when that day's collection was missed.
  check() {
    if (this.closed || this.pending || this.data.slot >= latestSlot(this.now()) || this.now() < this.retryAt) return this.pending ?? null;
    return this.refresh();
  }
  refresh() { return this.closed ? Promise.resolve() : this.pending ??= this.collect().finally(() => { this.pending = null; }); }
  async collect() {
    this.controller = new AbortController(); const { signal } = this.controller; const now = this.now(); const slot = latestSlot(now);
    const today = seoulDate(now); const month = today.slice(0, 7); const failed = [];
    const next = { ...this.data, broadcast: { ...this.data.broadcast }, documents: { ...this.data.documents }, annual: { ...this.data.annual } };
    const read = async (url, options) => { signal.throwIfAborted(); await new Promise(done => setTimeout(done, this.pause)); return this.fetchPage(url, signal, options); };
    const step = async (name, task) => { try { await task(); } catch (error) { if (signal.aborted) throw error; if (!failed.includes(name)) failed.push(name); this.log('calendar.source_failed', name + ': ' + error.message); } };
    try {
      for (let offset = -PAST_MONTHS; offset <= NEXT_MONTHS; offset++) {
        const target = addMonths(month, offset); if (offset < -1 && next.broadcast[target]) continue;
        const [year, number] = target.split('-').map(Number);
        await step('생방송 일정', async () => { next.broadcast[target] = broadcastItems(await read(SCHEDULE_URL + '?year=' + year + '&month=' + number)); });
      }
      for (const year of new Set([addMonths(month, -PAST_MONTHS), month, addMonths(month, NEXT_MONTHS)].map(value => Number(value.slice(0, 4)))))
        await step('연간일정', async () => {
          const sessions = parseAnnual(await read(ANNUAL_URL + year + '.do'), year);
          if (sessions.length) next.annual[year] = sessions; else if (next.annual[year] || year <= Number(today.slice(0, 4))) throw new Error('연간일정 표를 확인해 주세요.');
        });
      await step('회기별 의사일정', async () => {
        const oldest = addMonths(month, -PAST_MONTHS) + '-01'; const recent = addDays(today, -REREAD_DAYS);
        for (let page = 1; page <= NOTICE_PAGES; page++) {
          const notices = parseNoticeList(await read(NOTICE_URL + '?page=' + page));
          const wanted = notices.filter(notice => notice.posted >= oldest && (notice.posted >= recent || next.documents[notice.seq] === undefined));
          for (const notice of wanted) {
            if (!noticeScope(notice.title)) { next.documents[notice.seq] = null; continue; }
            await step('회기별 의사일정 첨부 문서', async () => {
              const file = await read(NOTICE_URL + '?act=down&seq=' + notice.seq + '&serial=1', { binary: true });
              // A notice without a file, or with one that cannot be opened (some carry document protection), is listed on the
              // page with its official link. A document read before stays as it was.
              const missing = { unread: true, title: notice.title, posted: notice.posted };
              if (!file) { next.documents[notice.seq] ??= missing; return; }
              try { next.documents[notice.seq] = { ...parseDocument(readHangul(file), notice), title: notice.title, posted: notice.posted }; }
              catch (error) { next.documents[notice.seq] ??= missing; this.log('calendar.document_unread', notice.seq + ': ' + error.message); }
            });
          }
          if (!wanted.length || !notices.length) break;
        }
      });
      const calendar = buildCalendar(next);
      if (JSON.stringify(calendar) !== JSON.stringify(this.calendar)) next.updated_ms = now;
      Object.assign(next, { failed, checked_ms: failed.length ? this.data.checked_ms : now, slot: failed.length ? this.data.slot : slot });
      this.calendar = calendar; this.data = next;
      // A failed source keeps its last result and is read again after 10, 20, 40 and then every 60 minutes.
      this.failures = failed.length ? this.failures + 1 : 0; this.retryAt = failed.length ? this.now() + Math.min(60, 10 * 2 ** (this.failures - 1)) * 60_000 : 0;
      await mkdir(dirname(this.file), { recursive: true }); await writeFile(this.file + '.tmp', JSON.stringify(next)); await rename(this.file + '.tmp', this.file);
      process.stdout.write(JSON.stringify({ event: 'calendar.collected', items: calendar.items.length, sessions: calendar.sessions.length, failed }) + '\n');
    } catch (error) {
      if (this.closed) return;
      this.failures++; this.retryAt = this.now() + 10 * 60_000; this.log('calendar.failed', error);
    }
  }
  // The six weeks shown for one month, the sessions in them and the next session or meeting after today.
  view(month) {
    const today = seoulDate(this.now()); const target = /^20\d{2}-(?:0[1-9]|1[0-2])$/.test(month ?? '') ? month : today.slice(0, 7);
    const first = target + '-01'; const from = addDays(first, -new Date(dateMs(first)).getUTCDay()); const to = addDays(from, 41);
    const { items, sessions, unread } = this.calendar; const months = Object.keys(this.data.broadcast).sort();
    const last = [months.at(-1), sessions.at(-1)?.end.slice(0, 7), items.at(-1)?.date.slice(0, 7)].filter(Boolean).sort().at(-1);
    const slot = latestSlot(this.now());
    return { month: target, today, from, to, first_month: months[0] ?? target, last_month: last ?? target,
      sessions: sessions.filter(session => session.start <= to && session.end >= from),
      items: items.filter(item => item.date >= from && item.date <= to),
      unread: unread.filter(notice => notice.posted >= addDays(from, -14) && notice.posted <= to),
      next_session: sessions.find(session => session.end >= today) ?? null,
      next_item: (({ date, time, title }) => ({ date, time, title }))(items.find(item => item.date >= today && item.kind !== 'activity') ?? {}),
      status: { checked_ms: this.data.checked_ms, updated_ms: this.data.updated_ms, next_ms: slot + DAY, late: this.data.slot < slot, failed: this.data.failed } };
  }
  async close() { this.closed = true; clearInterval(this.timer); this.controller?.abort(); await this.pending; }
}
