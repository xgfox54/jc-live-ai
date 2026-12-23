import { timingSafeEqual } from 'node:crypto';
import { usageToday } from './usage.mjs';

// Desktop transcription has priority. The standby laptop serves viewers only while the desktop viewer listener
// does not answer, and it polls /api/failover to decide when to start (docs/LAPTOP-STANDBY.md).
const DESKTOP = 'http://127.0.0.1:4321';
// The laptop gateway is reached through the laptop's own named tunnel and VPC service (binding LAPTOP_LIVE, 2026-12-23).
// The quick tunnel address in JC_LAPTOP_URL changed 33 times between 2026-11-17 and 12-22 and needed a Cloudflare API token
// on the laptop to follow it; it is used only while LAPTOP_LIVE is not bound.
const LAPTOP = 'http://127.0.0.1:4321';
export const laptopConfigured = env => Boolean(env.LAPTOP_LIVE || env.JC_LAPTOP_URL);
function laptopFetch(env, path, init) {
  if (env.LAPTOP_LIVE) return env.LAPTOP_LIVE.fetch(new Request(LAPTOP + path, init));
  return fetch(new Request(env.JC_LAPTOP_URL + path, init));
}
// The 2026-11-11 plenary was recovered on the laptop from the official replay while the desktop was off.
// The desktop held only the part recorded before its power loss, so it must not replace the recovered
// archive or drop it from the minutes index.
export const RESTORED_MINUTES_ID = '1c7625ca6efb9f66ec5b3c96147fc13df66ff3b9832467a1c988cb36ad165695';
// On 2026-11-13 the recovered rows after the power loss became the third session of the desktop record of the same
// meeting. Once that record is published it covers the whole meeting and the recovered entry leaves the index;
// the recovered archive stays readable at its own address.
export const MERGED_MINUTES_ID = 'a6713355fc47281273206740e80a3c57d0ed1be338d13377e33250d456197f7b';
const validKey = (received, expected) => /^[a-f0-9]{64}$/.test(received ?? '') && typeof expected === 'string'
  && expected.length === 64 && timingSafeEqual(Buffer.from(received), Buffer.from(expected));

// true: the desktop engine answers. false: the desktop is unreachable or its engine is stopped. null: unknown.
// The check reads the status answer (about 1 ms on the desktop). The all-channel snapshot it read before took about 210 ms
// to build whenever its 1-second cache had expired (2026-11-21), and every viewer request waited for it.
async function desktopAvailable(env, origin) {
  if (!env.DESKTOP_LIVE) return null;
  try {
    const response = await env.DESKTOP_LIVE.fetch(new Request(DESKTOP + '/api/viewer/status?probe=1', {
      headers: { Origin: origin }, signal: AbortSignal.timeout(4000), redirect: 'manual' }));
    if (!response.ok) { await response.body?.cancel(); return response.status >= 500 ? false : null; }
    const data = await response.json();
    return data?.engine === 'running' ? true : data?.engine === 'stopped' ? false : null;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return error instanceof SyntaxError ? null : false;
  }
}

// Whether the Worker reaches the laptop gateway: ok (the gateway answered its ping), legacy (an older gateway answered without
// the ping route), unreachable (no answer or a Cloudflare error) or unconfigured.
export async function laptopPath(env) {
  if (!laptopConfigured(env) || !/^[a-f0-9]{64}$/.test(env.JC_LAPTOP_SECRET ?? '')) return { state: 'unconfigured' };
  try {
    const response = await laptopFetch(env, '/api/standby/ping', { headers: { 'X-JC-Laptop-Key': env.JC_LAPTOP_SECRET },
      signal: AbortSignal.timeout(5000), redirect: 'manual' });
    if (response.status === 200) {
      const data = await response.json().catch(() => null);
      if (data?.gateway === 'jc-live-standby') return { state: 'ok', leased: data.leased === true, version: data.version ?? null };
      return { state: 'unreachable', status: 200 };
    }
    await response.body?.cancel();
    return [403, 404, 503].includes(response.status) && !response.headers.get('content-type')?.includes('text/html')
      ? { state: 'legacy', status: response.status } : { state: 'unreachable', status: response.status };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { state: 'unreachable', error: error.name };
  }
}

