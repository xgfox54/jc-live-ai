import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { priorityFetch, priorityControl, protectedArchive, archiveViewer, requestLimit, laptopPath, RESTORED_MINUTES_ID, MERGED_MINUTES_ID } from '../cloudflare/priority-routing.mjs';
import { handleRequest } from '../cloudflare/worker.mjs';
import { proxyLive } from '../cloudflare/live-proxy.mjs';
import { StandbyPolicy, checkInterval } from '../scripts/standby/standby-policy.mjs';

const origin = 'https://jc-live.unit.workers.dev';
const key = 'a'.repeat(64);
const desktop = (snapshot, body = 'desktop transcript') => ({ fetch: async request => request.url.endsWith('/api/viewer/status?probe=1')
  ? (snapshot instanceof Response ? snapshot : Response.json(snapshot)) : new Response(body) });
const request = path => [path, { headers: new Headers({ Origin: origin }), signal: new AbortController().signal }];

test('desktop recovery takes precedence over an available laptop', async () => {
  const env = { DESKTOP_LIVE: desktop({ streams: [], states: [], engine: 'running' }), JC_LAPTOP_URL: 'http://127.0.0.1:1', JC_LAPTOP_SECRET: key };
  const response = await priorityFetch(...request('/api/viewer/segments'), env, origin);
  assert.equal(await response.text(), 'desktop transcript');
  assert.equal(response.headers.get('X-JC-Active-Processor'), 'desktop');
});

