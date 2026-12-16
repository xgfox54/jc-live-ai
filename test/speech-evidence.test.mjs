import test from 'node:test';
import assert from 'node:assert/strict';
import { nonSpeech, publicSpeech, stripInvented } from '../src/silence-filter.mjs';
import { digitalSilence, nearSilence, speechActivity } from '../src/speech-activity.mjs';
import { Store } from '../src/store.mjs';
import { Scheduler } from '../src/scheduler.mjs';

test('brief real speech and repeated thanks survive the silence filter', () => {
  const spoken = { speaker_state: 'assigned', speaker_turns: [{ start_ms: 0, end_ms: 700 }] };
  for (const text of ['네.', '감사합니다. 감사합니다.', '그.', '시청해 주셔서 감사합니다.'])
    assert.equal(nonSpeech(text, spoken), false, text);
});
test('missing, pending and failed diarization are not evidence of silence', () => {
  for (const state of [null, { speaker_state: 'pending' }, { speaker_state: 'unavailable' }])
    assert.equal(nonSpeech('감사합니다. 감사합니다.', state), false);
});

// One 20 ms tone at the given level inside a second of digital silence.
const burst = (dbfs, at = 0) => {
  const pcm = Buffer.alloc(32000); const amplitude = 32768 * 10 ** (dbfs / 20) * Math.SQRT2;
  for (let i = 0; i < 320; i++) pcm.writeInt16LE(Math.round(amplitude * Math.sin(i / 4)), at + i * 2);
  return pcm;
};
test('acoustic silence bypasses recognition while quiet speech and detector failure remain eligible', async () => {
  const store = new Store(':memory:'); let called = 0;
  const engine = { ready: true, metadata: {}, transcribe: async () => { called++; return { spans: [{ text: '감사합니다.' }], inference_ms: 1 }; }, stop: async () => {} };
  const scheduler = new Scheduler(store, engine, { chunkSeconds: 5, queueChunks: 8, speechGate: true });
  const activities = [{ state: 'silence', method: 'silero-vad' }, { state: 'speech', method: 'silero-vad' }, { state: 'unknown', method: 'silero-unavailable' }];
  scheduler.vad = { process: async () => activities.shift(), stop: async () => {} };
  // Quiet room tone above the -65 dBFS near-silence floor, so the detector result decides.
  const pcm = Buffer.alloc(32000); for (let n = 0; n < pcm.length; n += 2) pcm.writeInt16LE(n % 4 ? 400 : -400, n);
  try {
    const state = scheduler.start({ stream_id: 'ch0' });
    for (let seq = 0; seq < 15; seq++) scheduler.feed('ch0', { session_id: state.session_id, epoch: 0, seq, pcm });
    while (scheduler.busy) await new Promise(resolve => setImmediate(resolve));
    assert.equal(called, 2);
    assert.equal(scheduler.metrics.silence, 1);
    assert.deepEqual(store.segments({ stream: 'ch0' }).items.map(r => r.raw_text), ['감사합니다.', '감사합니다.']);
  } finally { await scheduler.close(); store.close(); }
});

test('pre-inference gate skips digital and near silence but not quiet speech or an uncertain tail', async () => {
  const faint = Buffer.alloc(32000); faint.writeInt16LE(12, 0);
  assert.equal(digitalSilence(faint), false);
  assert.deepEqual(speechActivity(faint, { speaker_state: 'unavailable' }, { start_ms: 0, end_ms: 1000 }), { state: 'silence', method: 'near-silence' });
  // Recess noise floors in council recordings stayed below -65 dBFS; recognized speech peaked at -61.7 dBFS or louder.
  assert.equal(nearSilence(burst(-70)), true); assert.equal(nearSilence(burst(-62)), false);
  const pcm = burst(-62);
  assert.equal(speechActivity(pcm, { speaker_state: 'unavailable' }, { start_ms: 0, end_ms: 1000 }).state, 'unknown');
  const tail = burst(-40, 31360);
  assert.equal(speechActivity(tail, { speaker_state: 'pending', speaker_turns: [], processed_until_ms: 1000 },
    { start_ms: 0, end_ms: 1000 }).state, 'unknown');
  const store = new Store(':memory:'); let called = 0;
  const engine = { ready: true, metadata: {}, transcribe: async () => { called++; return { spans: [{ text: '네.' }], inference_ms: 1 }; }, stop: async () => {} };
  const scheduler = new Scheduler(store, engine, { chunkSeconds: 5, queueChunks: 8, silenceRms: 0, speechGate: true });
  try {
    const state = scheduler.start({ stream_id: 'ch0' });
    for (let seq = 0; seq < 5; seq++) scheduler.feed('ch0', { session_id: state.session_id, epoch: 0, seq, pcm: Buffer.alloc(32000) });
    while (scheduler.busy) await new Promise(resolve => setImmediate(resolve));
    assert.equal(called, 0); assert.equal(store.segments({ stream: 'ch0' }).items.length, 0);
    scheduler.diarizer = { engine: { ready: true }, process: async () => ({ speaker_state: 'assigned', speaker_turns: [{ start_ms: 5000, end_ms: 5700 }] }), close: async () => {}, finish: async () => {} };
    // A recess noise floor is skipped even when the speaker check reports a voice.
    for (let seq = 5; seq < 10; seq++) scheduler.feed('ch0', { session_id: state.session_id, epoch: 0, seq, pcm: faint });
    while (scheduler.busy) await new Promise(resolve => setImmediate(resolve));
    assert.equal(called, 0); assert.equal(scheduler.metrics.near_silence, 1);
    for (let seq = 10; seq < 15; seq++) scheduler.feed('ch0', { session_id: state.session_id, epoch: 0, seq, pcm });
    while (scheduler.busy) await new Promise(resolve => setImmediate(resolve));
    assert.equal(called, 1); assert.equal(store.segments({ stream: 'ch0' }).items[0].raw_text, '네.');
  } finally { await scheduler.close(); store.close(); }
});

