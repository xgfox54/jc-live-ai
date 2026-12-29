import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readHangul } from '../src/hangul-document.mjs';
import { parseBroadcastSchedule } from '../src/council-schedule.mjs';
import { CouncilCalendar, broadcastItems, buildCalendar, describe, latestSlot, noticeScope, parseAnnual, parseDocument, parseNoticeList, councilFetch } from '../src/council-calendar.mjs';
import { monthWeeks, committeeOptions, periodName, moveMonth } from '../public/calendar.mjs';
import { createViewer } from '../src/viewer.mjs';
import { proxyLive } from '../cloudflare/live-proxy.mjs';

// ---- Small HWP 5 and HWPX files made for these tests ----
const record = (tag, level, data) => {
  const head = Buffer.alloc(data.length < 0xFFF ? 4 : 8); head.writeUInt32LE((tag | (level << 10) | (Math.min(data.length, 0xFFF) << 20)) >>> 0);
  if (data.length >= 0xFFF) head.writeUInt32LE(data.length, 4); return Buffer.concat([head, data]);
};
const paragraph = (level, text) => { const count = Buffer.alloc(24); count.writeUInt32LE(text.length + 1); return Buffer.concat([record(66, level, count), record(67, level + 1, Buffer.from(text + '\r', 'utf16le'))]); };
const cell = (row, col, rowSpan, colSpan, text) => {
  const list = Buffer.alloc(34); [[8, col], [10, row], [12, colSpan], [14, rowSpan]].forEach(([at, value]) => list.writeUInt16LE(value, at));
  return Buffer.concat([record(72, 2, list), ...text.split('\n').map(line => paragraph(2, line))]);
};
function hwp(paragraphs, cells) {
  const table = Buffer.concat([record(66, 0, Buffer.alloc(24)), record(71, 1, Buffer.from(' lbt')), record(77, 2, Buffer.alloc(18)), ...cells.map(value => cell(...value))]);
  const body = deflateRawSync(Buffer.concat([...paragraphs.map(text => paragraph(0, text)), table]));
  const header = Buffer.alloc(256); header.write('HWP Document File'); header.writeUInt32LE(1, 36);
  const pad = (data, size) => Buffer.concat([data, Buffer.alloc((size - data.length % size) % size)]);
  const large = pad(body.length < 4096 ? Buffer.concat([body, Buffer.alloc(4096 - body.length)]) : body, 512); const count = large.length / 512;
  // Sectors: 0 FAT, 1 and 2 directory, 3 mini FAT, 4 mini stream (FileHeader), 5 and later the section.
  const fat = Buffer.alloc(512, 0xFF); [[0, 0xFFFFFFFD], [1, 2], [2, 0xFFFFFFFE], [3, 0xFFFFFFFE], [4, 0xFFFFFFFE]].forEach(([at, value]) => fat.writeUInt32LE(value, at * 4));
  for (let i = 0; i < count; i++) fat.writeUInt32LE(i + 1 < count ? 6 + i : 0xFFFFFFFE, (5 + i) * 4);
  const mini = Buffer.alloc(512, 0xFF); [1, 2, 3, 0xFFFFFFFE].forEach((value, at) => mini.writeUInt32LE(value, at * 4));
  const entry = (name, type, right, child, start, size) => {
    const data = Buffer.alloc(128); data.write(name, 0, 'utf16le'); data.writeUInt16LE(name.length * 2 + 2, 64); data[66] = type;
    [[68, 0xFFFFFFFF], [72, right], [76, child], [116, start], [120, size]].forEach(([at, value]) => data.writeUInt32LE(value, at)); return data;
  };
  const none = 0xFFFFFFFF; const directory = pad(Buffer.concat([entry('Root Entry', 5, none, 1, 4, 256), entry('FileHeader', 2, 2, none, 0, 256),
    entry('BodyText', 1, none, 3, 0, 0), entry('Section0', 2, none, none, 5, Math.max(4096, body.length))]), 1024);
  const top = Buffer.alloc(512); top.writeUInt32BE(0xD0CF11E0, 0); top.writeUInt32BE(0xA1B11AE1, 4); top.writeUInt16LE(9, 30); top.writeUInt16LE(6, 32);
  [[44, 1], [48, 1], [56, 4096], [60, 3], [64, 1], [68, 0xFFFFFFFE]].forEach(([at, value]) => top.writeUInt32LE(value, at)); top.fill(0xFF, 76); top.writeUInt32LE(0, 76);
  return Buffer.concat([top, fat, directory, mini, pad(header, 512), large]);
}
function hwpx(xml) {
  const name = Buffer.from('Contents/section0.xml'); const data = deflateRawSync(Buffer.from(xml));
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034B50); local.writeUInt16LE(8, 8); local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014B50); central.writeUInt16LE(8, 10); central.writeUInt32LE(data.length, 20); central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054B50); end.writeUInt16LE(1, 10); end.writeUInt32LE(30 + name.length + data.length, 16);
  return Buffer.concat([local, name, data, central, name, end]);
}
const MARK = '\u{F03DA} ';
const FULL = hwp(['제457회 제주특별자치도의회 임시회 전체 의사일정', '기    간 : 2026 12. 14.(월) ∼ 12. 18.(금)〈5일간〉'], [
  [0, 0, 1, 1, '위원회\n일자'], [0, 1, 1, 1, '행 정 자 치 위 원 회'], [0, 2, 1, 1, '환 경 도 시 위 원 회'],
  [1, 0, 2, 1, '12. 14.(월)'], [1, 1, 1, 2, MARK + '의회운영위원회 제1차 회의 (11:00, 의회운영위원회 회의실) ※사전간담회(10:50)\n 1. 협의의 건\n' + MARK + '제1차 본회의 (14:00)'],
  [2, 1, 1, 1, MARK + '의정활동 자료수집'], [2, 2, 1, 1, MARK + '현장방문(15:00)\n - 신규정수장 현장'],
  [3, 0, 1, 1, '12. 15.(화)'], [3, 1, 1, 1, MARK + '행정자치위원회 제1차 회의(10:00)\n【조례안 2건】\n 1. 첫째 조례\n일부개정조례안\n 2. 둘째 조례안'], [3, 2, 1, 1, MARK + '환경도시위원회 제1차 회의(10:00)\n 1. 안건'],
  [4, 0, 1, 1, '12. 16.(수)'], [4, 1, 1, 2, MARK + '예산결산특별위원회 활동']]);