test('desktop outage or a stopped desktop engine serves the authenticated laptop', async t => {
  const seen = [];
  const server = createServer((req, res) => { seen.push(req.headers['x-jc-laptop-key']); res.writeHead(req.headers['x-jc-laptop-key'] === key ? 200 : 403); res.end('laptop transcript'); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => server.close());
  const laptop = { JC_LAPTOP_URL: 'http://127.0.0.1:' + server.address().port, JC_LAPTOP_SECRET: key };
  for (const DESKTOP_LIVE of [desktop(new Response(null, { status: 503 })), { fetch: async () => { throw new TypeError('connection refused'); } },
    desktop({ streams: [], states: [], engine: 'stopped' })]) {
    const response = await priorityFetch(...request('/api/viewer/segments'), { ...laptop, DESKTOP_LIVE }, origin);
    assert.equal(response.status, 200); assert.equal(await response.text(), 'laptop transcript');
    assert.equal(response.headers.get('X-JC-Active-Processor'), 'laptop');
  }
  assert.deepEqual(seen, [key, key, key]);
});

test('unknown desktop status or a missing laptop gives viewers 503 instead of a guess', async () => {
  const env = { JC_ALLOWED_ORIGINS: JSON.stringify([origin]) };
  assert.equal(await priorityFetch(...request('/api/viewer/status'), { DESKTOP_LIVE: desktop(new Response('not json')) }, origin), null);
  assert.equal(await priorityFetch(...request('/api/viewer/status'), { DESKTOP_LIVE: desktop(new Response(null, { status: 503 })) }, origin), null);
  const response = await proxyLive(new Request(origin + '/api/viewer/status'), { ...env, DESKTOP_LIVE: desktop(new Response(null, { status: 404 })) });
  assert.equal(response.status, 503);
});

test('only laptop event streams reconnect periodically; desktop streams stay open', () => {
  assert.equal(requestLimit('/api/viewer/events', true), null);
  assert.equal(requestLimit('/api/viewer/events', false), 30000);
  assert.equal(requestLimit('/api/viewer/snapshot', true), 15000);
  assert.equal(requestLimit('/api/viewer/segments', false), 15000);
});

test('standby requires sustained confirmed silence; once active only a confirmed desktop ends the laptop work', () => {
  const policy = new StandbyPolicy();
  assert.equal(policy.observe(false, 0), false);
  assert.equal(policy.observe(false, 59999), false);
  assert.equal(policy.observe(false, 60000), true);
  assert.equal(policy.observe(true, 60001), false);
  assert.equal(policy.observe(false, 60002), false);
  // An unknown check before activation restarts the silence count
  assert.equal(policy.observe(null, 70000), false);
  assert.equal(policy.observe(false, 80000), false);
  assert.equal(policy.observe(false, 140000), true);
  // While active, unknown checks (Worker or network down, clocks apart) keep the laptop working
  assert.equal(policy.observe(null, 140003), true);
  assert.equal(policy.observe(false, 140004), true);
  assert.equal(policy.observe(null, 200000), true);
  assert.equal(policy.observe(true, 200001), false);
  assert.equal(policy.observe(false, 200002), false);
});

const gateway = kind => ({ fetch: async request => {
  assert.equal(new URL(request.url).pathname, '/api/standby/ping'); assert.equal(request.headers.get('X-JC-Laptop-Key'), key);
  if (kind === 'ok') return Response.json({ gateway: 'jc-live-standby', version: 2, leased: false });
  if (kind === 'legacy') return new Response(null, { status: 404 });
  if (kind === 'error') throw new TypeError('connection refused');
  return new Response('<html>tunnel error</html>', { status: 530, headers: { 'Content-Type': 'text/html' } });
} });

test('failover control echoes the nonce and reports whether the Worker reaches the laptop gateway', async () => {
  const nonce = 'b'.repeat(32);
  for (const [kind, expected] of [['ok', 'ok'], ['legacy', 'legacy'], ['tunnel', 'unreachable'], ['error', 'unreachable']]) {
    const env = { JC_LAPTOP_SECRET: key, DESKTOP_LIVE: desktop({ engine: 'running' }), LAPTOP_LIVE: gateway(kind) };
    const body = await (await priorityControl(new Request(origin + '/api/failover', { headers: { 'X-JC-Laptop-Key': key, 'X-JC-Nonce': nonce } }), env)).json();
    assert.equal(body.nonce, nonce); assert.equal(body.laptop_path, expected); assert.equal(body.desktop_ready, true);
  }
  const body = await (await priorityControl(new Request(origin + '/api/failover', { headers: { 'X-JC-Laptop-Key': key, 'X-JC-Nonce': 'not-hex' } }),
    { JC_LAPTOP_SECRET: key, DESKTOP_LIVE: desktop({ engine: 'running' }) })).json();
  assert.equal(body.nonce, undefined); assert.equal(body.laptop_path, 'unconfigured');
  assert.deepEqual(await laptopPath({ LAPTOP_LIVE: gateway('ok') }), { state: 'unconfigured' });
});

test('viewers reach the laptop through its VPC binding when one is bound', async () => {
  const seen = [];
  const LAPTOP_LIVE = { fetch: async request => { seen.push([new URL(request.url).host, request.headers.get('X-JC-Laptop-Key')]); return new Response('laptop over vpc'); } };
  const response = await priorityFetch(...request('/api/viewer/segments'), { DESKTOP_LIVE: desktop({ engine: 'stopped' }), LAPTOP_LIVE,
    JC_LAPTOP_URL: 'http://127.0.0.1:1', JC_LAPTOP_SECRET: key }, origin);
  assert.equal(await response.text(), 'laptop over vpc'); assert.equal(response.headers.get('X-JC-Active-Processor'), 'laptop');
  assert.deepEqual(seen, [['127.0.0.1:4321', key]]);
});

test('the desktop standby check needs the publication key and reports the laptop path and usage', async () => {
  const sync = 'c'.repeat(64);
  const env = { JC_SYNC_SECRET: sync, JC_LAPTOP_SECRET: key, LAPTOP_LIVE: gateway('ok') };
  assert.equal((await handleRequest(new Request(origin + '/api/standby-health'), env)).status, 403);
  assert.equal((await handleRequest(new Request(origin + '/api/standby-health', { headers: { 'X-JC-Desktop-Key': key } }), env)).status, 403);
  const body = await (await handleRequest(new Request(origin + '/api/standby-health', { headers: { 'X-JC-Desktop-Key': sync } }), env)).json();
  assert.equal(body.laptop.state, 'ok'); assert.equal(body.laptop.leased, false); assert.equal(body.usage.limit, 100000);
});

test('public reads over the per-address limit get 429 while keyed routes are not limited', async () => {
  const blocked = { limit: async ({ key: client }) => { assert.equal(client, '203.0.113.1'); return { success: false }; } };
  const env = { JC_ALLOWED_ORIGINS: JSON.stringify([origin]), API_LIMIT: blocked, EVENTS_LIMIT: blocked, JC_LAPTOP_SECRET: key,
    DESKTOP_LIVE: desktop({ engine: 'running' }) };
  const response = await handleRequest(new Request(origin + '/api/viewer/snapshot', { headers: { Origin: origin, 'CF-Connecting-IP': '203.0.113.1' } }), env);
  assert.equal(response.status, 429); assert.equal(response.headers.get('Retry-After'), '10');
  assert.equal((await handleRequest(new Request(origin + '/api/failover', { headers: { 'X-JC-Laptop-Key': key } }), env)).status, 200);
});

test('standby checks the desktop every minute and every 15 seconds once it stops answering or while the laptop transcribes', () => {
  assert.equal(checkInterval(false, true), 60000);
  assert.equal(checkInterval(false, null), 60000);
  assert.equal(checkInterval(false, false), 15000);
  assert.equal(checkInterval(true, true), 15000);
});

test('failover control and handoff routes require their keys and never reach viewers without them', async () => {
  const env = { JC_LAPTOP_SECRET: key, DESKTOP_LIVE: desktop({ engine: 'running' }) };
  assert.equal((await priorityControl(new Request(origin + '/api/failover'), env)).status, 403);
  assert.equal((await priorityControl(new Request(origin + '/api/failover', { method: 'POST', headers: { 'X-JC-Laptop-Key': key } }), env)).status, 403);
  const control = await priorityControl(new Request(origin + '/api/failover', { headers: { 'X-JC-Laptop-Key': key } }), env);
  assert.equal(control.status, 200); assert.equal((await control.json()).desktop_ready, true);
  assert.equal((await handleRequest(new Request(origin + '/api/failover'), env)).status, 403);
  assert.equal((await handleRequest(new Request(origin + '/api/handoff?video=abcdefghijk'), env)).status, 403);
});

test('returning desktop cannot overwrite restored transcript or remove its index', async () => {
  const id = RESTORED_MINUTES_ID;
  let writes = 0;
  const store = protectedArchive({ read: async path => ({ value: path === 'site.json'
    ? { minutes_index: [{ id, segment_count: 886 }] } : { document: { transcript: [{ segment_id: 'restored' }] } } }), write: async () => { writes++; } });
  await assert.rejects(store.write('minutes/' + id + '.json', { document: { transcript: [] } }, 'etag'), /reconciled/);
  const viewer = archiveViewer({ read: async path => ({ etag: '1', value: path === 'site.json'
    ? { minutes_index: [{ id: 'new', scheduled_at: '2026-11-12' }] } : { document: { id, scheduled_at: '2026-11-11', segment_count: 886 } } }) }, doc => doc);
  assert.deepEqual((await viewer.read('site.json')).value.minutes_index.map(x => x.id), ['new', id]);
  assert.equal(writes, 0);
  await store.write('minutes/' + id + '.json', { document: { transcript: [{ segment_id: 'restored' }], digest: { topics: [{}] }, timeline: [{}] } }, 'etag');
  await store.write('minutes/' + 'c'.repeat(64) + '.json', { document: { transcript: [] } }, 'etag');
  assert.equal(writes, 2);
});

test('the merged desktop record replaces the restored entry once it holds the recovered rows', async () => {
  const restored = { document: { id: RESTORED_MINUTES_ID, scheduled_at: '2026-11-11', segment_count: 886 } };
  const viewer = sessions => archiveViewer({ read: async path => ({ etag: '1', value: path === 'site.json'
    ? { minutes_index: [{ id: MERGED_MINUTES_ID, scheduled_at: '2026-11-11 10:00', session_count: sessions }] } : restored }) }, doc => doc);
  assert.deepEqual((await viewer(2).read('site.json')).value.minutes_index.map(x => x.id), [MERGED_MINUTES_ID, RESTORED_MINUTES_ID]);
  assert.deepEqual((await viewer(3).read('site.json')).value.minutes_index.map(x => x.id), [MERGED_MINUTES_ID]);
  assert.equal((await viewer(3).read('minutes/' + RESTORED_MINUTES_ID + '.json')).value, restored);
});

test('the desktop is asked together with its status check, and the request is cancelled when the desktop may not answer', async () => {
  // Given a desktop whose status check answers only after the viewer's request has reached the desktop
  let reached; const requestReached = new Promise(resolve => { reached = resolve; });
  const DESKTOP_LIVE = { fetch: async request => {
    if (!request.url.endsWith('/api/viewer/status?probe=1')) { reached(); return new Response('desktop transcript'); }
    await Promise.race([requestReached, new Promise((resolve, reject) => setTimeout(() => reject(new TypeError('status check waited alone')), 2000))]);
    return Response.json({ engine: 'running' });
  } };
  // When a viewer asks for the record
  const response = await priorityFetch(...request('/api/viewer/segments'), { DESKTOP_LIVE }, origin);
  // Then the desktop answers, because both requests were in flight together
  assert.equal(await response?.text(), 'desktop transcript');
  assert.equal(response.headers.get('X-JC-Active-Processor'), 'desktop');
  // A stopped desktop engine without a laptop gives no answer, and the request sent to the desktop is cancelled
  const signals = [];
  const stopped = { fetch: async request => request.url.endsWith('/api/viewer/status?probe=1')
    ? Response.json({ engine: 'stopped' }) : (signals.push(request.signal), new Response('desktop transcript')) };
  assert.equal(await priorityFetch(...request('/api/viewer/segments'), { DESKTOP_LIVE: stopped }, origin), null);
  assert.equal(signals.length, 1); assert.equal(signals[0].aborted, true);
});
