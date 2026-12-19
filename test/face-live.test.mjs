import test from 'node:test';
import assert from 'node:assert/strict';
import { FaceLive, clipDecision, numberName, playlistEntries } from '../src/face-live.mjs';
import { Store } from '../src/store.mjs';
import { viewerSegment, viewerLiveSegment } from '../src/viewer.mjs';
import { publicSegment } from '../web/lib/model.mjs';

const official = { name: '강애숙', role: 'official', title: '경제활력국장' };
const member = { name: '이정한', role: 'member', title: '의원' };

test('a live clip names the sentence its middle falls in', () => {
  const decisions = [{ session_id: 's1', mid_ms: 12_000, similarity: 0.6, identity: official }, { session_id: 's1', mid_ms: 40_000, similarity: 0.7, identity: member }];
  assert.equal(clipDecision(decisions, { session_id: 's1', start_ms: 10_000, end_ms: 20_000 }).identity.name, '강애숙');
  assert.equal(clipDecision(decisions, { session_id: 's1', start_ms: 20_000, end_ms: 30_000 }), null);
  assert.equal(clipDecision(decisions, { session_id: 's2', start_ms: 10_000, end_ms: 20_000 }), null);
});

test('a live speaker number takes a name only from two or more recent agreeing checks', () => {
  const now = 1_000_000; const vote = (identity, ago) => ({ key: identity.name, identity, at: now - ago });
  assert.equal(numberName([vote(official, 10_000)], now), null);
  assert.equal(numberName([vote(official, 60_000), vote(official, 10_000)], now).name, '강애숙');
  // The number went to another person: the latest check disagrees, so the number is not named.
  assert.equal(numberName([vote(official, 90_000), vote(official, 60_000), vote(member, 10_000)], now), null);
  // Checks older than five minutes do not count.
  assert.equal(numberName([vote(official, 400_000), vote(official, 10_000)], now), null);
});

test('live playlist entries keep their media sequence numbers', () => {
  const entries = playlistEntries('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:3502\n#EXTINF:1.0,\nhttps://example.googlevideo.com/a\n#EXTINF:1.0,\nb.ts\n', 'https://vod.council.jeju.kr/live/XHC031/chunklist.m3u8');
  assert.deepEqual(entries.map(item => [item.sequence, item.duration_ms]), [[3502, 1000], [3503, 1000]]);
  assert.equal(entries[1].url, 'https://vod.council.jeju.kr/live/XHC031/b.ts');
});

test('live names reach stored sentences, the viewer and the public data; a number named by checks names its next sentences', () => {
  const store = new Store(':memory:');
  try {
    store.saveSession({ session_id: 's1', stream_id: 'ch2', state: 'running' });
    const add = (start, id) => store.segment({ session_id: 's1', stream_id: 'ch2', start_ms: start, end_ms: start + 9000, raw_text: '답변드리겠습니다 ' + start,
      speaker_state: 'assigned', speaker_scope: 'scope1', speaker_id: id, speaker_turns: [{ start_ms: 0, end_ms: 9000, speaker_id: id }] });
    const live = new FaceLive({ store, scheduler: { states: () => [] }, config: { faceLive: false }, review: { get: () => null }, registry: null });
    const first = add(0, 3); const second = add(10_000, 3);
    live.decisions.push({ session_id: 's1', mid_ms: 4000, key: 'a', similarity: 0.6, at: Date.now(), identity: { ...official, via: 'clip', similarity: 0.6 } },
      { session_id: 's1', mid_ms: 14_000, key: 'a', similarity: 0.62, at: Date.now(), identity: { ...official, via: 'clip', similarity: 0.62 } });
    live.apply(first); live.apply(second);
    const later = add(20_000, 3); live.apply(later);
    const rows = store.segments({ stream: 'ch2' }).items;
    assert.deepEqual(rows.map(row => [row.live_speaker?.name, row.live_speaker?.via]), [['강애숙', 'clip'], ['강애숙', 'clip'], ['강애숙', 'speaker-number']]);
    // Another number in the same scope stays unnamed.
    const other = add(30_000, 4); live.apply(other); assert.equal(store.segments({ stream: 'ch2' }).items.at(-1).live_speaker, undefined);
    store.correct(rows[0].segment_id, { version: rows[0].version, origin: 'ai', text: '답변드리겠습니다.' });
    const corrected = store.segments({ stream: 'ch2' }).items[0];
    const shown = viewerSegment(corrected); assert.equal(shown.speaker_name, '강애숙'); assert.equal(shown.speaker_role, 'official');
    assert.equal(publicSegment(shown).speaker_name, '강애숙');
    assert.equal(viewerLiveSegment({ ...rows[1], live_preview: true }).speaker_name, '강애숙');
    // A sentence without a live name publishes exactly as before.
    const plain = viewerSegment({ ...corrected, live_speaker: undefined }); assert.equal('speaker_name' in publicSegment(plain), false);
    assert.throws(() => store.annotateLiveSpeaker(rows[0].segment_id, { name: '', role: 'official' }));
  } finally { store.close(); }
});
