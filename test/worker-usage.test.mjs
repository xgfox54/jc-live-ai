import test from 'node:test';
import assert from 'node:assert/strict';
import { countRequest, usageToday, resetUsageForTest, DAILY_LIMIT } from '../cloudflare/usage.mjs';

function fakeD1() {
  const rows = new Map(); const writes = [];
  const statement = sql => ({ sql, values: [], bind(...values) { this.values = values; return this; },
    async first() { const row = rows.get(this.values[0]); return row ? { ...row } : null; } });
  return { rows, writes, prepare: statement, async batch(statements) {
    for (const item of statements) if (item.sql.startsWith('INSERT')) {
      const [day, count, at] = item.values; writes.push(count);
      rows.set(day, { requests: (rows.get(day)?.requests ?? 0) + count, updated_ms: at });
    }
  } };
}

test('Worker requests are counted per UTC day with about one write per 200 requests', async () => {
  resetUsageForTest();
  const db = fakeD1(); const pending = []; const ctx = { waitUntil: promise => pending.push(promise) };
  const start = Date.parse('2026-12-23T01:00:00Z');
  for (let n = 0; n < 450; n++) countRequest({ DB: db }, ctx, start + n);
  await Promise.all(pending);
  assert.deepEqual(db.writes, [1, 200, 200]);
  assert.deepEqual(await usageToday({ DB: db }, start + 500), { day: '2026-12-23', requests: 450, updated_ms: start + 400, limit: DAILY_LIMIT });
  // The first request of the next UTC day writes what was left of the previous day
  countRequest({ DB: db }, ctx, Date.parse('2026-12-24T00:00:01Z'));
  await Promise.all(pending);
  assert.equal(db.rows.get('2026-12-23').requests, 450);
  assert.equal((await usageToday({ DB: db }, Date.parse('2026-12-24T00:00:02Z'))).requests, 1);
  // Without a context (tests, local runs) nothing is counted
  resetUsageForTest(); countRequest({ DB: db }, undefined);
  assert.equal((await usageToday({}, Date.parse('2026-12-24T00:00:02Z'))).requests, 0);
});
