import { timingSafeEqual } from 'node:crypto';
import { syncRequest, viewerRequest } from '../web/lib/http-core.mjs';
import { CloudError, minutesSummary } from '../web/lib/model.mjs';
import { D1Store } from './d1-store.mjs';
import { proxyLive } from './live-proxy.mjs';
import { priorityControl, standbyHealth, protectedArchive, archiveViewer, laptopArchive } from './priority-routing.mjs';
import { handoffRequest } from './handoff.mjs';
import { countRequest } from './usage.mjs';

const stores = new WeakMap();
const securityHeaders = {
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  'Cache-Control': 'no-store',
};
const error = (message, status, extra = {}) => Response.json({ error: message }, { status, headers: { ...securityHeaders, ...extra } });
// The standby laptop's publication key (secret JC_LAPTOP_SYNC_SECRET). Requests with it are stored under laptop/.
export function laptopPublisher(request, env) {
  const secret = env.JC_LAPTOP_SYNC_SECRET;
  if (!/^[a-f0-9]{64}$/.test(secret ?? '') || secret === env.JC_SYNC_SECRET) return false;
  const received = Buffer.from(request.headers.get('authorization') ?? ''); const expected = Buffer.from('Bearer ' + secret);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export function archiveOnly(value) {
  if (!value.publication) throw new CloudError(400, 'Publication protocol required', 'invalid');
  if (value.kind === 'minutes') {
    if (value.document.status !== 'draft') throw new CloudError(400, 'Only ended meeting archives are accepted', 'invalid');
  } else if (['streams', 'segments', 'live_segments', 'live_pending', 'states', 'health', 'gaps'].some(key => value.snapshot[key]?.length)
    || value.snapshot.event_id !== 0 || value.snapshot.schedule
    || value.minutes_index.some(item => item.status !== 'draft'))
    throw new CloudError(400, 'Live data must remain on desktop', 'invalid');
}

// Public reads per client address and Cloudflare location (Workers rate limiting bindings API_LIMIT and EVENTS_LIMIT,
// cloudflare/wrangler.example.json). A viewer makes a few requests a minute; the limits stop a looping page or a script from
// holding the desktop's event slots (2026-11-23: a page bug sent 8,897 record requests in 15 seconds). A blocked request still
// counts as a Worker request, so the daily limit itself is protected only by the page's growing retry delays.
async function overLimit(request, env, pathname) {
  const limiter = pathname === '/api/viewer/events' ? env.EVENTS_LIMIT : env.API_LIMIT;
  if (typeof limiter?.limit !== 'function') return false;
  try { return !(await limiter.limit({ key: request.headers.get('cf-connecting-ip') ?? 'unknown' })).success; }
  catch { return false; }
}

export async function handleRequest(request, env, ctx) {
  countRequest(env, ctx);
  const url = new URL(request.url);
  if (url.pathname.length > 2048 || url.search.length > 2048) return error('Request too long', 414);
  if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
  // Laptop standby control, shared transcription progress and the desktop's standby check; each requires its own key.
  if (url.pathname === '/api/failover') return priorityControl(request, env);
  if (url.pathname === '/api/handoff') return handoffRequest(request, env);
  if (url.pathname === '/api/standby-health') return standbyHealth(request, env);
  if (url.pathname !== '/api/sync' && await overLimit(request, env, url.pathname))
    return error('요청이 많아 잠시 뒤 다시 연결합니다.', 429, { 'Retry-After': '10' });
  const live = await proxyLive(request, env);
  if (live) return live;
  const sync = url.pathname === '/api/sync';
  const route = url.pathname.replace(/^\/api\/viewer\/?/, '');
  const minutes = url.pathname.startsWith('/api/viewer/') && /^(?:minutes\/?|minutes\/[a-f0-9]{64}(?:\.(?:md|json))?)$/.test(route);
  if (!sync && !minutes) return error('Route not found', 404);
  if (url.search || request.headers.has('cookie')) return error('Request rejected', 400);
  if (!env.DB || !/^[a-f0-9]{64}$/.test(env.JC_SYNC_SECRET ?? '')
    || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(env.JC_PUBLISHER_ID ?? ''))
    return error('Archive service is not configured', 503);
  // One wrapper pair per database keeps the viewer model cache, which is keyed by the storage object.
  if (!stores.has(env.DB)) {
    const store = new D1Store(env.DB);
    stores.set(env.DB, { sync: protectedArchive(store), laptop: laptopArchive(store), viewer: archiveViewer(store, minutesSummary) });
  }
  const storage = stores.get(env.DB);
  // The laptop's documents have their own publisher identity; ownership and revisions are still checked per document.
  const response = !sync ? await viewerRequest(request, { storage: storage.viewer })
    : laptopPublisher(request, env) ? await syncRequest(request, { storage: storage.laptop, secret: env.JC_LAPTOP_SYNC_SECRET, validate: archiveOnly })
      : await syncRequest(request, { storage: storage.sync, secret: env.JC_SYNC_SECRET, publisherId: env.JC_PUBLISHER_ID, validate: archiveOnly });
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(securityHeaders)) if (!headers.has(key)) headers.set(key, value);
  headers.delete('Vercel-CDN-Cache-Control');
  return new Response(response.body, { status: response.status, headers, encodeBody: 'manual' });
}

export default { fetch: handleRequest };
