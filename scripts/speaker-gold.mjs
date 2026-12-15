// Usage: node scripts/speaker-gold.mjs <live.sqlite> <output dir> <broadcast id prefix>=<official minutes HTML (EUC-KR)>... Read-only.
// Builds sentence-level speaker gold labels for a JC-LIVE meeting from the council's official minutes (2026-12-15).
// The official minutes name every speaker turn. Our transcript rows are matched to the minutes text by unique 8-character
// shingles kept in order (longest increasing chain), and each row takes the speakers of the minutes text it covers.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const ROLE_WORDS = new Set(['위원장', '위원', '의원', '의장', '부의장', '부위원장']);
export function parseMinutes(html) {
  const body = html.slice(html.indexOf('id="canvas"'));
  const turns = []; const marks = [];
  const re = /<strong>\s*○([\s\S]*?)<\/strong>|<div class='r'>\(([^)]*)\)<\/div>/g;
  let m; let last = null; let lastEnd = 0;
  const clean = s => s.replace(/<br\s*\/?>/g, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/[ \t]+/g, ' ').trim();
  const flush = end => { if (last) last.text = clean(body.slice(lastEnd, end)); };
  while ((m = re.exec(body))) {
    flush(m.index);
    if (m[1] !== undefined) {
      const header = m[1]; const linked = /<a[^>]*>([^<]+)<\/a>/.exec(header)?.[1]?.trim();
      const plain = clean(header);
      const tokens = plain.split(/\s+/).filter(Boolean);
      const name = linked ?? tokens.filter(t => !ROLE_WORDS.has(t) && /^[가-힣]{2,4}$/.test(t)).at(-1) ?? tokens.at(-1);
      const title = tokens.filter(t => t !== name).join(' ');
      const role = /위원|의원|의장/.test(title) && !/전문위원/.test(title) ? 'member' : 'official';
      last = { name, title, role, text: '' }; turns.push(last); lastEnd = m.index + m[0].length;
    } else { last = null; marks.push({ index: turns.length, mark: m[2] }); lastEnd = m.index + m[0].length; }
  }
  flush(body.length);
  return { turns: turns.filter(t => t.text), marks };
}
const norm = s => String(s ?? '').replace(/[^가-힣0-9a-zA-Z]/g, '');
function lis(pairs) {
  const tails = []; const prev = new Array(pairs.length);
  for (let k = 0; k < pairs.length; k++) {
    let lo = 0, hi = tails.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (pairs[tails[mid]][1] < pairs[k][1]) lo = mid + 1; else hi = mid; }
    prev[k] = lo ? tails[lo - 1] : -1; tails[lo] = k;
  }
  const out = []; for (let k = tails.at(-1); k >= 0; k = prev[k]) out.push(pairs[k]);
  return out.reverse();
}
export function alignRows(rows, turns, K = 8) {
  const off = []; const offSpeaker = [];
  turns.forEach((t, i) => { for (const ch of norm(t.text)) { off.push(ch); offSpeaker.push(i); } });
  const offText = off.join('');
  const counts = new Map(); const where = new Map();
  for (let j = 0; j + K <= offText.length; j++) { const g = offText.slice(j, j + K); counts.set(g, (counts.get(g) ?? 0) + 1); where.set(g, j); }
  const ours = []; const ourRow = [];
  rows.forEach((r, i) => { for (const ch of norm(r.text)) { ours.push(ch); ourRow.push(i); } });
  const ourText = ours.join('');
  const ourCounts = new Map();
  for (let i = 0; i + K <= ourText.length; i++) { const g = ourText.slice(i, i + K); ourCounts.set(g, (ourCounts.get(g) ?? 0) + 1); }
  const pairs = [];
  for (let i = 0; i + K <= ourText.length; i++) { const g = ourText.slice(i, i + K); if (counts.get(g) === 1 && ourCounts.get(g) === 1) pairs.push([i, where.get(g)]); }
  const chain = lis(pairs);
  const byRow = new Map();
  for (const [i, j] of chain) { const r = ourRow[i]; if (ourRow[i + K - 1] !== r) continue; (byRow.get(r) ?? byRow.set(r, []).get(r)).push([i, j]); }
  return rows.map((r, idx) => {
    const len = norm(r.text).length; const anchors = byRow.get(idx) ?? [];
    const covered = new Set(); for (const [i] of anchors) for (let c = 0; c < K; c++) covered.add(i + c);
    const coverage = len ? covered.size / len : 0;
    if (!anchors.length) return { ...r, coverage: 0, speakers: [] };
    const from = anchors[0][1]; const to = anchors.at(-1)[1] + K;
    const tally = new Map(); for (let j = from; j < to; j++) { const key = turns[offSpeaker[j]].name; tally.set(key, (tally.get(key) ?? 0) + 1); }
    const total = to - from;
    const roleOf = new Map(turns.map(t => [t.name, t.role]));
    const speakers = [...tally].map(([name, n]) => ({ name, role: roleOf.get(name), share: n / total })).sort((x, y) => y.share - x.share);
    return { ...r, coverage, official_from: from, official_to: to, speakers };
  });
}
export function goldFor(db, broadcastId, minutesHtml) {
  const { turns, marks } = parseMinutes(minutesHtml);
  const sessions = db.prepare('SELECT session_id FROM broadcast_sessions WHERE broadcast_id=?').all(broadcastId).map(r => r.session_id);
  const rows = [];
  for (const s of sessions) {
    const sess = JSON.parse(db.prepare('SELECT document FROM sessions WHERE id=?').get(s).document);
    for (const r of db.prepare('SELECT document FROM segments WHERE session_id=?').all(s).map(x => JSON.parse(x.document)))
      rows.push({ segment_id: r.segment_id, session_id: s, start_ms: r.start_ms, end_ms: r.end_ms, wall_ms: sess.started_ms + r.start_ms,
        text: r.corrected_text ?? r.raw_text ?? '' });
  }
  rows.sort((a, b) => a.wall_ms - b.wall_ms);
  const aligned = alignRows(rows, turns);
  const labelled = aligned.map(r => {
    const top = r.speakers[0];
    const label = r.coverage < 0.3 || !top ? 'unmatched' : top.share >= 0.85 ? 'single' : 'mixed';
    return { segment_id: r.segment_id, session_id: r.session_id, start_ms: r.start_ms, end_ms: r.end_ms, wall_ms: r.wall_ms,
      coverage: Math.round(r.coverage * 100) / 100, label, name: label === 'single' ? top.name : null, role: label === 'single' ? top.role : null,
      speakers: r.speakers.map(s => ({ name: s.name, role: s.role, share: Math.round(s.share * 100) / 100 })) };
  });
  const people = [...new Map(turns.map(t => [t.name, { name: t.name, role: t.role, title: t.title }])).values()];
  return { broadcast_id: broadcastId, source: 'official-minutes', turns: turns.length, people, marks, rows: labelled };
}
if (import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  const [dbPath, outDir, ...pairsArg] = process.argv.slice(2);
  const db = new DatabaseSync(dbPath, { readOnly: true }); mkdirSync(outDir, { recursive: true });
  for (const pair of pairsArg) {
    const [id, file] = pair.split('=');
    const full = db.prepare("SELECT id FROM broadcasts WHERE id LIKE ?").get(id + '%').id;
    const gold = goldFor(db, full, new TextDecoder('euc-kr').decode(readFileSync(file)));
    const n = l => gold.rows.filter(r => r.label === l).length;
    console.log(id, 'turns', gold.turns, 'people', gold.people.length, 'rows', gold.rows.length, 'single', n('single'), 'mixed', n('mixed'), 'unmatched', n('unmatched'));
    writeFileSync(outDir + '/' + full + '.json', JSON.stringify(gold));
  }
}

