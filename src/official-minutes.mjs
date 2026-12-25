import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { normalize } from './committees.mjs';
import { OFFICIAL_MINUTES_URL } from '../web/lib/model.mjs';

// The council's electronic minutes (record.council.jeju.kr) list every published minutes file under "최근 회의록" with its
// council term (대수), session (회), meeting name, order (차수) and date. Minutes appear days or weeks after a meeting, first as a
// provisional record marked "[ 임시회의록 ]". A JC-LIVE meeting links to the file of the same session, committee and order
// (2026-12-25). The list is read every six hours, like the video minutes of the same site (src/speaker-directory.mjs).
export const RECORD_ORIGIN = 'https://record.council.jeju.kr';
const LIST_URL = RECORD_ORIGIN + '/source/minutes/pages/late.html';
const decode = buffer => { try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer); } catch { return new TextDecoder('euc-kr').decode(buffer); } };
const plain = html => String(html ?? '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
export const officialMinutesUrl = (hfile, daesu) => RECORD_ORIGIN + '/CLRecords/Retrieval2/index.php?hfile=' + hfile + '&daesu=' + daesu;
const validRow = row => row && typeof row.hfile === 'string' && OFFICIAL_MINUTES_URL.test(row.url ?? '') && Number.isInteger(row.session)
  && typeof row.name === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.date ?? '') && (row.order === null || Number.isInteger(row.order))
  && typeof row.provisional === 'boolean';

// Rows of the list table: 번호, 대수, 횟수, 회의명 (link to the minutes file), 차수, 회의 일자.
export function parseMinutesList(html) {
  const rows = [];
  for (const row of String(html).match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) ?? []) {
    const link = row.match(/href\s*=\s*["'][^"']*Retrieval2\/index\.php\?([^"']+)["']/i);
    const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(match => plain(match[1]));
    if (!link || cells.length < 6) continue;
    const query = new URLSearchParams(link[1].replaceAll('&amp;', '&'));
    const hfile = query.get('hfile') ?? '';
    const daesu = /제\s*(\d{1,2})\s*대/.exec(cells[1])?.[1] ?? query.get('daesu') ?? '';
    const session = Number(/제\s*(\d{1,4})\s*회/.exec(cells[2])?.[1]);
    const name = cells[3].replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
    const order = Number(/제\s*(\d{1,3})\s*차/.exec(cells[4])?.[1]) || null;
    const date = /(\d{4})\s*\.\s*(\d{1,2})\s*\.\s*(\d{1,2})/.exec(cells[5]);
    if (!/^[0-9A-Z]{8,24}\.html$/.test(hfile) || !/^\d{1,2}$/.test(daesu) || !session || !name || !date) continue;
    const url = officialMinutesUrl(hfile, daesu); if (!OFFICIAL_MINUTES_URL.test(url)) continue;
    rows.push({ hfile, url, daesu: Number(daesu), session, name, order, order_text: cells[4].slice(0, 20), provisional: /임시\s*회의록/.test(cells[3]),
      date: date[1] + '-' + date[2].padStart(2, '0') + '-' + date[3].padStart(2, '0') });
  }
  return rows;
}

export const sessionOf = record => Number(/제\s*(\d{1,4})\s*회/.exec(record.meeting_round ?? '')?.[1]) || null;
export const orderOf = record => Number(/\(\s*(\d{1,3})\s*차\s*\)/.exec(record.meeting_round ?? '')?.[1] ?? /^(\d{1,3})\s*차/.exec(record.title ?? '')?.[1]) || null;
// A hearing adds its subject in parentheses ("문화관광체육위원회 (제주관광공사 사장 예정자 인사청문회)"); the minutes list the committee.
const committeeOf = record => normalize(String(record.committee ?? '').replace(/\s*\([^)]*\)\s*$/, ''));
const dateOf = record => /^\d{4}-\d{2}-\d{2}/.exec(record.part_date ?? record.scheduled_at ?? '')?.[0] ?? null;
const days = (a, b) => Math.abs(Date.parse(a + 'T00:00:00Z') - Date.parse(b + 'T00:00:00Z')) / 86_400_000;

// The minutes file of the same session, committee and order, dated within three days of the meeting (a meeting that went on
// to the next day has one file per day; the file of the meeting's own day comes first, then a final record before a provisional one).
export function officialMinutesFor(record, rows) {
  const session = sessionOf(record); const order = orderOf(record); const committee = committeeOf(record); const date = dateOf(record);
  if (!session || !order || !committee || !date) return null;
  const row = rows.filter(item => item.session === session && item.order === order && normalize(item.name) === committee && days(item.date, date) <= 3)
    .sort((a, b) => days(a.date, date) - days(b.date, date) || Number(a.provisional) - Number(b.provisional) || a.hfile.localeCompare(b.hfile))[0];
  return row ? { url: row.url, title: '제' + row.session + '회 ' + row.name + ' ' + (row.order_text || '제' + row.order + '차'), date: row.date,
    provisional: row.provisional } : null;
}

