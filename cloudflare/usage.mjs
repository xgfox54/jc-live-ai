// Approximate Worker requests of the current UTC day. Workers Free allows 100,000 a day and resets at 00:00 UTC; on 2026-11-25
// the limit was reached at 15:10 and the only warning was Cloudflare's e-mail. Each isolate counts in memory and adds its count
// to D1 at most once a minute or every 200 requests (about one write per 200 requests). The count of an isolate that ends
// before it writes is lost, so the figure is a lower bound, good enough for the 50% and 80% alerts (src/ops-alerts.mjs).
export const DAILY_LIMIT = 100_000;
let pending = 0; let day = ''; let flushedAt = 0; let tableReady = false;
const utcDay = now => new Date(now).toISOString().slice(0, 10);

function flush(env, ctx, forDay, now) {
  const count = pending; pending = 0; flushedAt = now;
  if (!count) return;
  const db = env.DB;
  const statements = [];
  if (!tableReady) statements.push(db.prepare('CREATE TABLE IF NOT EXISTS worker_usage(day TEXT PRIMARY KEY, requests INTEGER NOT NULL, updated_ms INTEGER NOT NULL)'));
  statements.push(db.prepare('INSERT INTO worker_usage VALUES(?,?,?) ON CONFLICT(day) DO UPDATE SET requests=requests+excluded.requests, updated_ms=excluded.updated_ms')
    .bind(forDay, count, now));
  ctx.waitUntil(db.batch(statements).then(() => { tableReady = true; }, () => { if (day === forDay) pending += count; }));
}

export function countRequest(env, ctx, now = Date.now()) {
  if (!env?.DB || typeof ctx?.waitUntil !== 'function') return;
  const today = utcDay(now);
  if (today !== day) { if (pending && day) flush(env, ctx, day, now); day = today; }
  pending++;
  if (pending >= 200 || now - flushedAt >= 60_000) flush(env, ctx, day, now);
}

export async function usageToday(env, now = Date.now()) {
  const today = utcDay(now);
  const local = day === today ? pending : 0;
  if (!env?.DB) return { day: today, requests: local, updated_ms: null, limit: DAILY_LIMIT };
  try {
    const row = await env.DB.prepare('SELECT requests, updated_ms FROM worker_usage WHERE day=?').bind(today).first();
    return { day: today, requests: (row?.requests ?? 0) + local, updated_ms: row?.updated_ms ?? null, limit: DAILY_LIMIT };
  } catch { return { day: today, requests: local, updated_ms: null, limit: DAILY_LIMIT, error: 'unavailable' }; }
}

// For tests: the module keeps one isolate's count.
export function resetUsageForTest() { pending = 0; day = ''; flushedAt = 0; tableReady = false; }
