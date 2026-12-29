import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { Store } from '../src/store.mjs';
import { BroadcastRegistry } from '../src/broadcast-registry.mjs';
import { MinutesService, buildMinutes } from '../src/minutes.mjs';
import { viewerMinuteList, viewerMinutes, sourceHeader } from '../src/viewer-minutes.mjs';
import { parseMinutesList, officialMinutesFor, OfficialMinutes, officialMinutesUrl } from '../src/official-minutes.mjs';
import { minutesSummary, publicMinutes, minutesPage } from '../web/lib/model.mjs';
import { publicationContentHash } from '../web/lib/publication-protocol.mjs';
import { listFilters, filterMeetings, groupBySession, sameSession, meetingName, agendaNote, officialMinutesHref, citationText, sessionNumber, sessionType,
  committeeName } from '../public/minutes-list.mjs';
import { buildWeb, assets } from '../scripts/build-web.mjs';
import { buildCloudflare } from '../cloudflare/build.mjs';
import { generateConfig } from '../web/deployment/build-support.mjs';
import { createService } from '../src/server.mjs';
import { Scheduler } from '../src/scheduler.mjs';

// The council's "최근 회의록" table (EUC-KR page, decoded): 번호, 대수, 횟수, 회의명 (link), 차수, 회의 일자.
const row = (n, hfile, session, name, order, date, provisional = true) => '<tr><td data-cell-header="번호 : ">' + n + '</td><td>제13대</td><td>제' + session + '회</td>'
  + '<td class="sbj"><a href="/CLRecords/Retrieval2/index.php?hfile=' + hfile + '&amp;daesu=13" target="_blank" title="1. 안건">' + (provisional ? '[ 임시회의록 ]' : '') + name + '</a></td>'
  + '<td>' + order + '</td><td>' + date + '</td></tr>';
const listPage = rows => '<table class="normal_list"><thead><tr><th>번호</th><th>대수</th></tr></thead><tbody>' + rows.join('') + '</tbody></table>';
const page1 = listPage([row(3, '13A0110457021.html', 457, '본회의', '제2차', '2026. 12. 18. 금요일'),
  row(2, '13C2050457011.html', 457, '행정자치위원회', '제1차', '2026. 12. 15. 화요일'),
  row(1, '13C9020455032.html', 455, '문화관광체육위원회', '제3차', '2026. 11. 05. 목요일', false)]);

test('the council minutes list parser reads each minutes file and matches it to a meeting by session, committee and order', () => {
  const rows = parseMinutesList(page1 + '<tr><td>잘못된 줄</td></tr>');
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], { hfile: '13A0110457021.html', url: officialMinutesUrl('13A0110457021.html', '13'), daesu: 13, session: 457, name: '본회의',
    order: 2, order_text: '제2차', provisional: true, date: '2026-12-18' });
  assert.equal(rows[2].provisional, false);
  const plenary = { meeting_round: '제457회(2차)', title: '2차 본회의', committee: '본회의', scheduled_at: '2026-12-18 13:00' };
  assert.deepEqual(officialMinutesFor(plenary, rows), { url: rows[0].url, title: '제457회 본회의 제2차', date: '2026-12-18', provisional: true });
  // A hearing adds its subject to the committee name; the minutes list the committee.
  const hearing = { meeting_round: '제455회(3차)', title: '3차 문화관광체육위원회 (제주관광공사 사장 예정자 인사청문회)',
    committee: '문화관광체육위원회 (제주관광공사 사장 예정자 인사청문회)', scheduled_at: '2026-11-05 10:00' };
  assert.equal(officialMinutesFor(hearing, rows).provisional, false);
  // Another order, another session or a date far from the meeting does not match.
  assert.equal(officialMinutesFor({ ...plenary, meeting_round: '제457회(1차)', title: '1차 본회의' }, rows), null);
  assert.equal(officialMinutesFor({ ...plenary, meeting_round: '제458회(2차)' }, rows), null);
  assert.equal(officialMinutesFor({ ...plenary, scheduled_at: '2026-12-28 13:00' }, rows), null);
  assert.equal(officialMinutesFor({ title: '세계적 유산도시 정책포럼', scheduled_at: '2026-11-04 15:04' }, rows), null);
  // The file of the meeting's own day comes before the next day's file of the same meeting.
  const twoDays = parseMinutesList(listPage([row(2, '13E0110456092.html', 456, '예산결산특별위원회', '제9차', '2026. 12. 11. 금요일', false),
    row(1, '13E0110456091.html', 456, '예산결산특별위원회', '제9차', '2026. 12. 10. 목요일')]));
  assert.equal(officialMinutesFor({ meeting_round: '제456회(9차)', committee: '예산결산특별위원회', scheduled_at: '2026-12-10 18:00' }, twoDays).date, '2026-12-10');
});

function registryFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'jc-official-'));
  const store = new Store(':memory:'); const registry = new BroadcastRegistry(store);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const meeting = (seq, fields) => {
    const page_url = 'https://www.council.jeju.kr/broadcast/schedule.do?act=view&seq=' + seq;
    const record = registry.upsert({ page_url, sources: [page_url], kind: 'council', phase: 'ended', ...fields });
    const stream = { stream_id: fields.stream_id ?? 'ch2', name: fields.title, broadcast_id: record.id };
    registry.attach(stream, { session_id: 'session-' + seq });
    store.saveSession({ session_id: 'session-' + seq, stream_id: stream.stream_id, state: 'stopped', started_ms: Date.parse(fields.scheduled_at.replace(' ', 'T') + ':00+09:00') });
    return registry.get(record.id);
  };
  return { dir, store, registry, meeting };
}

test('official minutes refresh reads the list pages once per pass, links meetings and keeps links when the site fails', async t => {
  const f = registryFixture(t);
  const plenary = f.meeting(1, { title: '2차 본회의', committee: '본회의', meeting_round: '제457회(2차)', meeting_type: '임시회', scheduled_at: '2026-12-18 13:00', stream_id: 'ch13' });
  const later = f.meeting(2, { title: '2차 행정자치위원회', committee: '행정자치위원회', meeting_round: '제457회(2차)', meeting_type: '임시회 폐회중', scheduled_at: '2026-12-21 10:00' });
  const requests = []; let fail = false;
  const fetcher = async url => {
    requests.push(url);
    if (fail) throw new Error('site down');
    // The site lists the two sessions named by minth and maxth; this fixture lists every session on its first page.
    const page = Number(new URL(url).searchParams.get('nowpage'));
    return new Response(page === 1 ? page1 : listPage([]), { status: 200 });
  };
  const now = Date.UTC(2026, 11, 25);
  const older = f.meeting(3, { title: '3차 문화관광체육위원회', committee: '문화관광체육위원회', meeting_round: '제455회(3차)', meeting_type: '임시회 폐회중',
    scheduled_at: '2026-11-05 10:00', stream_id: 'ch6' });
  const official = new OfficialMinutes({ registry: f.registry, file: join(f.dir, 'official.json'), fetcher, delayMs: 0, now: () => now });
  t.after(() => official.close());
  await official.refresh();
  // Each session is read on its own, latest first, until a page lists nothing new.
  assert.deepEqual(requests.map(item => { const url = new URL(item); return [url.origin + url.pathname, ...['nowpage', 'minth', 'maxth', 'mode'].map(key => url.searchParams.get(key))]; }),
    [['https://record.council.jeju.kr/source/minutes/pages/late.html', '1', '457', '457', 'sch'], ['https://record.council.jeju.kr/source/minutes/pages/late.html', '2', '457', '457', 'sch'],
      ['https://record.council.jeju.kr/source/minutes/pages/late.html', '1', '455', '455', 'sch'], ['https://record.council.jeju.kr/source/minutes/pages/late.html', '2', '455', '455', 'sch']]);
  assert.equal(f.registry.get(plenary.id).official_minutes.url, officialMinutesUrl('13A0110457021.html', '13'));
  assert.equal(f.registry.get(later.id).official_minutes, undefined);
  assert.equal(f.registry.get(older.id).official_minutes.provisional, false);
  assert.deepEqual(official.view(), { checked_ms: now, linked: 2, error: null, rows: 3 });
  // The saved list is read back; an unchanged link is not saved again.
  let saves = 0; const save = f.registry.save.bind(f.registry); f.registry.save = value => { saves++; return save(value); };
  const reloaded = new OfficialMinutes({ registry: f.registry, file: join(f.dir, 'official.json'), fetcher, delayMs: 0, now: () => now });
  assert.equal(await reloaded.load(), 3); assert.equal(reloaded.link(), 2); assert.equal(saves, 0);
  // A meeting whose minutes are final is not read again; only the provisional session is.
  requests.length = 0; await official.refresh();
  assert.deepEqual(requests.map(item => new URL(item).searchParams.get('minth')), ['457', '457']);
  // A failed read keeps the rows and links and reports the error.
  fail = true; const state = await official.refresh();
  assert.equal(state.error, 'site down'); assert.equal(official.view().rows, 3); assert.equal(f.registry.get(plenary.id).official_minutes.provisional, true);
});

