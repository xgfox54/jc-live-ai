import { readFileSync, statfsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const ACTIVE = new Set(['running', 'draining', 'degraded', 'reconnecting']);
const MINUTE = 60_000; const HOUR = 3_600_000;

// Operating conditions that need a person (docs/OPERATIONS-ALERTS.md). The admin page shows them and the desktop
// watchdog (scripts/start-cloudflare.ps1) reads /health/alerts every two minutes and shows a Windows notification.
// Before 2026-12-23 none of these reached anyone: a stopped diarizer blocked every capture for 42 hours, 78 held
// corrections stayed out of the public minutes for up to 13 days and no database backup ran on a schedule.
export class OpsAlerts {
  constructor({ scheduler, store, registry, correctionAI, config = {}, handoff = null, fetcher = fetch, now = Date.now }) {
    Object.assign(this, { scheduler, store, registry, correctionAI, config, handoff, fetcher, now });
    this.since = new Map(); this.remote = null; this.remoteFailures = 0; this.laptopFailures = 0; this.closed = false;
    this.backupStatus = resolve(config.backupStatusFile ?? 'data/backup-status.json');
  }
  // Only the desktop asks the Worker; the standby laptop's handoff key is not accepted by /api/standby-health.
  get remoteEndpoint() {
    const settings = this.handoff?.settings;
    if (!settings?.secret || settings.processor !== 'desktop') return null;
    return { url: new URL('/api/standby-health', settings.endpoint).href, secret: settings.secret };
  }
  start() {
    if (this.timer || this.closed || !this.remoteEndpoint) return;
    this.first = setTimeout(() => this.checkRemote().catch(() => {}), 30_000); this.first.unref?.();
    this.timer = setInterval(() => this.checkRemote().catch(() => {}), this.config.opsCheckMs ?? 5 * MINUTE); this.timer.unref?.();
  }
  async checkRemote() {
    const endpoint = this.remoteEndpoint; if (!endpoint || this.closed) return null;
    try {
      const response = await this.fetcher(endpoint.url, { headers: { 'X-JC-Desktop-Key': endpoint.secret },
        redirect: 'error', signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const value = await response.json();
      this.remote = { checked_ms: this.now(), laptop: value.laptop ?? null, usage: value.usage ?? null };
      this.remoteFailures = 0;
      this.laptopFailures = value.laptop?.state === 'unreachable' ? this.laptopFailures + 1 : 0;
    } catch (error) {
      this.remoteFailures++; this.remoteError = String(error?.message ?? error).replace(/https?:\/\/\S+/g, '[endpoint]').slice(0, 120);
    }
    return this.remote;
  }
  // How long a condition has held, so a short worker restart does not raise an alert.
  held(key, condition) {
    if (!condition) { this.since.delete(key); return 0; }
    if (!this.since.has(key)) this.since.set(key, this.now());
    return this.now() - this.since.get(key);
  }
  backup() {
    try { return JSON.parse(readFileSync(this.backupStatus, 'utf8')); }
    catch { return null; }
  }
  view({ admin = false } = {}) {
    const alerts = []; const now = this.now();
    const add = (key, level, message, extra = {}) => alerts.push({ key, level, message, since_ms: this.since.get(key) ?? now, ...extra });
    const collecting = this.scheduler.states().some(state => ACTIVE.has(state.state));
    if (this.held('transcription', this.scheduler.engine.ready !== true) >= MINUTE)
      add('transcription', 'critical', '받아쓰기 작업자가 준비되지 않았습니다. 감시 작업이 엔진을 다시 시작합니다.');
    const diarizer = this.scheduler.diarizer;
    const speaker = diarizer?.view?.() ?? (diarizer ? { ready: diarizer.engine?.ready === true } : null);
    if (this.held('diarization', speaker && !speaker.ready) >= 2 * MINUTE)
      add('diarization', 'warning', '실시간 화자분리가 멈춰 자동으로 다시 시작하고 있습니다. 받아쓰기와 수집은 계속됩니다.',
        { value: speaker.restarts ?? 0, detail: speaker.last_error ?? null });
    const heldSummary = this.correctionAI?.heldSummary?.();
    if (heldSummary?.segments) add('corrections_held', 'warning', 'AI 보정 경고로 공개되지 않은 문장 ' + heldSummary.segments + '개가 검토를 기다립니다.',
      { value: heldSummary.segments, oldest_ms: heldSummary.oldest_ms, ...(admin ? { meetings: heldSummary.meetings } : {}) });
    if (this.remoteEndpoint) {
      if (this.laptopFailures >= 2) add('standby_path', 'critical', '랩탑 대기 경로가 응답하지 않습니다. 데스크톱이 멈추면 랩탑이 넘겨받지 못합니다.',
        { detail: this.remote?.laptop?.status ?? this.remote?.laptop?.error ?? null });
      if (this.remoteFailures >= 2) add('standby_check', 'warning', 'Cloudflare 상태 확인이 실패하고 있습니다.', { detail: this.remoteError ?? null });
      const usage = this.remote?.usage;
      if (usage?.limit && usage.requests / usage.limit >= 0.5) {
        const ratio = usage.requests / usage.limit;
        add('worker_usage', ratio >= 0.8 ? 'critical' : 'warning', 'Cloudflare 무료 일일 요청의 ' + Math.floor(ratio * 100)
          + '%를 사용했습니다(' + usage.requests + '/' + usage.limit + ', UTC ' + usage.day + ').', { value: Math.floor(ratio * 100) });
      }
    }
    if (!this.config.manualMode) {
      const backup = this.backup();
      const age = backup?.finished_ms ? now - backup.finished_ms : Infinity;
      if (!backup?.ok || age > 30 * HOUR)
        add('backup', 'warning', backup?.ok === false ? 'DB 백업이 실패했습니다(' + String(backup.error ?? '').slice(0, 120) + ').'
          : backup ? 'DB 백업이 ' + Math.floor(age / HOUR) + '시간 동안 성공하지 않았습니다.' : 'DB 백업 기록이 없습니다. 예약 백업을 확인해 주세요.');
    }
    try {
      const disk = statfsSync(dirname(resolve(this.config.database ?? 'data/live.sqlite')));
      const free = disk.bavail * disk.bsize;
      if (free < 20 * 2 ** 30) add('disk', free < 5 * 2 ** 30 ? 'critical' : 'warning',
        '데이터 디스크 여유 공간이 ' + Math.floor(free / 2 ** 30) + 'GB입니다. 디스크가 가득 차면 녹음 저장과 전사가 멈춥니다.', { value: Math.floor(free / 2 ** 30) });
    } catch { /* statfs is not available for this path */ }
    return { checked_ms: now, collecting, alerts, ...(admin ? { remote: this.remote, diarization: speaker } : {}) };
  }
  close() { this.closed = true; clearTimeout(this.first); clearInterval(this.timer); }
}