// Read by the laptop standby controller with the laptop key; it never reaches viewers.
// The answer echoes the controller's nonce, so the controller knows it is fresh without comparing clocks, and reports whether
// this Worker reaches the laptop gateway, so a broken path is found before the desktop stops.
export async function priorityControl(request, env) {
  if (request.method !== 'GET' || !validKey(request.headers.get('X-JC-Laptop-Key'), env.JC_LAPTOP_SECRET))
    return new Response(null, { status: 403 });
  const nonce = request.headers.get('X-JC-Nonce');
  const [desktop, laptop] = await Promise.all([desktopAvailable(env, new URL(request.url).origin), laptopPath(env)]);
  return Response.json({ desktop_ready: desktop, checked_ms: Date.now(), ...(/^[a-f0-9]{32}$/.test(nonce ?? '') ? { nonce } : {}),
    laptop_path: laptop.state, poll_ms: 15000, silence_ms: 60000 }, { headers: { 'Cache-Control': 'no-store' } });
}

// Read by the desktop's operations alerts (src/ops-alerts.mjs) with the desktop publication key every five minutes: the
// laptop path and the approximate requests of this UTC day (cloudflare/usage.mjs). It never reaches viewers.
export async function standbyHealth(request, env) {
  if (request.method !== 'GET' || !validKey(request.headers.get('X-JC-Desktop-Key'), env.JC_SYNC_SECRET))
    return new Response(null, { status: 403 });
  const [laptop, usage] = await Promise.all([laptopPath(env), usageToday(env)]);
  return Response.json({ laptop, usage, checked_ms: Date.now() }, { headers: { 'Cache-Control': 'no-store' } });
}

// Event streams served by the laptop end after 30 seconds so a recovered desktop takes those viewers back.
// Desktop streams stay open: reconnecting every viewer each 30 seconds would multiply Worker requests.
export function requestLimit(pathname, desktop) {
  return pathname.endsWith('/events') ? (desktop ? null : 30000) : 15000;
}

// Returns null when neither processor can answer. The desktop is asked together with its status check, so a viewer waits for
// one desktop round trip instead of two: on 2026-11-21 requests from Korea ran in Los Angeles, and each round trip to the
// Seoul tunnel crossed the Pacific (a 24-byte status answer took about 1 second). When the check sends the viewer to the
// laptop or finds no processor, the desktop request is cancelled.
export async function priorityFetch(path, { headers, signal }, env, origin) {
  const init = (desktop, cancel) => {
    const upstreamHeaders = new Headers(headers);
    upstreamHeaders.delete('X-JC-Laptop-Key');
    if (!desktop) upstreamHeaders.set('X-JC-Laptop-Key', env.JC_LAPTOP_SECRET);
    const limit = requestLimit(new URL(path, DESKTOP).pathname, desktop);
    const signals = [signal, cancel, limit === null ? null : AbortSignal.timeout(limit)].filter(Boolean);
    return { headers: upstreamHeaders, signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0], redirect: 'manual' };
  };
  const cancel = new AbortController();
  const desktopCall = env.DESKTOP_LIVE ? env.DESKTOP_LIVE.fetch(new Request(DESKTOP + path, init(true, cancel.signal))) : null;
  desktopCall?.catch(() => {}); // a cancelled call must not report an unhandled rejection
  const desktop = await desktopAvailable(env, origin);
  if (desktop) return relay(await desktopCall, 'desktop');
  cancel.abort();
  if (desktop === null || !laptopConfigured(env)) return null;
  return relay(await laptopFetch(env, path, init(false)), 'laptop');
}
function relay(response, processor) {
  const output = new Headers(response.headers);
  output.set('X-JC-Active-Processor', processor);
  return new Response(response.body, { status: response.status, headers: output });
}