test('the list carries session, committee and one-line summary, and the filters, groups and same-session order use them', t => {
  const f = registryFixture(t);
  const config = { minutesDirectory: join(f.dir, 'minutes') };
  const minutes = new MinutesService({ store: f.store, registry: f.registry, config }); t.after(() => minutes.close());
  const first = f.meeting(1, { title: '1차 행정자치위원회', committee: '행정자치위원회', meeting_round: '제457회(1차)', meeting_type: '임시회', scheduled_at: '2026-12-15 10:00' });
  const second = f.meeting(2, { title: '2차 행정자치위원회', committee: '행정자치위원회', meeting_round: '제457회(2차)', meeting_type: '임시회 폐회중', scheduled_at: '2026-12-21 10:00' });
  const older = f.meeting(3, { title: '3차 문화관광체육위원회 (제주관광공사 사장 예정자 인사청문회)', committee: '문화관광체육위원회 (제주관광공사 사장 예정자 인사청문회)',
    meeting_round: '제455회(3차)', meeting_type: '임시회 폐회중', scheduled_at: '2026-11-05 10:00', stream_id: 'ch6' });
  minutes.flush();
  // A stored one-line summary appears in the list.
  const stored = f.registry.db.prepare('SELECT document FROM minutes WHERE broadcast_id=?').get(first.id).document;
  const document = JSON.parse(stored); document.digest = { overview: { text: '조례안 두 건을   원안 가결했다.', evidence: [] }, topics: [] };
  f.registry.saveMinutes(document);
  const list = viewerMinuteList(f.registry);
  const item = list.find(entry => entry.id === first.id);
  assert.equal(item.meeting_round, '제457회(1차)'); assert.equal(item.meeting_type, '임시회'); assert.equal(item.committee, '행정자치위원회');
  assert.equal(item.overview, '조례안 두 건을 원안 가결했다.');
  assert.equal('overview' in list.find(entry => entry.id === second.id), false);
  const summary = minutesSummary(item);
  assert.equal(summary.overview, '조례안 두 건을 원안 가결했다.'); assert.equal(summary.committee, '행정자치위원회');
  // An index entry from a publisher without the new fields keeps the hash it had before they existed.
  const { meeting_round, meeting_type, committee, overview, ...older_entry } = summary;
  assert.deepEqual(Object.keys(minutesSummary(older_entry)).sort(), Object.keys(older_entry).sort());
  const snapshot = minutes_index => ({ kind: 'snapshot', published_ms: 1, publication_policy: 'ai-corrected-v1',
    snapshot: { event_id: 0, streams: [], segments: [], states: [], gaps: [], before: {} }, minutes_index });
  assert.equal(publicationContentHash(snapshot([older_entry])), publicationContentHash(snapshot([{ ...older_entry, meeting_round: '', committee: '' }])));
  assert.notEqual(publicationContentHash(snapshot([older_entry])), publicationContentHash(snapshot([summary])));

  const items = list.map(entry => minutesSummary(entry));
  assert.equal(sessionNumber(items.find(entry => entry.id === older.id)), 455); assert.equal(sessionType({ meeting_type: '2차 정례회' }), '제2차 정례회');
  assert.equal(committeeName(items.find(entry => entry.id === older.id)), '문화관광체육위원회');
  const filters = listFilters(items);
  assert.deepEqual(filters.sessions.map(entry => [entry.value, entry.label, entry.count]), [['457', '제457회 임시회', 2], ['455', '제455회 임시회', 1]]);
  assert.deepEqual(filters.committees.map(entry => entry.value), ['문화관광체육위원회', '행정자치위원회']);
  assert.deepEqual(filters.years.map(entry => entry.label), ['2026년']);
  assert.deepEqual(filterMeetings(items, { committee: '문화관광체육위원회' }).map(entry => entry.id), [older.id]);
  assert.deepEqual(filterMeetings(items, { session: '457', committee: '행정자치위원회', year: '2026' }).length, 2);
  assert.deepEqual(filterMeetings(items, { session: '455', committee: '행정자치위원회' }), []);
  assert.deepEqual(groupBySession([...items, { id: 'x', title: '정책포럼', scheduled_at: '2026-11-04 15:04' }]).map(group => [group.label, group.items.length]),
    [['제457회 임시회', 2], ['제455회 임시회', 1], ['회기 정보 없음', 1]]);
  assert.deepEqual(sameSession(items, second.id).map(entry => entry.title), ['1차 행정자치위원회', '2차 행정자치위원회']);
  assert.deepEqual(sameSession([{ id: 'x', title: '정책포럼' }], 'x'), []);
  assert.equal(meetingName(items.find(entry => entry.id === second.id)), '제457회 임시회 2차 행정자치위원회');
});

