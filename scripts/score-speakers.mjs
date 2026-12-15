// Usage: node scripts/score-speakers.mjs <live.sqlite> <gold directory>. Read-only.
// Scores JC-LIVE post-meeting speaker names against gold labels built from the official minutes.
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
export function score(gold, assignments) {
  const s = { rows: 0, single: 0, mixed: 0, named: 0, correct: 0, wrong: 0, mixedNamed: 0, mixedDominant: 0, wrongPairs: {} };
  for (const r of gold.rows) {
    if (r.label === 'unmatched') continue;
    s.rows++; const got = assignments?.[r.segment_id]?.name ?? null;
    if (r.label === 'single') {
      s.single++; if (!got) continue; s.named++;
      if (got === r.name) s.correct++; else { s.wrong++; const k = r.name + '->' + got; s.wrongPairs[k] = (s.wrongPairs[k] ?? 0) + 1; }
    } else { s.mixed++; if (got) { s.mixedNamed++; if (got === r.speakers[0].name) s.mixedDominant++; } }
  }
  s.coverage = s.single ? +(s.named / s.single).toFixed(3) : 0;
  s.precision = s.named ? +(s.correct / s.named).toFixed(3) : 0;
  s.correctShare = s.single ? +(s.correct / s.single).toFixed(3) : 0;
  s.wrongPairs = Object.entries(s.wrongPairs).sort((a, b) => b[1] - a[1]).slice(0, 6);
  return s;
}
if (process.argv[1].replace(/\\/g, '/').endsWith('score-speakers.mjs')) {
  const [dbPath, goldDir] = process.argv.slice(2);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  for (const f of readdirSync(goldDir).filter(f => f.endsWith('.json'))) {
    const gold = JSON.parse(readFileSync(goldDir + '/' + f, 'utf8'));
    const row = db.prepare('SELECT document FROM review_state WHERE id=?').get('final-speakers:' + gold.broadcast_id);
    const fin = row && JSON.parse(row.document);
    console.log(gold.broadcast_id.slice(0, 8), fin?.method, fin?.phase, JSON.stringify(score(gold, fin?.assignments)));
  }
}