export class OfficialMinutes {
  constructor({ registry, file = 'data/official-minutes.json', fetcher = fetch, interval = 6 * 3_600_000, delayMs = 500, maxPages = 60, now = Date.now } = {}) {
    Object.assign(this, { registry, file, fetcher, interval, delayMs, maxPages, now });
    this.rows = []; this.closed = false; this.running = null; this.state = { checked_ms: null, linked: 0, error: null };
  }
  async load() {
    try {
      const value = JSON.parse(await readFile(this.file, 'utf8'));
      this.rows = Array.isArray(value.rows) ? value.rows.filter(validRow) : [];
      this.state.checked_ms = Number.isSafeInteger(value.checked_ms) ? value.checked_ms : null;
    } catch { this.rows = []; }
    return this.rows.length;
  }
  // Council meetings recorded by JC-LIVE within about a year of their date.
  candidates() {
    const cutoff = new Date(this.now() - 400 * 86_400_000).toISOString().slice(0, 10);
    return this.registry.list().filter(record => record.test_run !== true && sessionOf(record) && orderOf(record) && committeeOf(record)
      && (dateOf(record) ?? '') >= cutoff && this.registry.sessions(record.id).length > 0);
  }
  async page(url, signal) {
    const response = await this.fetcher(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
      headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!response.ok) throw new Error('회의록 목록 응답 ' + response.status);
    let size = 0; const parts = [];
    for await (const part of response.body) { size += part.length; if (size > 2_000_000) throw new Error('회의록 목록이 너무 큽니다.'); parts.push(Buffer.from(part)); }
    return decode(Buffer.concat(parts));
  }
  // Reads the list pages of each session that has a meeting without minutes or with provisional minutes. The site's minth and
  // maxth select the two sessions named, not the range between them (2026-12-25: minth=455&maxth=457 listed no 456 minutes),
  // so each session is read on its own. Rows of a session are replaced by what the site lists now; a session that lists
  // nothing, or a failed read, keeps the earlier rows.
  async refresh() {
    if (this.running || this.closed) return this.state;
    const wanted = this.candidates().filter(record => !record.official_minutes || record.official_minutes.provisional === true);
    if (!wanted.length) { this.link(); return this.state; }
    const sessions = [...new Set(wanted.map(sessionOf))].sort((a, b) => b - a);
    const controller = this.running = new AbortController();
    try {
      const read = new Map();
      for (const session of sessions) {
        const found = new Map();
        for (let page = 1; page <= this.maxPages && !this.closed; page++) {
          const url = LIST_URL + '?nowpage=' + page + '&cont=yes&totalrec=' + this.maxPages * 10 + '&minth=' + session + '&maxth=' + session + '&mode=sch';
          const rows = parseMinutesList(await this.page(url, controller.signal)).filter(row => row.session === session);
          const fresh = rows.filter(row => !found.has(row.hfile));
          for (const row of rows) found.set(row.hfile, row);
          await new Promise(resolve => setTimeout(resolve, this.delayMs));
          // An empty page ends the list; a page with nothing new means the site repeats its last page.
          if (!rows.length || !fresh.length) break;
        }
        if (found.size) read.set(session, [...found.values()]);
      }
      if (this.closed) return this.state;
      this.rows = [...this.rows.filter(row => !read.has(row.session)), ...[...read.values()].flat()]
        .sort((a, b) => b.session - a.session || b.date.localeCompare(a.date) || a.hfile.localeCompare(b.hfile));
      this.state = { ...this.state, checked_ms: this.now(), error: null };
      await mkdir(dirname(this.file), { recursive: true });
      await writeFile(this.file + '.tmp', JSON.stringify({ checked_ms: this.state.checked_ms, rows: this.rows }));
      await rename(this.file + '.tmp', this.file);
    } catch (error) {
      if (!this.closed) this.state = { ...this.state, error: error.message };
    } finally { this.running = null; }
    this.link(); return this.state;
  }
  // Saves the minutes link on each meeting whose link is new or changed; a meeting keeps a link the list no longer shows.
  link() {
    let linked = 0;
    for (const record of this.candidates()) {
      const found = officialMinutesFor(record, this.rows); if (!found) continue;
      linked++;
      if (JSON.stringify(record.official_minutes ?? null) === JSON.stringify(found)) continue;
      const current = this.registry.get(record.id); if (current) this.registry.save({ ...current, official_minutes: found });
    }
    this.state.linked = linked; return linked;
  }
  start() {
    if (this.timer || this.closed) return;
    this.load().then(() => this.refresh()).catch(() => {});
    this.timer = setInterval(() => this.refresh().catch(() => {}), this.interval); this.timer.unref();
  }
  view() { return { ...this.state, rows: this.rows.length }; }
  async close() { this.closed = true; clearInterval(this.timer); this.running?.abort(); }
}
