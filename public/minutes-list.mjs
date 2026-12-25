// Minutes list helpers shared by the minutes page (public/minutes.mjs) and the minutes export (src/minutes.mjs), 2026-12-25:
// session (회기), committee and year filters, session groups, moving between meetings of one session, the agenda note, the
// council minutes link and the quotation text.
const seoulTime = ms => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);
export const UNKNOWN_SESSION = 'none';
// "제457회(2차)" is the 457th session; a meeting without the official round has no session.
export const sessionNumber = item => Number(/제\s*(\d{1,4})\s*회/.exec(item?.meeting_round ?? '')?.[1]) || null;
// "임시회 폐회중" is a meeting held between the days of an 임시회 and belongs to it; "2차 정례회" is 제2차 정례회.
export const sessionType = item => {
  const type = String(item?.meeting_type ?? '').replace(/\s*폐회\s*중\s*$/, '').trim();
  return /^\d+\s*차/.test(type) ? '제' + type : type;
};
// A hearing adds its subject in parentheses ("문화관광체육위원회 (제주관광공사 사장 예정자 인사청문회)"); the filter uses the committee.
export const committeeName = item => String(item?.committee ?? '').replace(/\s*\([^)]*\)\s*$/, '').trim();
export const meetingYear = item => /^(\d{4})-\d{2}-\d{2}/.exec(item?.scheduled_at ?? '')?.[1] ?? '';
const meetingDate = item => /^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?/.exec(item?.scheduled_at ?? '')?.[0] ?? '';
const sessionValue = item => String(sessionNumber(item) ?? UNKNOWN_SESSION);
const sessionOrder = value => value === UNKNOWN_SESSION ? -1 : Number(value);
// A session is named with the type most of its meetings have ("제457회 임시회").
function sessionLabels(items) {
  const types = new Map();
  for (const item of items) {
    const type = sessionType(item); if (!type) continue;
    const counts = types.get(sessionValue(item)) ?? new Map(); counts.set(type, (counts.get(type) ?? 0) + 1); types.set(sessionValue(item), counts);
  }
  return value => value === UNKNOWN_SESSION ? '회기 정보 없음'
    : '제' + value + '회' + (types.has(value) ? ' ' + [...types.get(value)].sort((a, b) => b[1] - a[1])[0][0] : '');
}
export function listFilters(items) {
  const label = sessionLabels(items); const sessions = new Map(); const committees = new Map(); const years = new Map();
  const count = (map, key) => { if (key) map.set(key, (map.get(key) ?? 0) + 1); };
  for (const item of items) { count(sessions, sessionValue(item)); count(committees, committeeName(item)); count(years, meetingYear(item)); }
  return {
    sessions: [...sessions].sort((a, b) => sessionOrder(b[0]) - sessionOrder(a[0])).map(([value, total]) => ({ value, label: label(value), count: total })),
    // 본회의 first, then the committees by name.
    committees: [...committees].sort((a, b) => Number(b[0] === '본회의') - Number(a[0] === '본회의') || a[0].localeCompare(b[0], 'ko'))
      .map(([value, total]) => ({ value, label: value, count: total })),
    years: [...years].sort((a, b) => b[0].localeCompare(a[0])).map(([value, total]) => ({ value, label: value + '년', count: total }))
  };
}
export function filterMeetings(items, { session = '', committee = '', year = '' } = {}) {
  return items.filter(item => (!session || sessionValue(item) === session) && (!committee || committeeName(item) === committee)
    && (!year || meetingYear(item) === year));
}
// Groups by session, the latest session first and meetings without a session last; each group keeps the given order.
export function groupBySession(items) {
  const label = sessionLabels(items); const groups = new Map();
  for (const item of items) { const value = sessionValue(item); if (!groups.has(value)) groups.set(value, []); groups.get(value).push(item); }
  return [...groups].sort((a, b) => sessionOrder(b[0]) - sessionOrder(a[0])).map(([value, list]) => ({ value, label: label(value), items: list }));
}
// The meetings of the session of one meeting, in the order they were held. Empty for a meeting without a session.
export function sameSession(items, id) {
  const number = sessionNumber(items.find(item => item.id === id));
  if (!number) return [];
  return items.filter(item => sessionNumber(item) === number)
    .sort((a, b) => meetingDate(a).localeCompare(meetingDate(b)) || String(a.title ?? '').localeCompare(String(b.title ?? ''), 'ko'));
}
// "제457회 임시회 2차 행정자치위원회"
export const meetingName = value => [sessionNumber(value) ? '제' + sessionNumber(value) + '회' : '', sessionNumber(value) ? sessionType(value) : '', value?.title ?? '']
  .filter(Boolean).join(' ');
export function agendaNote(value) {
  if (!value?.agenda) return '';
  return '의회 누리집에서 가져온 안건' + (Number.isSafeInteger(value.agenda_checked_ms) ? '(' + seoulTime(value.agenda_checked_ms) + ' 확인)' : '')
    + '입니다. 실제 회의 진행과 다를 수 있습니다.';
}
export const officialMinutesLabel = official => '의회 공식 회의록' + (official?.provisional ? '(임시회의록)' : '');
// The council's own minutes file, or null for anything else.
export function officialMinutesHref(official) {
  try {
    const url = new URL(official?.url ?? '');
    return url.protocol === 'https:' && url.hostname === 'record.council.jeju.kr' && url.pathname === '/CLRecords/Retrieval2/index.php' ? url.href : null;
  } catch { return null; }
}
// Text copied by the quotation button: the paragraph, who said it in which meeting and when, and a link to the paragraph.
export function citationText({ text, speaker, meeting, date, time, url }) {
  return '“' + String(text ?? '').trim() + '”\n' + [speaker || '발언자 미확인', meeting, date, time].filter(Boolean).join(' · ')
    + '\nJC-LIVE AI 받아쓰기 초안(의회 공식 회의록 아님) ' + url;
}
