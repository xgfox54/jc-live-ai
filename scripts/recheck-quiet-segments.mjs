import { readFileSync, existsSync, readdirSync, openSync, readSync, closeSync, statSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { Store } from '../src/store.mjs';
import { soundLevel } from '../src/recess-watch.mjs';
import { QUIET_DBFS, voicedMs, publicSpeech } from '../src/silence-filter.mjs';

// Usage: node scripts/recheck-quiet-segments.mjs [config.local.json] [--apply]
// Reads again from the kept recordings the sentences recognized without speech evidence and marks those whose loudest 20 ms frame
// stayed below -45 dBFS (src/scheduler.mjs quiet-chunk rule, 2026-12-16), so the public pages stop showing them. Without --apply
// it only lists them. Text, speakers and corrections stay; only a sound_level field is added. Stop the engine before --apply.
const args = process.argv.slice(2); const apply = args.includes('--apply');
const config = JSON.parse(readFileSync(resolve(args.find(arg => !arg.startsWith('--')) ?? 'config.local.json'), 'utf8'));
if (apply) {
  const running = await fetch('http://127.0.0.1:' + (config.port ?? 4320) + '/', { signal: AbortSignal.timeout(2000) }).then(() => true, () => false);
  if (running) throw new Error('엔진이 실행 중입니다. 엔진을 멈춘 뒤 --apply로 실행해 주세요.');
}
const store = new Store(resolve(config.database), { readOnly: !apply });
const recordings = resolve(config.recordings ?? 'data/recordings');
const found = []; let checked = 0; let skippedSessions = 0;
for (const channel of existsSync(recordings) ? readdirSync(recordings) : []) {
  for (const session of readdirSync(join(recordings, channel))) {
    const directory = join(recordings, channel, session); const audio = join(directory, 'audio.pcm'); const timelinePath = join(directory, 'audio-timeline.json');
    if (!existsSync(audio) || !existsSync(timelinePath)) { skippedSessions++; continue; }
    // A recording position equals the sentence position only on one continuous span starting at the first sample.
    const timeline = JSON.parse(readFileSync(timelinePath, 'utf8'));
    if (timeline.spans?.length !== 1 || timeline.spans[0].pcm_sample !== 0) { skippedSessions++; continue; }
    const size = statSync(audio).size; const file = openSync(audio, 'r');
    try {
      for (const row of store.db.prepare('SELECT id,document FROM segments WHERE session_id=?').all(session)) {
        const segment = JSON.parse(row.document);
        if ((segment.timeline_epoch ?? 0) !== 0 || segment.sound_level || segment.speech_activity?.state === 'speech' || voicedMs(segment) > 0) continue;
        const start = Math.floor(segment.start_ms * 32); const length = Math.floor((segment.end_ms - segment.start_ms) * 32);
        if (!(length >= 640) || start + length > size) continue;
        const pcm = Buffer.alloc(length - (length % 2)); readSync(file, pcm, 0, pcm.length, start); checked++;
        const level = soundLevel(pcm);
        if (level.loudest_dbfs < QUIET_DBFS) found.push({ id: row.id, session, channel, start_ms: segment.start_ms, level,
          public: segment.ai_corrected === true && publicSpeech(segment), text: segment.corrected_text ?? segment.raw_text });
      }
    } finally { closeSync(file); }
  }
}
console.log(JSON.stringify({ checked, quiet: found.length, public: found.filter(item => item.public).length, skipped_sessions: skippedSessions, apply }));
for (const item of found.filter(item => item.public)) console.log(item.channel, item.session.slice(0, 8), Math.round(item.start_ms / 1000) + 's', item.level.loudest_dbfs, String(item.text).slice(0, 60));
if (apply) {
  for (const item of found) store.annotateSoundLevel(item.id, { ...item.level, method: 'recording-recheck' });
  store.audit({ action: 'segments.quiet-recheck', marked: found.length, public: found.filter(item => item.public).length, threshold_dbfs: QUIET_DBFS });
}
store.close();
