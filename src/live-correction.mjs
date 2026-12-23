import { randomUUID } from 'node:crypto';
import { correctionIssue, hallucination, modelChain, parseCorrections } from './ai-correction.mjs';
import { correctionPrompt } from './correction-prompt.mjs';
import { committees } from '../public/committees.mjs';
import { peopleGlossary } from './people-reference.mjs';

// Corrects each new recognition segment as soon as it is stored, so the public text follows the audio within seconds.
// Segments of one stream are corrected in order (each uses the previous corrected sentences as context);
// streams run in parallel. A request waits for its answer up to timeoutMs (refinements: refineTimeoutMs) and is not cancelled
// earlier. Until 2026-12-14 a second request went to the next model after 3.5 s and the slower one was cancelled; the cancelled
// requests were still billed. hedgeMs > 0 turns that second request back on.
export class LiveCorrection {
  // Subscription Sonnet answered 99.3% of 32,488 requests with p99 31 s and at most 53 s (2026-11-20 to 12-08), so a live
  // correction waits 120 s; a refinement waits as long as the proxy request itself (180 s).
  constructor({ store, registry, ai, speakers = null, now = Date.now, hedgeMs = 0, timeoutMs = 120000, refineTimeoutMs = 180000, refineHedgeMs = 0, refineLimit = 16, nextWaitMs = 10000 }) {
    Object.assign(this, { store, registry, ai, speakers, now, hedgeMs, timeoutMs, refineTimeoutMs, refineHedgeMs, refineLimit, nextWaitMs });
    this.waiting = new Map();
    this.chains = new Map(); this.closed = false; this.inflight = ai.liveInflight = new Set();
    this.refining = new Set();
    ai.liveCorrectionBusy = id => this.refining.size > 0 || [...this.waiting.values()].some(item => item.broadcastId === id);
    this.metrics = { requests: 0, hedged: 0, applied: 0, held: 0, failed: 0, skipped: 0,
      refine_requests: 0, refine_hedged: 0, refine_applied: 0, refine_same: 0, refine_held: 0, refine_failed: 0, refine_skipped: 0,
      recheck_requests: 0, recheck_hedged: 0, recheck_applied: 0, recheck_held: 0, recheck_failed: 0 };
    this.listener = event => { if (event.kind === 'segment' && event.payload.version === 1) this.enqueue(event.payload); };
    store.on('event', this.listener);
  }
  enqueue(segment) {
    const settings = this.ai.settings();
    if (this.closed || !settings.automatic || settings.provider !== 'proxy' || !settings.model || !segment.raw_text?.trim()) return;
    const broadcastId = this.registry.forSession(segment.session_id);
    if (!broadcastId || this.registry.get(broadcastId)?.test_run === true) return;
    if (settings.refine_model && settings.refine_model !== settings.model) this.awaitNext(segment, broadcastId, settings);
    this.inflight.add(segment.segment_id);
    const chain = (this.chains.get(segment.stream_id) ?? Promise.resolve())
      .then(() => this.correct(segment, broadcastId, settings))
      .catch(() => { this.metrics.failed++; })
      .finally(() => this.inflight.delete(segment.segment_id));
    this.chains.set(segment.stream_id, chain);
  }
  context(segment) {
    return this.store.db.prepare('SELECT document FROM segments WHERE session_id=? AND start_ms<? ORDER BY start_ms DESC LIMIT 3')
      .all(segment.session_id, segment.start_ms).map(row => JSON.parse(row.document)).reverse()
      .map(row => row.corrected_text ?? row.raw_text);
  }
  glossary(record, field) {
    const committee = committees.find(item => item.stream_id === record?.stream_id);
    const members = committee ? committee.members.map(member => member.name + ' ' + (member.role === '위원' ? '위원' : member.role)) : [];
    const speakers = record?.speaker_glossary ?? this.speakers?.glossaryFor(committee?.name) ?? [];
    return { committee: committee?.name ?? '', text: [...new Set([...members, ...speakers, ...peopleGlossary(record ?? {}, this.speakers)])].concat(field.glossary.text ? [field.glossary.text] : []).join(', ').slice(0, 3000) };
  }
  request(messages, settings, { hedgeMs = this.hedgeMs, timeoutMs = this.timeoutMs, prefix = '' } = {}) {
    const controller = new AbortController();
    const chain = modelChain(settings);
    const attempt = model => { let used = model; return this.ai.requestText(messages, { ...settings, model }, controller.signal, value => { used = value; })
      .then(text => ({ text: parseCorrections(text, [{ id: 'S0' }]).get('S0'), model: used })); };
    return new Promise((resolve, reject) => {
      let started = 1; let failures = 0; let settled = false;
      const finish = (callback, value) => { if (settled) return; settled = true; clearTimeout(hedge); clearTimeout(deadline); controller.abort(); callback(value); };
      const fail = error => { if (++failures >= started) finish(reject, error); };
      this.metrics[prefix + 'requests']++; attempt(chain[0]).then(value => finish(resolve, value), fail);
      const hedge = hedgeMs > 0 && setTimeout(() => { started++; this.metrics[prefix + 'hedged']++; attempt(chain[1] ?? chain[0]).then(value => finish(resolve, value), fail); }, hedgeMs);
      const deadline = setTimeout(() => finish(reject, new Error('Live correction timeout')), timeoutMs);
    });
  }
  async correct(segment, broadcastId, settings) {
    if (this.closed) return;
    const current = () => {
      const row = this.store.db.prepare('SELECT document FROM segments WHERE id=?').get(segment.segment_id);
      const value = row && JSON.parse(row.document);
      return value && value.raw_text === segment.raw_text && value.corrected_text === null ? value : null;
    };
    if (!current()) { this.metrics.skipped++; return; }
    const field = this.ai.field(broadcastId); const context = this.ai.context(settings, field);
    const insert = candidate => this.store.db.prepare('INSERT INTO ai_candidates VALUES(?,?,?,?,?,?)')
      .run(candidate.id, broadcastId, segment.segment_id, candidate.source_version, context, JSON.stringify(candidate));
    const base = { id: randomUUID(), broadcast_id: broadcastId, segment_id: segment.segment_id, source_version: segment.version,
      source_text: segment.raw_text, model: settings.model, provider: settings.provider, start_ms: segment.start_ms, end_ms: segment.end_ms, live: true };
    if (hallucination(segment.raw_text, current())) { insert({ ...base, text: segment.raw_text, issue: 'hallucination', status: 'rejected', created_ms: this.now() }); return; }
    const glossary = this.glossary(this.registry.get(broadcastId), field);
    const messages = correctionPrompt({ style: 'minutes', committee: glossary.committee, glossary: glossary.text, context: this.context(segment),
      segments: [{ id: 'S0', text: segment.raw_text }] });
    base.request_started_ms = this.now();
    const { text, model } = await this.request(messages, settings);
    if (this.closed) return;
    const latest = current();
    if (!latest) { this.metrics.skipped++; return; }
    let candidate = { ...base, source_version: latest.version, text, model, glossary: field.glossary.text, issue: correctionIssue(segment.raw_text, text), status: 'pending', created_ms: this.now() };
    insert(candidate);
    if (candidate.issue && settings.auto_apply_safe) {
      // A flagged minutes-style edit falls back to a word-preserving correction that can still be published automatically.
      const plain = await this.request(correctionPrompt({ style: 'plain', glossary: glossary.text, segments: [{ id: 'S0', text: segment.raw_text }] }), settings).catch(() => null);
      const again = current();
      if (plain && again && !this.closed) {
        candidate = { ...base, id: randomUUID(), source_version: again.version, text: plain.text, model: plain.model, glossary: field.glossary.text,
          issue: correctionIssue(segment.raw_text, plain.text), status: 'pending', created_ms: this.now(), fallback: true };
        insert(candidate); this.metrics.fallback = (this.metrics.fallback ?? 0) + 1;
      }
    }
    if (candidate.issue || !settings.auto_apply_safe) { this.metrics.held++; return; }
    try { this.ai.apply(candidate.id); this.metrics.applied++; } catch (error) { if (error.status !== 409) throw error; this.metrics.skipped++; }
  }
  input(segment) {
    return { id: 'S0', text: segment.raw_text };
  }
  // Each segment is refined once the next segment of the same stream arrives (or after nextWaitMs), so the refinement
  // model can repair words cut at the chunk boundary. Its result replaces the fast correction (or fills a held one)
  // when it passes the same checks and no administrator has edited the sentence meanwhile.
  awaitNext(segment, broadcastId, settings) {
    const previous = this.waiting.get(segment.stream_id);
    if (previous) {
      clearTimeout(previous.timer); this.waiting.delete(segment.stream_id);
      this.refine(previous.segment, previous.broadcastId, settings, previous.segment.session_id === segment.session_id ? segment.raw_text : '');
    }
    const timer = setTimeout(() => {
      if (this.waiting.get(segment.stream_id)?.segment !== segment) return;
      this.waiting.delete(segment.stream_id); this.refine(segment, broadcastId, settings, '');
    }, this.nextWaitMs);
    timer.unref?.();
    this.waiting.set(segment.stream_id, { segment, broadcastId, timer });
  }
  refine(segment, broadcastId, settings, next) {
    if (this.closed || hallucination(segment.raw_text, segment)) return;
    if (this.refining.size >= this.refineLimit) { this.metrics.refine_skipped++; return; }
    const field = this.ai.field(broadcastId); const context = this.ai.context(settings, field);
    const glossary = this.glossary(this.registry.get(broadcastId), field);
    const messages = correctionPrompt({ style: 'minutes', committee: glossary.committee, glossary: glossary.text, context: this.context(segment), next,
      segments: [this.input(segment)] });
    const task = this.request(messages, { ...settings, model: settings.refine_model }, { hedgeMs: this.refineHedgeMs, timeoutMs: this.refineTimeoutMs, prefix: 'refine_' })
      .then(({ text, model }) => {
        if (this.closed) return;
        const row = this.store.db.prepare('SELECT document FROM segments WHERE id=?').get(segment.segment_id);
        const value = row && JSON.parse(row.document);
        const last = this.store.db.prepare('SELECT document FROM corrections WHERE segment_id=? ORDER BY version DESC LIMIT 1').get(segment.segment_id);
        const origin = last ? JSON.parse(last.document).origin : null;
        if (!value || value.raw_text !== segment.raw_text || (value.corrected_text !== null && origin !== 'ai')) { this.metrics.refine_skipped++; return; }
        if (value.corrected_text === text) { this.metrics.refine_same++; return; }
        const candidate = { id: randomUUID(), broadcast_id: broadcastId, segment_id: segment.segment_id, source_version: value.version, source_text: segment.raw_text,
          text, model, provider: settings.provider, glossary: field.glossary.text, start_ms: segment.start_ms, end_ms: segment.end_ms,
          issue: correctionIssue(segment.raw_text, text), status: 'pending', created_ms: this.now(), live: true, refine: true };
        this.store.db.prepare('INSERT INTO ai_candidates VALUES(?,?,?,?,?,?)')
          .run(candidate.id, broadcastId, segment.segment_id, candidate.source_version, context, JSON.stringify(candidate));
        if (candidate.issue || !settings.auto_apply_safe) { this.metrics.refine_held++; return; }
        try { this.ai.apply(candidate.id); this.metrics.refine_applied++; } catch (error) { if (error.status !== 409) throw error; this.metrics.refine_skipped++; }
      })
      .catch(() => { this.metrics.refine_failed++; })
      .finally(() => this.refining.delete(entry));
    const entry = { task }; this.refining.add(entry);
  }
  async close() {
    this.closed = true; this.store.off('event', this.listener);
    clearTimeout(this.recheckFirst); clearInterval(this.recheckTimer);
    for (const item of this.waiting.values()) clearTimeout(item.timer);
    this.waiting.clear(); await Promise.allSettled(this.chains.values());
    await Promise.allSettled([...this.refining].map(entry => entry.task));
    await this.rechecking;
  }
  // Held sentences (a warning on changed numbers, decisions or negation keeps them out of the public minutes) get one more
  // word-preserving correction, the plain style of the live fallback above. A result without a warning is applied; the
  // rest stay for the administrator. A pass runs every ten minutes while no stream is collecting, one request at a time and
  // at most limit sentences, so it never competes with a meeting for the proxy. Each sentence version is tried once.
  startRecheck({ busy = () => false, everyMs = 600_000, firstMs = 180_000, limit = 10 } = {}) {
    if (this.recheckTimer || this.closed) return;
    const run = () => { if (!this.closed && !busy()) this.recheckHeld({ limit, busy }).catch(error => {
      this.metrics.recheck_failed++; process.stderr.write(JSON.stringify({ level: 'error', event: 'ai.recheck_failed', error: error.message }) + '\n');
    }); };
    this.recheckFirst = setTimeout(run, firstMs); this.recheckFirst.unref?.();
    this.recheckTimer = setInterval(run, everyMs); this.recheckTimer.unref?.();
  }
  recheckHeld(options = {}) {
    if (this.rechecking || this.closed) return Promise.resolve({ checked: 0, applied: 0 });
    this.rechecking = this.recheckPass(options).finally(() => { this.rechecking = null; });
    return this.rechecking;
  }
  async recheckPass({ limit = 10, busy = () => false } = {}) {
    const settings = this.ai.settings(); let checked = 0; let applied = 0;
    if (!settings.automatic || !settings.auto_apply_safe || settings.provider !== 'proxy' || !settings.model) return { checked, applied };
    const rows = this.store.db.prepare("SELECT c.broadcast_id, s.document FROM ai_candidates c JOIN segments s ON s.id=c.segment_id AND s.version=c.source_version "
      + "WHERE json_extract(c.document,'$.status')='pending' AND json_extract(c.document,'$.issue') IS NOT NULL AND json_extract(s.document,'$.corrected_text') IS NULL "
      + "AND NOT EXISTS (SELECT 1 FROM ai_candidates r WHERE r.segment_id=s.id AND r.source_version=s.version AND json_extract(r.document,'$.recheck')=1) "
      + 'GROUP BY s.id ORDER BY s.rowid LIMIT ?').all(limit * 3);
    for (const row of rows) {
      if (checked >= limit || this.closed || busy() || this.inflight.size || this.refining.size) break;
      const segment = JSON.parse(row.document); const record = this.registry.get(row.broadcast_id);
      if (record?.test_run === true || !segment.raw_text?.trim() || hallucination(segment.raw_text, segment)) continue;
      checked++;
      const field = this.ai.field(row.broadcast_id); const context = this.ai.context(settings, field);
      const glossary = this.glossary(record, field);
      const started = this.now(); let result;
      try { result = await this.request(correctionPrompt({ style: 'plain', glossary: glossary.text, segments: [{ id: 'S0', text: segment.raw_text }] }), settings, { prefix: 'recheck_' }); }
      catch { this.metrics.recheck_failed++; continue; }
      const current = this.store.db.prepare('SELECT document FROM segments WHERE id=?').get(segment.segment_id);
      const latest = current && JSON.parse(current.document);
      if (this.closed || !latest || latest.version !== segment.version || latest.corrected_text !== null) continue;
      const candidate = { id: randomUUID(), broadcast_id: row.broadcast_id, segment_id: segment.segment_id, source_version: segment.version,
        source_text: segment.raw_text, text: result.text, model: result.model, provider: settings.provider, glossary: field.glossary.text,
        issue: correctionIssue(segment.raw_text, result.text), status: 'pending', start_ms: segment.start_ms, end_ms: segment.end_ms,
        request_started_ms: started, created_ms: this.now(), fallback: true, recheck: true };
      this.store.db.prepare('INSERT INTO ai_candidates VALUES(?,?,?,?,?,?)')
        .run(candidate.id, row.broadcast_id, segment.segment_id, segment.version, context, JSON.stringify(candidate));
      if (candidate.issue) { this.metrics.recheck_held++; continue; }
      try { this.ai.apply(candidate.id); applied++; this.metrics.recheck_applied++; }
      catch (error) { if (error.status !== 409) throw error; }
    }
    return { checked, applied };
  }
}



