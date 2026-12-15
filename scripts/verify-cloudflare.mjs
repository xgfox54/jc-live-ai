import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { publicMinutes, minutesPage } from '../web/lib/model.mjs';
import { Store } from '../src/store.mjs';
import { BroadcastRegistry } from '../src/broadcast-registry.mjs';
import { viewerMinutes } from '../src/viewer-minutes.mjs';
import { CLOUDFLARE_SITE, VERCEL_SITE } from '../src/sites.mjs';
import { CHANNEL_IDS } from '../public/committees.mjs';

const origin = CLOUDFLARE_SITE, vercel = VERCEL_SITE;
const report = { checked_at: new Date().toISOString(), origin, checks: [], archives: [], sse: [] };
function check(name, passed, detail = {}) { report.checks.push({ name, passed, ...detail }); if (!passed) process.exitCode = 1; }
const get = (path, options) => fetch(origin + path, { redirect: 'manual', signal: AbortSignal.timeout(20000), ...options });
const hash = text => createHash('sha256').update(text).digest('hex');
const config = JSON.parse(readFileSync('config.local.json', 'utf8'));
const db = new DatabaseSync(config.database, { readOnly: true });
const key = hash(origin + '/api/sync');
const local = db.prepare('SELECT id,document FROM cloud_publications WHERE endpoint=?').all(key)
  .filter(row => row.id !== 'site').map(row => ({ id: row.id, ...JSON.parse(row.document) }));
db.close();
const reader = new Store(config.database, { readOnly: true });
const registry = new BroadcastRegistry(reader);
try {
  for (const path of ['/', '/minutes', '/logo-jc-live.png', '/Pretendard-SemiBold.woff2']) {
    const response = await get(path); check('public asset ' + path, response.status === 200 && response.headers.get('x-frame-options') === 'DENY');
    await response.arrayBuffer();
  }
  const transport = await (await get('/live-transport.json')).json();
  check('desktop transport', transport.mode === 'desktop' && transport.origin === origin && transport.recovery_interval_ms === 120000);
  const list = await (await get('/api/viewer/minutes')).json();
  // The Worker lists the desktop archives and adds the meetings only the standby laptop published (laptop/site.json,
  // 2026-12-10). Every desktop archive must be listed; any other entry must open and be a meeting the desktop has no
  // recording of, so a stale or withdrawn desktop entry still fails.
  const desktopIds = new Set(local.map(row => row.id));
  const laptopOnly = list.items.filter(item => !desktopIds.has(item.id));
  check('archive index', local.every(row => list.items.some(item => item.id === row.id)) && list.items.every(item => item.status === 'draft'),
    { count: list.items.length, desktop: local.length, laptop: laptopOnly.length });
  for (const item of laptopOnly) {
    const response = await get('/api/viewer/minutes/' + item.id, { signal: AbortSignal.timeout(120000) });
    const document = response.status === 200 ? await response.json() : (await response.arrayBuffer(), null);
    const passed = document?.id === item.id && document?.status === 'draft' && registry.sessions(item.id).length === 0;
    report.archives.push({ id: item.id, passed, publisher: 'laptop', segments: document?.segment_count ?? null });
    check('laptop archive ' + item.id.slice(0, 12), passed);
  }
  for (const row of local) {
    // Whole documents reached 650 KB compressed, and at the 40 KB/s measured from the desktop on 2026-11-14 one took 16 seconds.
    // The page copy (minutesPage, 2026-11-16) is about a third of that.
    const response = await get('/api/viewer/minutes/' + row.id, { signal: AbortSignal.timeout(120000) }); const document = await response.json();
    const actual = hash(JSON.stringify(document)), expected = hash(JSON.stringify(minutesPage(publicMinutes(viewerMinutes(registry, row.id)))));
    const passed = response.status === 200 && actual === expected;
    report.archives.push({ id: row.id, passed, sha256: actual, segments: document.segment_count });
    check('archive ' + row.id.slice(0, 12), passed);
  }
  // A browser keeps the page copy and asks again with its tag; an unchanged copy is confirmed with 304 and no body.
  if (local[0]) {
    const first = await get('/api/viewer/minutes/' + local[0].id, { signal: AbortSignal.timeout(120000) }); await first.arrayBuffer(); const tag = first.headers.get('etag') ?? '';
    const again = await get('/api/viewer/minutes/' + local[0].id, { headers: { 'If-None-Match': tag } });
    check('conditional minutes', first.headers.get('cache-control') === 'no-cache' && /^"page1-/.test(tag) && again.status === 304);
  }
  for (const path of ['/admin.html', '/data/access.secret', '/api/admin/settings', '/api/viewer/../../data/live.sqlite'])
    check('blocked route ' + path, (await get(path)).status === 404);
  check('unauthorized publication', (await get('/api/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status === 401);
  check('foreign origin', (await get('/api/viewer/snapshot', { headers: { Origin: 'https://foreign.test' } })).status === 403);
  const snapshotResponse = await get('/api/viewer/snapshot?text_streams=', { headers: { Origin: vercel } });
  const snapshot = await snapshotResponse.json(); const etag = snapshotResponse.headers.get('etag');
  // Every committee channel (14 since the plenary channel, 2026-12-10), taken from the list the viewer itself uses.
  const channels = snapshot.streams.map(stream => stream.stream_id);
  check('desktop snapshot across Vercel origin', snapshotResponse.status === 200 && channels.length === CHANNEL_IDS.length
    && CHANNEL_IDS.every(id => channels.includes(id)) && snapshotResponse.headers.get('access-control-allow-origin') === vercel, { channels: channels.length });
  const cached = await get('/api/viewer/snapshot?text_streams=', { headers: { Origin: vercel, 'If-None-Match': etag } });
  check('conditional snapshot', cached.status === 304);
  const preflight = await get('/api/viewer/snapshot', { method: 'OPTIONS', headers: { Origin: vercel,
    'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'If-None-Match' } });
  check('conditional CORS preflight', preflight.status === 204);
  for (const from of [origin, vercel]) {
    const controller = new AbortController(); const started = performance.now(); const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await get('/api/viewer/events?after=' + snapshot.event_id + '&streams=ch0', { headers: { Origin: from }, signal: controller.signal });
      const reader = response.body.getReader(); let text = '';
      while (!text.includes('"kind":"delivery-health"')) {
        const part = await reader.read(); if (part.done) break; text += new TextDecoder().decode(part.value);
        if (text.length > 100000) throw new Error('SSE verification exceeded expected size');
      }
      await reader.cancel();
      const passed = response.status === 200 && text.includes('"kind":"delivery-health"');
      report.sse.push({ origin: from, passed, health_received_ms: Math.round(performance.now() - started) });
      check('desktop SSE ' + from, passed);
    } catch { check('desktop SSE ' + from, false); } finally { clearTimeout(timer); controller.abort(); }
  }
} catch (error) {
  check('verification completed', false, { error: error.name });
} finally {
  reader.close();
  report.passed = report.checks.every(item => item.passed);
  mkdirSync('reports/cloudflare', { recursive: true });
  writeFileSync('reports/cloudflare/production-verification.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, archives: report.archives.length, sse: report.sse }));
}
