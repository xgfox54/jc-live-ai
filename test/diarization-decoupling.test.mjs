import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Scheduler } from '../src/scheduler.mjs';
import { publicSpeech, suspectText } from '../src/silence-filter.mjs';

const tone = seconds => { const pcm = Buffer.alloc(seconds * 32000); for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(Math.round(8000 * Math.sin(i / 7)), i); return pcm; };
const until = async check => { for (let i = 0; i < 400 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5)); };

function fixture(config = {}) {
  const store = new Store(':memory:'); const log = []; let open = 0; let peak = 0; let release;
  const gate = new Promise(resolve => { release = resolve; });
  const engine = { ready: true, capacity: 1, metadata: {}, stop: async () => {},
    transcribe: async () => ({ spans: [{ text: '예산안을 심사하겠습니다.' }], inference_ms: 1 }) };
  const scheduler = new Scheduler(store, engine, { chunkSeconds: 5, queueChunks: 12, silenceRms: 0, segmentSeconds: [5, 5],
    diarizationWaitMs: 20, ...config });
  scheduler.diarizer = { engine: { ready: true }, close: async () => {},
    finish: async () => { log.push('finish'); },
    process: async job => {
      open++; peak = Math.max(peak, open); log.push(job.start_ms);
      await gate; open--;
      return { speaker_scope: 'scope-' + job.stream_id, speaker_method: 'nemotron-streaming', speaker_state: 'assigned', speaker_id: 1,
        speaker_turns: [{ start_ms: job.start_ms, end_ms: job.end_ms, speaker_id: 1 }], processed_until_ms: job.end_ms, diarization_ms: 5 };
    } };
  const feed = seconds => {
    const state = scheduler.start({ stream_id: 'ch1' });
    for (let seq = 0; seq < seconds; seq++) scheduler.feed('ch1', { session_id: state.session_id, epoch: 0, seq, pcm: tone(1) });
  };
  const rows = () => store.segments({ stream: 'ch1' }).items.sort((a, b) => a.start_ms - b.start_ms);
  return { store, scheduler, log, feed, rows, release, peak: () => peak };
}

test('slow speaker diarization no longer holds back recognition; late labels land on the stored sentences in order', async () => {
  // Given a diarizer that has not answered yet
  const f = fixture();
  try {
    // When 15 s of speech arrive
    f.feed(15);
    await until(() => f.rows().length === 3);
    // Then all three sentences are stored before any speaker result, and the diarizer saw only the first chunk so far
    assert.equal(f.rows().length, 3);
    for (const row of f.rows()) { assert.equal(row.speaker_state, 'pending'); assert.equal(row.speaker_deferred, true); }
    assert.deepEqual(f.log, [0]);
    assert.equal(f.scheduler.metrics.diarization_deferred, 3);
    // When the diarizer answers
    f.release();
    await until(() => f.rows().every(row => row.speaker_state === 'assigned'));
    // Then each sentence carries its own label and scope, the chunks were diarized one at a time in time order
    for (const row of f.rows()) { assert.equal(row.speaker_state, 'assigned'); assert.equal(row.speaker_id, 1); assert.equal(row.speaker_scope, 'scope-ch1'); }
    assert.deepEqual(f.log, [0, 5000, 10000]); assert.equal(f.peak(), 1);
  } finally {
    f.release(); await f.scheduler.close();
    // and the speaker cache closes only after the last speaker request
    assert.equal(f.log.at(-1), 'finish');
    f.store.close();
  }
});

test('past the speaker backlog limit a chunk is recognized without a speaker label', async () => {
  // Given a diarizer that has not answered and a backlog limit of one chunk
  const f = fixture({ diarizationBacklogChunks: 1 });
  try {
    f.feed(15);
    await until(() => f.rows().length === 3);
    // Then the first chunk waits for its label and the later ones are marked unavailable instead of queueing audio
    const states = f.rows().map(row => row.speaker_state);
    assert.deepEqual(states, ['pending', 'unavailable', 'unavailable']);
    assert.deepEqual(f.log, [0]); assert.equal(f.scheduler.metrics.diarization_skipped, 2);
    f.release();
    await until(() => f.rows()[0].speaker_state === 'assigned');
    assert.equal(f.rows()[0].speaker_state, 'assigned');
  } finally { f.release(); await f.scheduler.close(); f.store.close(); }
});

test('a phrase Whisper also invents over silence stays private until its speaker check, even after correction', () => {
  assert.equal(suspectText('네.'), true);
  const pending = { raw_text: '네.', corrected_text: '네.', speaker_state: 'pending', speaker_turns: [] };
  assert.equal(publicSpeech(pending), false);
  assert.equal(publicSpeech({ ...pending, speaker_state: 'assigned', speaker_id: 1, speaker_turns: [{ start_ms: 0, end_ms: 900, speaker_id: 1 }] }), true);
  assert.equal(publicSpeech({ raw_text: '예산안을 심사하겠습니다.', speaker_state: 'pending', speaker_turns: [] }), true);
});