// A replacement of the restored archive is accepted only when it keeps every recovered segment together
// with the recovered summary. Other meetings are published as before.
export function protectedArchive(storage) {
  return {
    read: path => storage.read(path),
    async write(path, value, etag) {
      if (path === 'minutes/' + RESTORED_MINUTES_ID + '.json') {
        const previous = await storage.read(path);
        if (previous) {
          const ids = new Set(value.document.transcript.map(row => row.segment_id));
          if (previous.value.document.transcript.some(row => !ids.has(row.segment_id))
            || !value.document.digest?.topics?.length || !value.document.timeline?.length) {
            const error = new Error('Recovered archive must be reconciled before replacement');
            error.name = 'PublicationConflict'; throw error;
          }
        }
      }
      return storage.write(path, value, etag);
    }
  };
}

// A standby laptop publishes ended meetings with its own key while the desktop does not answer (2026-12-09: the desktop
// was locked all day and no meeting reached the site). Its documents go under laptop/, so they never overwrite a desktop
// document or advance the desktop's publication revisions.
export function laptopArchive(storage) {
  const own = path => 'laptop/' + path;
  return { read: path => storage.read(own(path)), write: (path, value, etag) => storage.write(own(path), value, etag) };
}
const byDate = (a, b) => String(b.scheduled_at).localeCompare(String(a.scheduled_at));

// The desktop publishes its own minutes index, which does not know the restored meeting; viewers see both
// until the merged desktop record is published. Meetings the laptop published are listed when the desktop index does not
// have them; a desktop document of the same meeting always takes precedence.
export function archiveViewer(storage, summarize) {
  const laptopPath = path => /^minutes\/[a-f0-9]{64}\.json$/.test(path) ? 'laptop/' + path : null;
  // Archives read from the laptop rows, by path and etag, so a page copy built from one is stored next to it.
  const fromLaptop = new Map();
  return {
    async readView(path) {
      const view = await storage.readView(path);
      if (view || !laptopPath(path) || await storage.exists(path)) return view;
      return storage.readView(laptopPath(path));
    },
    saveView: (path, etag, body) => storage.saveView(fromLaptop.get(path) === etag ? laptopPath(path) : path, etag, body),
    async read(path) {
      const row = await storage.read(path);
      if (path !== 'site.json') {
        if (row || !laptopPath(path)) return row;
        const laptop = await storage.read(laptopPath(path));
        if (laptop?.etag) { fromLaptop.delete(path); fromLaptop.set(path, laptop.etag); while (fromLaptop.size > 64) fromLaptop.delete(fromLaptop.keys().next().value); }
        return laptop;
      }
      let merged = row;
      if (row && !row.value.minutes_index.some(item => item.id === MERGED_MINUTES_ID && item.session_count >= 3)) {
        const saved = await storage.read('minutes/' + RESTORED_MINUTES_ID + '.json');
        if (saved) merged = { ...row, etag: row.etag + ':' + saved.etag, value: { ...row.value, minutes_index:
          [summarize(saved.value.document), ...row.value.minutes_index.filter(item => item.id !== RESTORED_MINUTES_ID)].sort(byDate) } };
      }
      const laptop = await storage.read('laptop/site.json');
      if (!Array.isArray(laptop?.value?.minutes_index)) return merged;
      if (!merged) return laptop;
      const known = new Set(merged.value.minutes_index.map(item => item.id));
      const added = laptop.value.minutes_index.filter(item => !known.has(item.id));
      if (!added.length) return merged;
      return { ...merged, etag: merged.etag + ':' + laptop.etag, value: { ...merged.value, minutes_index: [...merged.value.minutes_index, ...added].sort(byDate) } };
    }
  };
}