test('minutes carry the agenda reading time and the council minutes link into the page, the export and the Markdown header', t => {
  const f = registryFixture(t);
  const config = { minutesDirectory: join(f.dir, 'minutes') };
  const minutes = new MinutesService({ store: f.store, registry: f.registry, config }); t.after(() => minutes.close());
  const record = f.meeting(1, { title: '2차 본회의', committee: '본회의', meeting_round: '제457회(2차)', meeting_type: '임시회', scheduled_at: '2026-12-18 13:00',
    agenda: '1. 2027년도 예산안', stream_id: 'ch13' });
  // The agenda time is set when the text is first read and changes only with the text.
  const firstRead = f.registry.get(record.id).agenda_checked_ms; assert.ok(Number.isSafeInteger(firstRead));
  const page_url = 'https://www.council.jeju.kr/broadcast/schedule.do?act=view&seq=1';
  f.registry.upsert({ page_url, sources: [page_url], kind: 'council', agenda: '1. 2027년도 예산안' });
  assert.equal(f.registry.get(record.id).agenda_checked_ms, firstRead);
  const official = { url: officialMinutesUrl('13A0110457021.html', '13'), title: '제457회 본회의 제2차', date: '2026-12-18', provisional: true };
  f.registry.save({ ...f.registry.get(record.id), official_minutes: official, agenda_checked_ms: Date.UTC(2026, 11, 18, 3, 5) });
  const row = f.store.segment({ session_id: 'session-1', stream_id: 'ch13', start_ms: 0, end_ms: 5000, raw_text: '원문' });
  f.store.correct(row.segment_id, { version: 1, origin: 'ai', text: '개의하겠습니다.' });
  minutes.flush();
  const value = viewerMinutes(f.registry, record.id, { publicOrigin: 'https://jc-live.unit.test' });
  assert.deepEqual(value.official_minutes, official); assert.equal(value.agenda_checked_ms, Date.UTC(2026, 11, 18, 3, 5));
  assert.match(value.markdown, /^# 2차 본회의\n\n> JC-LIVE AI 회의록 초안입니다\. 의회 공식 회의록이 아니므로[^\n]+\n>\n> - 회의록 주소 https:\/\/jc-live\.unit\.test\/minutes\?meeting=[0-9a-f]{64}\n> - 자료 갱신 \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(한국 시각\)\n> - 의회 공식 회의록\(임시회의록\) https:\/\/record\.council\.jeju\.kr\/CLRecords\/Retrieval2\/index\.php\?hfile=13A0110457021\.html&daesu=13\n\n작성 상태/);
  assert.match(value.markdown, /출처:\n- 의회 공식 회의록\(임시회의록\) https:\/\/record\.council\.jeju\.kr\//);
  assert.match(value.markdown, /1\. 2027년도 예산안\n\n의회 누리집에서 가져온 안건\(2026-12-18 12:05 확인\)입니다\. 실제 회의 진행과 다를 수 있습니다\./);
  // Without a public site the header names no address.
  assert.doesNotMatch(sourceHeader(value, undefined), /회의록 주소/);
  const published = publicMinutes(value);
  assert.deepEqual(published.official_minutes, official); assert.equal(published.agenda_checked_ms, value.agenda_checked_ms);
  assert.deepEqual(minutesPage(published).official_minutes, official); assert.equal(minutesPage(published).agenda_checked_ms, value.agenda_checked_ms);
  // Only the council's minutes files are accepted.
  for (const url of ['https://record.council.jeju.kr.evil.test/CLRecords/Retrieval2/index.php?hfile=13A0110457021.html&daesu=13',
    'http://record.council.jeju.kr/CLRecords/Retrieval2/index.php?hfile=13A0110457021.html&daesu=13', 'https://record.council.jeju.kr/main.html'])
    assert.throws(() => publicMinutes({ ...value, official_minutes: { ...official, url } }), /Invalid public data/);
  assert.equal(buildMinutes({ ...f.registry.get(record.id), official_minutes: { ...official, url: 'https://evil.test/' } }, f.registry.sessions(record.id), [], []).official_minutes, undefined);
  // A document from an older publisher without the fields keeps its hash.
  const { official_minutes, agenda_checked_ms, ...before } = published;
  const hash = document => publicationContentHash({ kind: 'minutes', published_ms: 1, publication_policy: 'ai-corrected-v1', document, segments: [] });
  assert.equal(hash(before), hash({ ...before, official_minutes: null, agenda_checked_ms: null }));
});

test('page helpers write the agenda note, the official link and the quotation text', () => {
  assert.equal(agendaNote({ agenda: '' }), '');
  assert.equal(agendaNote({ agenda: '1. 안건' }), '의회 누리집에서 가져온 안건입니다. 실제 회의 진행과 다를 수 있습니다.');
  assert.equal(officialMinutesHref({ url: 'https://record.council.jeju.kr/CLRecords/Retrieval2/index.php?hfile=13A0110457021.html&daesu=13' }),
    'https://record.council.jeju.kr/CLRecords/Retrieval2/index.php?hfile=13A0110457021.html&daesu=13');
  for (const url of ['javascript:alert(1)', 'https://evil.test/CLRecords/Retrieval2/index.php', 'http://record.council.jeju.kr/CLRecords/Retrieval2/index.php', ''])
    assert.equal(officialMinutesHref({ url }), null);
  assert.equal(citationText({ text: ' 의사일정 제1항을 상정합니다. ', speaker: '이경심', meeting: '제457회 임시회 2차 행정자치위원회', date: '2026-12-21',
    time: '영상 00:12:03', url: 'https://jc-live.unit.test/minutes?meeting=a&segment=b' }),
  '“의사일정 제1항을 상정합니다.”\n이경심 · 제457회 임시회 2차 행정자치위원회 · 2026-12-21 · 영상 00:12:03\nJC-LIVE AI 받아쓰기 초안(의회 공식 회의록 아님) https://jc-live.unit.test/minutes?meeting=a&segment=b');
  assert.match(citationText({ text: '발언', meeting: '회의', url: 'u' }), /^“발언”\n발언자 미확인 · 회의\n/);
});

test('the service page and the list helper ship in both builds and the desktop server answers /about', async t => {
  assert.ok(assets.includes('about.html') && assets.includes('minutes-list.mjs'));
  const directory = mkdtempSync(join(tmpdir(), 'jc-about-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  await buildCloudflare({ directory, desktopOrigin: 'https://live.unit.test' });
  const headers = readFileSync(join(directory, '_headers'), 'utf8');
  for (const path of ['/about', '/about.html', '/minutes-list.mjs']) assert.match(headers, new RegExp('\n' + path.replace('.', '\\.') + '\n  ! Cache-Control\n  Cache-Control: no-cache, must-revalidate\n'));
  const about = readFileSync(join(directory, 'about.html'), 'utf8');
  // The page keeps the site's content security policy: no inline script, style or event attribute.
  assert.doesNotMatch(about, /<script(?![^>]*type="module" src="\/display\.mjs")|\sstyle=|\son[a-z]+=/i);
  assert.match(about, /※ JC-LIVE는 의회에서 공식 제공하는 서비스가 아닙니다\. 비공식 서비스인 점 참고바랍니다\./);
  const config = generateConfig(JSON.parse(readFileSync(new URL('../web/vercel.json', import.meta.url), 'utf8')));
  assert.ok(config.routes.some(route => route.src === '^/about$' && route.dest === '/about.html'));
  const store = new Store(':memory:'); const scheduler = new Scheduler(store, { ready: true, metadata: {}, stop: async () => {}, transcribe: async () => ({ spans: [], inference_ms: 0 }) },
    { chunkSeconds: 5, queueChunks: 4, silenceRms: 0 });
  const dir = mkdtempSync(join(tmpdir(), 'jc-about-server-'));
  const service = createService({ store, scheduler, inputs: { stop: async () => {} },
    config: { adminToken: 'a'.repeat(64), viewerToken: 'b'.repeat(64), chunkSeconds: 5, queueChunks: 4, silenceRms: 0, minutesDirectory: join(dir, 'minutes'),
      officialMinutes: join(dir, 'official.json') } });
  service.server.listen(0, '127.0.0.1'); await once(service.server, 'listening'); const base = 'http://127.0.0.1:' + service.server.address().port;
  t.after(async () => { await scheduler.close(); await service.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const path of ['/about', '/minutes-list.mjs', '/calendar', '/calendar.mjs', '/api/viewer/calendar?month=2027-02']) assert.equal((await fetch(base + path)).status, 200);
  assert.match(await (await fetch(base + '/about')).text(), /서비스 안내/);
  const admin = await (await fetch(base + '/api/admin/discovery', { headers: { Authorization: 'Bearer ' + 'a'.repeat(64) } })).json();
  assert.deepEqual(admin.official_minutes, { checked_ms: null, linked: 0, error: null, rows: 0 });
});
