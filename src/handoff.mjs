import { readFileSync } from 'node:fs';
import { CLOUDFLARE_SITE } from './sites.mjs';

export function playlistResume(playlist, videoMs) {
  const sequence = Number(playlist.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/)?.[1]);
  const durations = [...playlist.matchAll(/#EXTINF:([\d.]+)/g)].map(match => Number(match[1]));
  if (!Number.isSafeInteger(sequence) || !durations.length || durations.some(d => d !== durations[0]) || durations[0] <= 0)
    throw new Error('Cannot verify the broadcast resume timeline');
  const duration = durations[0] * 1000, first = sequence * duration;
  const target = Math.max(0, videoMs - 10_000);
  if (target < first - duration) throw new Error('Saved transcription position is outside the live replay window');
  const index = Math.max(0, Math.min(durations.length - 1, Math.floor((target - first) / duration)));
  return { index: index - durations.length, video_ms: first + index * duration };
}

// Shared key of a broadcast: the YouTube video, or the broadcast ID of a council HLS meeting (cloudflare/handoff.mjs).
export const handoffKey = stream => stream.video_id || (stream.kind === 'council' && stream.broadcast_id) || null;

export function processedPosition(session) {
  if (session.timeline_epoch !== 0 || session.total_gap_s > 0 || !Number.isFinite(session.video_offset_ms) ||
    !Number.isFinite(session.audio_processed_until)) return null;
  return session.video_offset_ms + session.audio_processed_until;
}

export function videoOffset(timeline) {
  const spans = timeline.spans;
  if (!spans?.length || spans[0].pcm_sample !== 0) return null;
  const offset = spans[0].source_pts;
  if (!Number.isFinite(offset) || offset < 0 || spans.some(s => Math.abs(s.source_pts - s.pcm_sample - offset) > 16)) return null;
  return offset / 16;
}

export class Handoff {
  constructor({ store, registry, scheduler, config }) {
    Object.assign(this, { store, registry, scheduler, config });
    this.checkpoints = new Map(); this.busy = null; this.closed = false; this.stopping = new AbortController();
    if (config.handoffFile) {
      this.settings = JSON.parse(readFileSync(config.handoffFile, 'utf8'));
      if (this.settings.secretFile) {
        const value = readFileSync(this.settings.secretFile, 'utf8').trim();
        this.settings.secret = this.settings.secretJson ? JSON.parse(value).secret : value;
      }
      if (this.settings.endpoint !== CLOUDFLARE_SITE + '/api/handoff' ||
        !/^[a-f0-9]{64}$/.test(this.settings.secret)) throw new Error('Invalid handoff configuration');
      this.prepareChanges();
      // Progress and changed sentences go every 60 seconds, up to 60 sentences a request. Every 15 seconds with 30 a request
      // it was about 16 Worker requests a minute with two channels on air (2026-11-25). A laptop that takes over
      // transcribes again at most about one more minute of the broadcast.
      this.timer = setInterval(() => this.flush().catch(error => {
        console.error(JSON.stringify({ event: 'handoff.sync_failed', error: error.message }));
      }), 60000); this.timer.unref();
    }
  }
  prepareChanges() {
    const db = this.store.db;
    this.store.transaction(() => {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='handoff_changes'").get()) return;
      db.exec(`CREATE TABLE handoff_changes(revision INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, segment_id TEXT NOT NULL UNIQUE);
        CREATE INDEX handoff_by_session ON handoff_changes(session_id,revision);
        CREATE TABLE handoff_ack(video TEXT, broadcast TEXT, session TEXT, revision INTEGER NOT NULL, PRIMARY KEY(video,broadcast,session));
        INSERT INTO handoff_changes(session_id,segment_id) SELECT session_id,id FROM segments;
        CREATE TRIGGER handoff_new AFTER INSERT ON segments BEGIN
          INSERT INTO handoff_changes(session_id,segment_id) VALUES(new.session_id,new.id);
        END;
        CREATE TRIGGER handoff_changed AFTER UPDATE OF document ON segments WHEN old.document<>new.document BEGIN
          DELETE FROM handoff_changes WHERE segment_id=old.id;
          INSERT INTO handoff_changes(session_id,segment_id) VALUES(new.session_id,new.id);
        END;
        CREATE TRIGGER handoff_removed AFTER DELETE ON segments BEGIN
          DELETE FROM handoff_changes WHERE segment_id=old.id;
        END;`);
    });
  }
  // `checkpoint` (the position of the running session) goes with the last batch. Returns true when the Worker stored it:
  // a Worker from before 2026-11-26 ignores the field and answers without a position.
  async sendChanges(stream, session, until, checkpoint = null) {
    const db = this.store.db;
    const identity = [handoffKey(stream), stream.broadcast_id, session.session_id];
    let cursor = db.prepare('SELECT revision FROM handoff_ack WHERE video=? AND broadcast=? AND session=?').get(...identity)?.revision ?? 0;
    const changes = db.prepare(`SELECT c.revision,s.rowid AS sequence,s.document FROM handoff_changes c
      JOIN segments s ON s.id=c.segment_id WHERE c.session_id=? AND c.revision>? AND c.revision<=? ORDER BY c.revision LIMIT 60`);
    let stored = false;
    while (cursor < until) {
      const batch = changes.all(session.session_id, cursor, until);
      if (!batch.length) break;
      const rows = batch.map(row => ({ segment: { ...JSON.parse(row.document), sequence: row.sequence },
        session, broadcast_id: stream.broadcast_id }));
      const last = checkpoint !== null && batch.length < 60;
      const answer = await this.request(handoffKey(stream), { type: 'rows', rows, ...(last ? { checkpoint } : {}) });
      if (last && answer?.checkpoint?.video_ms === checkpoint.video_ms) stored = true;
      cursor = batch.at(-1).revision;
      db.prepare(`INSERT INTO handoff_ack VALUES(?,?,?,?) ON CONFLICT(video,broadcast,session)
        DO UPDATE SET revision=max(handoff_ack.revision,excluded.revision)`).run(...identity,cursor);
    }
    return stored;
  }
  async request(video, data, after = '') {
    const url = this.settings.endpoint + '?video=' + encodeURIComponent(video) + (after ? '&after=' + encodeURIComponent(after) : '');
    const response = await fetch(url, { method: data ? 'POST' : 'GET', redirect: 'error',
      headers: { 'X-JC-Handoff-Key': this.settings.secret, ...(data ? { 'Content-Type': 'application/json' } : {}) },
      ...(data ? { body: JSON.stringify(data) } : {}), signal: AbortSignal.any([AbortSignal.timeout(30000), this.stopping.signal]) });
    if (!response.ok) throw new Error('Handoff HTTP ' + response.status);
    return response.json();
  }
  importRows(rows, stream) {
    this.store.transaction(() => {
      for (const row of rows) {
        // handoff_import marks a session collected by the other processor; it is not uploaded back.
        const s = row.segment, session = { ...row.session, state: 'stopped', handoff_import: true };
        if (s.session_id !== session.session_id) throw new Error('Handoff session mismatch');
        this.store.db.prepare('INSERT OR IGNORE INTO sessions VALUES(?,?,?)').run(session.session_id, stream.stream_id, JSON.stringify(session));
        this.store.db.prepare('INSERT OR IGNORE INTO broadcast_sessions VALUES(?,?)').run(session.session_id, stream.broadcast_id);
        this.store.db.prepare('INSERT INTO segments VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,document=excluded.document WHERE excluded.version>segments.version')
          .run(s.segment_id, s.session_id, stream.stream_id, s.version, s.start_ms, JSON.stringify(s));
      }
    });
  }
  async resume(stream) {
    const key = this.settings ? handoffKey(stream) : null;
    if (!key) return null;
    let after = '', shared = null;
    do {
      const page = await this.request(key, null, after);
      if (stream.video_id && page.checkpoint?.video_id === stream.video_id) shared = page.checkpoint.video_ms;
      this.importRows(page.rows, stream); after = page.next;
    } while (after);
    // A council HLS broadcast has no shared source clock. When the other processor has collected part of the meeting, the
    // collection continues at the live edge instead of reading the meeting again from its start.
    if (!stream.video_id) return this.registry.sessions(stream.broadcast_id).some(item => item.handoff_import) ? 'live-edge' : null;
    const local = this.registry.sessions(stream.broadcast_id).filter(s => s.video_id === stream.video_id).map(processedPosition).filter(Number.isFinite);
    const positions = [...local, shared].filter(Number.isFinite);
    return positions.length ? Math.max(...positions) : null;
  }
  flush() {
    if (!this.settings || this.closed) return Promise.resolve();
    if (this.busy) return this.busy;
    this.busy = this.publish().finally(() => { this.busy = null; }); return this.busy;
  }
  async publish() {
    for (const stream of this.store.streams().filter(s => s.broadcast_id && handoffKey(s))) {
      const session = this.scheduler.states().find(s => s.stream_id === stream.stream_id);
      if (!session || (session.video_id ?? null) !== (stream.video_id ?? null) || this.registry.forSession(session.session_id) !== stream.broadcast_id) continue;
      // Council HLS (2026-12-09): the sentences of this processor's sessions go under the broadcast ID, without a position.
      if (!stream.video_id) {
        const until = this.store.db.prepare('SELECT max(revision) AS last FROM handoff_changes').get().last ?? 0;
        for (const item of this.registry.sessions(stream.broadcast_id).filter(item => !item.handoff_import)) await this.sendChanges(stream, item, until);
        continue;
      }
      const position = processedPosition(session); if (position === null || position <= 0) continue;
      const until = this.store.db.prepare('SELECT max(revision) AS last FROM handoff_changes').get().last ?? 0;
      // An unchanged position is not sent again. A stopped session used to resend it every 15 seconds until restart,
      // 240 Worker calls and D1 writes an hour per channel.
      const key = stream.video_id + '/' + stream.broadcast_id;
      const checkpoint = this.checkpoints.get(key) === position ? null : { video_id: stream.video_id,
        broadcast_id: stream.broadcast_id, video_ms: position, processor: this.settings.processor };
      // The running session goes last and its last sentences carry the position: one Worker request a round for a channel
      // on air instead of two (2026-11-26). The position follows in its own request when no sentence changed or when the
      // Worker did not take it.
      const sessions = this.registry.sessions(stream.broadcast_id);
      const running = item => item.session_id === session.session_id;
      let stored = false;
      for (const item of [...sessions.filter(item => !running(item)), ...sessions.filter(running)])
        stored = await this.sendChanges(stream, item, until, running(item) ? checkpoint : null) || stored;
      if (!checkpoint) continue;
      if (!stored) await this.request(stream.video_id, { type: 'checkpoint', ...checkpoint });
      this.checkpoints.set(key, position);
    }
  }
  // The last progress is still sent at shutdown, but for at most 10 seconds (each request alone could wait 30 seconds).
  async close() {
    clearInterval(this.timer); const limit = setTimeout(() => this.stopping.abort(), 10_000);
    try { await this.flush(); }
    catch (error) { console.error(JSON.stringify({ event: 'handoff.final_sync_failed', error: error.message })); }
    finally { clearTimeout(limit); this.closed = true; }
  }
}
