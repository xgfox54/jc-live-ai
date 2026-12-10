import { timingSafeEqual } from 'node:crypto';

const maxBodyBytes = 2_000_000;
async function readHandoff(request) {
  if (Number(request.headers.get('Content-Length')) > maxBodyBytes) return new Response(null, { status: 413 });
  const decoder = new TextDecoder();
  let bytes = 0, text = '';
  for await (const part of request.body ?? []) {
    bytes += part.byteLength;
    if (bytes > maxBodyBytes) return new Response(null, { status: 413 });
    text += decoder.decode(part, { stream: true });
  }
  try {
    const value = JSON.parse(text + decoder.decode());
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return new Response(null, { status: 400 });
}

// Shared transcription progress for one YouTube video, so another PC resumes where the previous one stopped.
// The desktop authenticates with its publication key, the standby laptop with the laptop key.
export async function handoffRequest(request, env) {
  const key = request.headers.get('X-JC-Handoff-Key') ?? '';
  if (!/^[a-f0-9]{64}$/.test(key) || ![env.JC_SYNC_SECRET, env.JC_LAPTOP_SECRET].some(secret =>
    typeof secret === 'string' && secret.length === 64 && timingSafeEqual(Buffer.from(key), Buffer.from(secret))))
    return new Response(null, { status: 403 });
  const url = new URL(request.url), video = url.searchParams.get('video');
  // A YouTube video ID, or the broadcast ID of a council HLS meeting (rows only: HLS has no shared source clock).
  if (!/^(?:[A-Za-z0-9_-]{11}|[a-f0-9]{64})$/.test(video ?? '')) return new Response(null, { status: 400 });
  const broadcastKey = video.length === 64;
  if (request.method !== 'GET' && request.method !== 'POST') return new Response(null, { status: 405 });
  const data = request.method === 'POST' ? await readHandoff(request) : null;
  if (data instanceof Response) return data;
  const db = env.DB;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS handoff_progress(video TEXT PRIMARY KEY, video_ms REAL NOT NULL, document TEXT NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS handoff_rows(video TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, document TEXT NOT NULL, PRIMARY KEY(video,id))')
  ]);
  const reply = value => Response.json(value, { headers: { 'Cache-Control': 'no-store' } });
  if (request.method === 'GET') {
    const progress = await db.prepare('SELECT document FROM handoff_progress WHERE video=?').bind(video).first();
    const after = url.searchParams.get('after') ?? '';
    const rows = await db.prepare('SELECT id,document FROM handoff_rows WHERE video=? AND id>? ORDER BY id LIMIT 200').bind(video, after).all();
    return reply({ checkpoint: progress ? JSON.parse(progress.document) : null,
      rows: rows.results.map(row => JSON.parse(row.document)), next: rows.results.length === 200 ? rows.results.at(-1).id : null });
  }
  if (data.type === 'rows') {
    if (!Array.isArray(data.rows) || data.rows.length > 100 || data.rows.some(row =>
      !row?.segment || !row.session || row.segment.session_id !== row.session.session_id ||
      typeof row.segment.segment_id !== 'string' || row.segment.segment_id.length > 80 ||
      !Number.isInteger(row.segment.version) || !/^[a-f0-9]{64}$/.test(row.broadcast_id ?? '') || (broadcastKey && row.broadcast_id !== video)))
      return new Response(null, { status: 400 });
    // The desktop sends its position with the last sentences of a round (2026-11-26): one request, one batch for both.
    // The answer names the stored position, so a sender knows that this Worker took it. A position that is not valid is
    // left out and the sentences are still stored; the sender then sends the position alone and gets its 400 there.
    const checkpoint = data.checkpoint === undefined ? null : checkpointOf(data.checkpoint, video);
    const statements = data.rows.map(row => db.prepare(
      'INSERT INTO handoff_rows VALUES(?,?,?,?) ON CONFLICT(video,id) DO UPDATE SET version=excluded.version,document=excluded.document WHERE excluded.version>=handoff_rows.version')
      .bind(video, row.segment.segment_id, row.segment.version, JSON.stringify(row)));
    if (checkpoint) statements.push(progressStatement(db, video, checkpoint));
    if (statements.length) await db.batch(statements);
    return reply(checkpoint ? { ok: true, checkpoint } : { ok: true });
  }
  const checkpoint = data.type === 'checkpoint' ? checkpointOf(data, video) : null;
  if (!checkpoint) return new Response(null, { status: 400 });
  await progressStatement(db, video, checkpoint).run();
  return reply({ ok: true, checkpoint });
}

// The stored form of a position for the video of the request, or null when the input is not valid.
function checkpointOf(data, video) {
  if (!data || typeof data !== 'object' || data.video_id !== video || !Number.isFinite(data.video_ms) ||
    data.video_ms < 0 || data.video_ms > 86_400_000 || !/^[a-f0-9]{64}$/.test(data.broadcast_id ?? '')) return null;
  return { video_id: video, video_ms: data.video_ms, broadcast_id: data.broadcast_id,
    processor: data.processor, updated_ms: Date.now(), clock: 'youtube-source-pts-v1' };
}
// A stale writer cannot move the shared position backwards.
function progressStatement(db, video, checkpoint) {
  return db.prepare('INSERT INTO handoff_progress VALUES(?,?,?) ON CONFLICT(video) DO UPDATE SET video_ms=excluded.video_ms,document=excluded.document WHERE excluded.video_ms>=handoff_progress.video_ms')
    .bind(video, checkpoint.video_ms, JSON.stringify(checkpoint));
}
