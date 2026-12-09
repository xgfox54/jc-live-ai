import { councilHtml, parseCouncilDirectory, councilCandidate, youtubeDirectory, DIRECTORY_URLS, CHANNEL } from './official-directory.mjs';
import { viewerStream } from './viewer.mjs';
import { matchCommittee } from './committees.mjs';
import { GENERAL_CHANNEL, PLENARY_CHANNEL } from '../public/committees.mjs';

export class BroadcastDiscovery {
  constructor(context) {
    Object.assign(this, context); this.closed = false; this.status = { phase: 'waiting', sources: {} };
    this.scanSources = context.scanSources ?? (() => this.fetchSources());
  }
  start() { if (!this.timer && !this.closed) { this.timer = setInterval(() => this.scan(), 30000); this.timer.unref(); this.scan(); } }
  view() {
    return { ...this.registry.settings(), ...this.status, interval_seconds: 30,
      channel_url: 'https://www.youtube.com/channel/' + CHANNEL + '/streams', council_url: DIRECTORY_URLS[0],
      records: this.registry.list().slice(0, 100) };
  }
  async fetchSources() {
    const results = await Promise.allSettled([
      (async () => {
        const pages = await Promise.allSettled(DIRECTORY_URLS.map(async url => parseCouncilDirectory(await councilHtml(url, this.controller.signal))));
        if (!pages.some(page => page.status === 'fulfilled')) throw new Error('의회 방송 목록을 조회하지 못했습니다.');
        const items = [...new Map(pages.flatMap(page => page.status === 'fulfilled' ? page.value : []).map(item => [item.page_url, item])).values()].slice(0, 24);
        const candidates = [];
        for (const item of items) {
          if (this.controller.signal.aborted) break;
          try { candidates.push(await councilCandidate(item, this.controller.signal)); }
          catch (error) { candidates.push({ ...item, kind: 'council', detail_error: error.message }); }
        }
        return candidates;
      })(),
      youtubeDirectory(this.config, this.controller.signal)
    ]);
    const items = []; const statuses = {};
    for (const [index, result] of results.entries()) {
      const name = index === 0 ? 'council' : 'youtube';
      statuses[name] = result.status === 'fulfilled' ? { ok: true, count: result.value.length } : { ok: false, error: result.reason.message };
      if (result.status === 'fulfilled') items.push(...result.value);
    }
    this.status.sources = statuses;
    if (!Object.values(statuses).some(source => source.ok)) throw new Error('두 방송 목록을 조회하지 못했습니다. 다음 확인 때 재시도합니다.');
    return items;
  }
  scan() {
    if (this.closed || !this.registry.settings().enabled) return Promise.resolve();
    if (this.pending) return this.pending;
    this.controller = new AbortController(); this.status.phase = 'checking';
    this.pending = (async () => {
      try {
        const items = await this.scanSources();
        if (this.closed || this.controller.signal.aborted || !this.registry.settings().enabled) return;
        for (const item of items) this.registry.upsert(item);
        this.assign();
        try { await this.archive?.run(this.controller.signal); }
        catch (error) { if (!this.controller.signal.aborted) this.status.archive_error = error.message; }
        this.status = { ...this.status, phase: 'watching', checked_ms: Date.now(), error: null };
      } catch (error) {
        if (!this.closed && !this.controller.signal.aborted) this.status = { ...this.status, phase: 'retry', error: error.message, checked_ms: Date.now() };
      } finally { this.pending = null; }
    })();
    return this.pending;
  }
  assign() {
    const seen = new Set();
    for (const stream of this.store.streams().sort((a, b) => Number(this.monitor.active(b.stream_id)) - Number(this.monitor.active(a.stream_id)))) {
      const key = stream.broadcast_id || stream.video_id;
      if (!key) continue;
      if (seen.has(key) && stream.auto_discovered && !this.monitor.active(stream.stream_id) && !this.monitor.pending.has(stream.stream_id)) {
        this.monitor.invalidate(stream.stream_id);
        this.store.db.prepare('DELETE FROM streams WHERE id=?').run(stream.stream_id);
        this.store.event('stream', { stream_id: stream.stream_id, deleted: true });
      } else seen.add(key);
    }
    // A plenary session assigned to channel 0 before the plenary channel existed moves there while both channels are idle,
    // whatever the phase of its broadcast; its earlier sessions keep channel 0.
    const general = this.store.streams().find(item => item.stream_id === GENERAL_CHANNEL.stream_id);
    const waiting = general?.auto_discovered && general.broadcast_id ? this.registry.get(general.broadcast_id) : null;
    if (waiting && !waiting.completed && matchCommittee(waiting).stream_id === PLENARY_CHANNEL.stream_id) this.movePlenary(general, this.store.streams());
    const records = this.registry.list().filter(item => !item.suspended && !item.completed && ['live', 'waiting'].includes(item.phase))
      .sort((a, b) => (a.phase === 'live' ? -1 : 1) - (b.phase === 'live' ? -1 : 1));
    for (const record of records) {
      const committee = matchCommittee(record);
      if (!committee) { this.registry.save({ ...record, queued: true, queue_reason: '위원회를 확인하지 못했습니다. 관리자가 소관 위원회를 확인해 주세요.' }); continue; }
      const streams = this.store.streams();
      const existing = streams.find(stream => stream.broadcast_id === record.id || (record.video_id && stream.video_id === record.video_id));
      if (existing) {
        // A plenary session assigned to channel 0 before the plenary channel existed moves there while both channels are idle.
        // Its earlier sessions keep channel 0.
        if (existing.stream_id === GENERAL_CHANNEL.stream_id && committee.stream_id === PLENARY_CHANNEL.stream_id && existing.auto_discovered
          && this.movePlenary(existing, streams)) continue;
        if (existing.stream_id !== committee.stream_id) { this.registry.save({ ...record, queued: true, queue_reason: '같은 방송이 다른 위원회 채널에 등록되어 있습니다. 기존 등록을 확인해 주세요.' }); continue; }
        if (!existing.broadcast_id) this.store.saveStream({ ...existing, broadcast_id: record.id });
        // The official page can replace its YouTube video (a removed or restarted stream); follow the current one when idle.
        const id = existing.stream_id;
        if (record.video_id && existing.video_id && record.video_id !== existing.video_id && existing.auto_discovered
          && !this.monitor.active(id) && !this.monitor.pending.has(id)) {
          const updated = { ...existing, broadcast_id: record.id, video_id: record.video_id, auto_completed_key: null,
            ...(existing.kind === 'youtube' ? { page_url: 'https://www.youtube.com/watch?v=' + record.video_id } : {}) };
          this.monitor.invalidate(id); this.store.saveStream(updated); this.store.event('stream', viewerStream(updated));
        }
        this.registry.save({ ...record, stream_id: existing.stream_id, queued: false,
          suspended: existing.auto_start === false || record.suspended });
        continue;
      }
      const id = committee.stream_id;
      const previous = streams.find(item => item.stream_id === id);
      const archived = previous?.broadcast_id && this.registry.get(previous.broadcast_id);
      const finished = archived && (archived.completed || archived.suspended || ['ended', 'offline'].includes(archived.phase));
      // A manual address whose automatic detection was turned off (stopped by an administrator or a test) does not
      // reserve the committee channel; only a manual address still waiting for its own broadcast does.
      const idleManual = previous && !previous.auto_discovered && ['youtube', 'council'].includes(previous.kind)
        && previous.auto_start === false && (!archived || finished);
      const free = !previous || previous.kind === 'pending' || idleManual
        || (previous.auto_discovered && archived && (finished || (record.phase === 'live' && archived.phase === 'waiting')));
      if (!free || this.monitor.active(id) || this.monitor.pending.has(id)) {
        this.registry.save({ ...record, queued: true, queue_reason: '해당 위원회 채널을 사용 중입니다. 기존 수집 종료 후 다시 확인합니다.' }); continue;
      }
      // A displaced schedule waits for another slot. A finished or stopped meeting keeps its channel: its minutes label and
      // the speaker review source check depend on it, so clearing it would withdraw the reviewed speaker names.
      if (archived && !finished) this.registry.save({ ...archived, queued: true, stream_id: null });
      this.monitor.invalidate(id);
      const stream = { stream_id: id, name: committee.name, committee_id: committee.id, page_url: record.page_url, video_id: record.video_id ?? null,
        kind: record.kind, approved: true, approval_note: '사용자가 승인한 제주특별자치도의회 공식 방송 자동 수집',
        prompt: '', auto_start: true, auto_discovered: true, broadcast_id: record.id, capture_from_start: true,
        resolved_kind: record.resolved_kind, media_url: record.media_url };
      this.store.saveStream(stream); this.store.event('stream', viewerStream(stream));
      this.registry.save({ ...record, stream_id: id, queued: false, queue_reason: null });
    }
  }
  setEnabled(enabled) {
    this.controller?.abort(); return this.registry.setEnabled(enabled);
  }
  movePlenary(existing, streams) {
    const target = streams.find(item => item.stream_id === PLENARY_CHANNEL.stream_id);
    const ids = [existing.stream_id, PLENARY_CHANNEL.stream_id];
    if ((target && target.kind !== 'pending') || ids.some(id => this.monitor.active(id) || this.monitor.pending.has(id))) return false;
    for (const id of ids) this.monitor.invalidate(id);
    const moved = { ...existing, stream_id: PLENARY_CHANNEL.stream_id, name: PLENARY_CHANNEL.name, committee_id: PLENARY_CHANNEL.id };
    const freed = { stream_id: GENERAL_CHANNEL.stream_id, name: GENERAL_CHANNEL.name, committee_id: GENERAL_CHANNEL.id,
      kind: 'pending', approved: false, auto_start: false, page_url: '', video_id: null };
    this.store.saveStream(moved); this.store.event('stream', viewerStream(moved));
    this.store.saveStream(freed); this.store.event('stream', viewerStream(freed));
    const record = this.registry.get(existing.broadcast_id);
    if (record) this.registry.save({ ...record, stream_id: moved.stream_id, queued: false, queue_reason: null });
    return true;
  }
  async close() { this.closed = true; clearInterval(this.timer); this.controller?.abort(); await this.pending; }
}