const notice = { title: '제457회 제주특별자치도의회 임시회 전체 의사일정', posted: '2026-12-11' };
const day = (date, rows) => '<table class="s-list"><thead><tr><th colspan="2">' + date + '</th></tr></thead><tbody>' + rows.map(([time, title, agenda = '']) =>
  '<tr><th scope="row"><i class="off">방송예정</i></th><td>[' + time + ']\n' + title + '<a href="#" class="btn">안건확인</a><div class="s-box"><dl><dt>' + agenda + '</dt></dl></div></td></tr>').join('') + '</tbody></table>';
const page = (...tables) => '<html><body><h2>생방송 일정</h2>' + tables.join('') + '</body></html>';
const annual = '<table><tr><th>12월</th><td>제457회<br />임시회</td><td>12.14.(월)~12.18.(금)<br />(5일)</td><td>본회의 2일</td><td>∙제3회 추경예산안<br />∙현장방문 등</td></tr></table>';

test('HWP and HWPX tables are read with their merged cells; other files are rejected', () => {
  const blocks = readHangul(FULL);
  assert.equal(blocks[1].text.trim(), '기    간 : 2026 12. 14.(월) ∼ 12. 18.(금)〈5일간〉');
  assert.deepEqual(blocks[2].cells.filter(value => value.row === 1).map(({ row, col, rowSpan, colSpan }) => [row, col, rowSpan, colSpan]), [[1, 0, 2, 1], [1, 1, 1, 2]]);
  const xml = '<hs:sec><hp:p><hp:run><hp:t>기간 &lt;5일간&gt;</hp:t></hp:run></hp:p><hp:p><hp:run><hp:tbl><hp:tr><hp:tc><hp:subList><hp:p><hp:run><hp:t>12. 24.(목)<hp:lineBreak/>오후</hp:t></hp:run></hp:p></hp:subList>'
    + '<hp:cellAddr colAddr="1" rowAddr="2"/><hp:cellSpan colSpan="3" rowSpan="1"/></hp:tc></hp:tr></hp:tbl></hp:run></hp:p></hs:sec>';
  assert.deepEqual(readHangul(hwpx(xml)), [{ text: '기간 <5일간>' }, { cells: [{ col: 1, row: 2, colSpan: 3, rowSpan: 1, text: '12. 24.(목)\n오후' }] }]);
  for (const bad of [Buffer.from(' DRMONE  This Document is encrypted'), Buffer.alloc(0), FULL.subarray(0, 900)]) assert.throws(() => readHangul(bad), /문서를 읽지 못했습니다/);
});
test('the plan of a session becomes dated entries with committee, time, room and agenda', () => {
  const plan = parseDocument(readHangul(FULL), notice);
  assert.deepEqual([plan.type, plan.session, plan.period], ['full', 457, { start: '2026-12-14', end: '2026-12-18' }]);
  assert.deepEqual(plan.items.map(item => [item.date, item.time, item.title, item.committee, item.place]), [
    ['2026-12-14', '11:00', '제1차 의회운영위원회', '의회운영위원회', '의회운영위원회 회의실'], ['2026-12-14', '14:00', '제1차 본회의', '본회의', null],
    ['2026-12-14', '15:00', '현장방문', '환경도시위원회', null], ['2026-12-15', '10:00', '제1차 행정자치위원회', '행정자치위원회', null],
    ['2026-12-15', '10:00', '제1차 환경도시위원회', '환경도시위원회', null], ['2026-12-16', null, '예산결산특별위원회 활동', '예산결산특별위원회', null]]);
  assert.deepEqual(plan.items[3].agenda, ['【조례안 2건】', '1. 첫째 조례 일부개정조례안', '2. 둘째 조례안']);
});
test('a change notice uses the changed column, number cells join their titles and dates need their weekday', () => {
  const changed = parseDocument([{ cells: [[0, 0, '월.일.(요일)'], [0, 1, '당초'], [0, 2, '변경'], [1, 0, '12. 24.(목)'], [1, 1, '· 개회식 (11:00)'], [1, 2, '□ 개회식 (10:40)\n□ 제1차 본회의\n1. 회기 결정의 건'],
    [2, 0, '12. 28.(월)'], [2, 1, '□ 제2차 본회의 (14:00)'], [2, 2, '좌 동']].map(([row, col, text]) => ({ row, col, rowSpan: 1, colSpan: 1, text })) }], { title: '제458회 제주특별자치도의회 임시회 의사일정 변경', posted: '2026-12-24' });
  assert.deepEqual(changed.items.map(item => [item.date, item.time, item.title]), [['2026-12-24', '10:40', '제1차 본회의'], ['2026-12-28', '14:00', '제2차 본회의']]);
  const split = parseDocument([{ cells: [[0, 0, 1, 1, '일시'], [0, 1, 1, 2, '의사일정'], [1, 0, 2, 1, '1. 5.(화)'], [1, 1, 1, 2, '❏ 제1차 환경도시위원회(10:00)'], [2, 1, 1, 1, '1.'], [2, 2, 1, 1, '조례안'], [3, 0, 1, 1, '1. 6.(월)'], [3, 1, 1, 2, '□ 제2차 환경도시위원회(10:00)']]
    .map(([row, col, rowSpan, colSpan, text]) => ({ row, col, rowSpan, colSpan, text })) }], { title: '제459회 임시회 폐회중 환경도시위원회 의사일정', posted: '2026-12-30' });
  // 5 January 2027 is a Tuesday; "1. 6.(월)" fits no year near the notice and is left out.
  assert.deepEqual(split.items.map(item => [item.date, item.title, item.agenda]), [['2027-01-05', '제1차 환경도시위원회', ['1. 조례안']]]);
});
test('names, notice kinds and the annual plan', () => {
  assert.equal(describe('1차 행정자치위원회').title, describe('행정자치위원회 제1차 회의').title);
  assert.deepEqual([describe('2026년도 제주특별자치도 행정사무감사', '교육위원회').title, describe('현장 방문').kind], ['행정사무감사', 'visit']);
  assert.deepEqual(noticeScope('제457회 임시회 문화관광체육위원회 의사일정(2차변경) 알림'), { type: 'committee', session: 457, committee: '문화관광체육위원회' });
  assert.equal(noticeScope('2026년도 연간 의회운영 기본 일정(4차 변경)'), null);
  assert.deepEqual(parseAnnual(annual, 2026).map(({ number, name, start, end, notes }) => [number, name, start, end, notes]), [[457, '제457회 임시회', '2026-12-14', '2026-12-18', ['제3회 추경예산안', '현장방문 등']]]);
  assert.deepEqual(parseAnnual(annual.replace('현장방문 등', '도정&middot;교육행정 질문'), 2026)[0].notes, ['제3회 추경예산안', '도정·교육행정 질문']);
  assert.deepEqual(parseAnnual(annual, 2025), []); // the weekdays belong to 2026
  assert.deepEqual(parseNoticeList('<h2>회기별 의사일정</h2><tr><td>1</td><td><a href="/x.do;jsessionid=a?act=view&amp;seq=385686">&#51228;458&#54924;</a></td><td>2026-12-29</td></tr>'), [{ seq: 385686, title: '제458회', posted: '2026-12-29' }]);
});
test('months written with one digit are read by the calendar and by the list of coming broadcasts', () => {
  const html = page(day('2027-1-5', [['10:00', '1차 행정자치위원회', '▣ 제1차 행정자치위원회 (10:00)<br />1. 안건']]));
  assert.deepEqual(parseBroadcastSchedule(html).map(item => [item.starts_at, 'agenda' in item]), [['2027-01-05T10:00:00+09:00', false]]);
  assert.deepEqual(broadcastItems(html).map(item => [item.date, item.title, item.agenda]), [['2027-01-05', '제1차 행정자치위원회', ['1. 안건']]]);
  assert.throws(() => broadcastItems(page(day('2027년 1월', [['10:00', '1차 본회의']]))), /구조/);
});
test('the broadcast schedule replaces the planned entry, visits stay and later notices replace their own committee', () => {
  const plan = { ...parseDocument(readHangul(FULL), notice), title: notice.title, posted: notice.posted };
  const committee = { type: 'committee', session: 457, committee: '환경도시위원회', from: '2026-12-14', to: '2026-12-16', period: null,
    items: [{ date: '2026-12-16', time: '09:00', time_note: null, place: null, ...describe('환경도시위원회 제1차 회의'), agenda: [] }] };
  const broadcast = { '2026-12': broadcastItems(page(day('2026-12-16', [['11:00', '1차 행정자치위원회']]), day('2026-12-14', [['13:30', '1차 본회의']]))) };
  const { items, sessions } = buildCalendar({ broadcast, documents: { 1: plan, 2: committee }, annual: { 2026: parseAnnual(annual, 2026) } });
  assert.equal(sessions[0].number, 457);
  assert.deepEqual(items.map(item => [item.date, item.time, item.title, item.source, item.group]), [
    ['2026-12-14', '11:00', '제1차 의회운영위원회', 'notice', 'standing'], ['2026-12-14', '13:30', '제1차 본회의', 'broadcast', 'plenary'],
    ['2026-12-16', '09:00', '제1차 환경도시위원회', 'notice', 'standing'], ['2026-12-16', '11:00', '제1차 행정자치위원회', 'broadcast', 'standing'],
    ['2026-12-16', null, '예산결산특별위원회 활동', 'notice', 'activity']]);
  assert.equal(items[3].agenda.length, 3); assert.equal(new Set(items.map(item => item.id)).size, items.length);
});
test('collection runs once after 11:00 Seoul time, keeps the last result on failure and survives a restart', async t => {
  assert.equal(new Date(latestSlot(Date.parse('2026-12-29T01:59:59Z'))).toISOString(), '2026-12-28T02:00:00.000Z');
  assert.equal(new Date(latestSlot(Date.parse('2026-12-29T02:00:00Z'))).toISOString(), '2026-12-29T02:00:00.000Z');
  const directory = await mkdtemp(join(tmpdir(), 'jc-calendar-')); t.after(() => rm(directory, { recursive: true, force: true }));
  let now = Date.parse('2026-12-14T02:00:00Z'); let offline = false; let requests = 0; const file = join(directory, 'calendar.json');
  const fetchPage = async (url, signal, { binary } = {}) => {
    requests++; if (offline) throw new Error('offline');
    if (binary) return url.includes('seq=2') ? Buffer.from(' DRMONE ') : FULL;
    if (url.includes('/year/')) return url.includes('2026') ? annual : '<html></html>';
    if (url.includes('session.do')) return '<h2>회기별 의사일정</h2>' + (url.endsWith('page=1') ? '<tr><td><a href="?act=view&amp;seq=1">' + notice.title + '</a></td><td>2026-12-11</td></tr><tr><td><a href="?act=view&amp;seq=2">제457회 임시회 교육위원회 의사일정</a></td><td>2026-12-12</td></tr>' : '');
    return url.endsWith('year=2026&month=12') ? page(day('2026-12-14', [['14:00', '1차 본회의']])) : page();
  };
  const calendar = new CouncilCalendar({ file, fetchPage, now: () => now, pause: 0 });
  await calendar.check(); const first = requests; assert.ok(first > 0);
  assert.equal(calendar.check(), null); assert.equal(requests, first);
  const view = calendar.view('2026-12');
  assert.deepEqual([view.from, view.to, view.items.length, view.sessions.length, view.status.late, view.unread.map(item => item.title)], ['2026-11-29', '2027-01-09', 6, 1, false, ['제457회 임시회 교육위원회 의사일정']]);
  now += 86_399_000; assert.equal(calendar.check(), null);
  now += 1000; offline = true; await calendar.check();
  assert.equal(calendar.view('2026-12').items.length, 6); assert.equal(calendar.view().status.late, true); assert.ok(calendar.view().status.failed.length);
  assert.equal(calendar.check(), null); // waits ten minutes before it asks again
  offline = false; now += 600_000; await calendar.check(); assert.equal(calendar.view().status.late, false);
  const restarted = new CouncilCalendar({ file, fetchPage: async () => { throw new Error('not expected'); }, now: () => now }); await restarted.load();
  assert.equal(restarted.check(), null); assert.deepEqual(restarted.view('2026-12').items, calendar.view('2026-12').items);
  const saved = JSON.parse(await readFile(file, 'utf8')); assert.equal(saved.version, 1);
  // A calendar saved by an earlier reader is shown at once and collected again.
  delete saved.reader; await writeFile(file, JSON.stringify(saved)); const before = requests;
  const updated = new CouncilCalendar({ file, fetchPage, now: () => now, pause: 0 }); await updated.load();
  assert.equal(updated.view('2026-12').items.length, 6); await updated.check(); assert.ok(requests > before); assert.equal(updated.check(), null);
  await calendar.close(); await restarted.close(); await updated.close();
});
test('only the official schedule addresses are requested', async () => {
  for (const url of ['https://example.com/broadcast/schedule.do', 'https://www.council.jeju.kr/intranet/index.do', 'http://www.council.jeju.kr/broadcast/schedule.do'])
    await assert.rejects(councilFetch(url, new AbortController().signal), /공식 의사일정 주소/);
});
test('the month is served with a tag, checked and passed through the Worker', async () => {
  const calendar = new CouncilCalendar({ file: 'unused.json', now: () => Date.parse('2026-12-29T03:00:00Z') });
  const viewer = createViewer({ calendar, config: {}, scheduler: { states: () => [] }, store: { on() {}, off() {}, cursor: () => 0 } });
  const ask = (path, headers = {}) => new Promise((resolve, reject) => {
    const res = { writeHead(status, head) { this.status = status; this.head = head; }, end(body) { resolve({ status: this.status, head: this.head, body }); } };
    try { viewer.handle({ method: 'GET', headers }, res, new URL(path, 'http://127.0.0.1')); } catch (error) { reject(error); }
  });
  const first = await ask('/api/viewer/calendar?month=2027-02'); assert.equal(JSON.parse(first.body).month, '2027-02');
  assert.equal((await ask('/api/viewer/calendar?month=2027-02', { 'if-none-match': first.head.ETag })).status, 304);
  await assert.rejects(ask('/api/viewer/calendar?month=2027-13'), /Invalid month/); viewer.feed.close();
  const denied = await proxyLive(new Request('https://jc.test/api/viewer/calendar'), {}); assert.equal(denied.status, 403);
});
test('the page lays out weeks, session bands and the committee filter', () => {
  const session = { number: 457, name: '제457회 임시회', start: '2026-12-14', end: '2026-12-18' };
  const view = { month: '2026-12', from: '2026-11-29', sessions: [session], items: [{ date: '2026-12-14', committee: '본회의' }, { date: '2026-12-14', committee: '교육위원회' }] };
  const weeks = monthWeeks(view); assert.equal(weeks.length, 5);
  assert.deepEqual(weeks[2].bands.map(band => [band.span, band.session?.number]), [[1, undefined], [5, 457], [1, undefined]]);
  assert.equal(weeks[2].days[1].items.length, 2); assert.equal(monthWeeks(view, '교육위원회')[2].days[1].items.length, 1);
  assert.deepEqual(committeeOptions(view.items), ['본회의', '교육위원회']); assert.equal(moveMonth('2026-12', 1), '2027-01');
  assert.equal(periodName({ start: '2026-12-24', end: '2026-12-24' }), '2026년 12월 24일(목)');
});