test('in an official recess only clear sound is recognized and invented courtesy phrases are dropped at once', async () => {
  // A second of tone at the given level: the council recess floor (-55 dBFS) or a speaker at the microphone (-30 dBFS).
  const tone = dbfs => { const pcm = Buffer.alloc(32000); const amplitude = 32768 * 10 ** (dbfs / 20) * Math.SQRT2;
    for (let i = 0; i < 16000; i++) pcm.writeInt16LE(Math.round(amplitude * Math.sin(i / 4)), i * 2); return pcm; };
  const store = new Store(':memory:'); const texts = ['시청해주셔서 감사합니다.', '회의를 속개하겠습니다.', '위원님 질의해 주십시오.']; let called = 0;
  const engine = { ready: true, metadata: {}, transcribe: async () => { called++; return { spans: [{ text: texts.shift() }], inference_ms: 1 }; }, stop: async () => {} };
  const scheduler = new Scheduler(store, engine, { chunkSeconds: 5, queueChunks: 8, speechGate: true });
  let recess = true; scheduler.inRecess = () => recess;
  const feed = async (state, from, pcm) => {
    for (let seq = from; seq < from + 5; seq++) scheduler.feed('ch0', { session_id: state.session_id, epoch: 0, seq, pcm });
    while (scheduler.busy) await new Promise(resolve => setImmediate(resolve));
  };
  try {
    const state = scheduler.start({ stream_id: 'ch0' });
    // Given a recess, the room floor above the near-silence level is not recognized
    await feed(state, 0, tone(-55));
    assert.equal(called, 0); assert.equal(scheduler.metrics.recess_quiet, 1);
    // Clear sound is recognized; an invented courtesy phrase is dropped, a resumption is kept
    await feed(state, 5, tone(-30)); await feed(state, 10, tone(-30));
    assert.equal(called, 2); assert.deepEqual(store.segments({ stream: 'ch0' }).items.map(item => item.raw_text), ['회의를 속개하겠습니다.']);
    // Outside a recess the same floor is not recognized either when no speaker result has found speech (quiet-chunk, the
    // waiting screen before a meeting on 2026-12-16); quiet speech that reaches -45 dBFS in a frame still is
    recess = false; await feed(state, 15, tone(-55));
    assert.equal(called, 2); assert.equal(scheduler.metrics.quiet_chunks, 1);
    await feed(state, 20, tone(-42));
    assert.equal(called, 3); assert.equal(store.segments({ stream: 'ch0' }).items.length, 2);
  } finally { await scheduler.close(); store.close(); }
});

test('a stored sentence without speech evidence whose recording stayed below -45 dBFS is not public speech', () => {
  const store = new Store(':memory:');
  try {
    store.saveSession({ session_id: 's1', stream_id: 'ch9', state: 'stopped' });
    const unknown = { speaker_state: 'unknown', speaker_turns: [], speech_activity: { state: 'unknown', method: 'unavailable-or-pending' } };
    const row = store.segment({ session_id: 's1', stream_id: 'ch9', start_ms: 0, end_ms: 9840, raw_text: '정답은?', ...unknown });
    assert.equal(nonSpeech(row.raw_text, row), false);
    store.annotateSoundLevel(row.segment_id, { loudest_dbfs: -47.1, sound_share: 0 });
    const marked = store.segments({ stream: 'ch9' }).items[0];
    assert.equal(marked.raw_text, '정답은?'); assert.equal(marked.version, row.version + 1); assert.equal(marked.sound_level.loudest_dbfs, -47.1);
    assert.equal(nonSpeech(marked.raw_text, marked), true);
    // Speech found by the speaker check wins over a quiet level
    assert.equal(nonSpeech('예산안', { ...marked, speech_activity: { state: 'speech', method: 'nemotron' } }), false);
  } finally { store.close(); }
});

test('the news closing line 이 시각 세계였습니다 is invented and leaves a sentence; alone it is not public speech', () => {
  assert.equal(stripInvented('추가 지리하실 의원님. 이 시각 세계였습니다.'), '추가 지리하실 의원님.');
  const row = { raw_text: '이 시각 세계였습니다.', corrected_text: '이 시각 세계였습니다.', ai_corrected: true,
    speaker_state: 'assigned', speaker_turns: [{ start_ms: 0, end_ms: 4000 }], speech_activity: { state: 'speech', method: 'nemotron' } };
  assert.equal(publicSpeech(row), false);
  assert.equal(stripInvented('이 시각 현재 세계 경제는'), '이 시각 현재 세계 경제는');
});
