import test from 'node:test';
import assert from 'node:assert/strict';
import { clipSpeaker, faceNames, enrollFaces, pickSentences } from '../src/face-review.mjs';
import { replayVideoSegments } from '../src/council.mjs';
import { personKey } from '../src/person-key.mjs';

const track = (key, similarity, talking, size = 0.12, second = 0.2) => ({ best: { key, similarity }, second: { key: 'person:member:other', similarity: second }, talking, size, vector: [1, 0] });
const people = { 'person:member:이정한': { name: '이정한', role: 'member', title: '의원' }, 'person:official:강애숙': { name: '강애숙', role: 'official', title: '경제활력국장' } };

test('a clip names the face scored most likely to be talking only when it matches one reference clearly', () => {
  // Split screen: the official answering (no reference) talks, the member listening is recognized.
  assert.equal(clipSpeaker({ tracks: [track('person:member:이정한', 0.70, -1.5), { ...track('person:official:x', 0.39, 0.8), second: { similarity: 0.38 } }] }), null);
  assert.equal(clipSpeaker({ tracks: [track('person:member:이정한', 0.70, 1.2), track('person:official:강애숙', 0.6, -2)] })?.key, 'person:member:이정한');
  // Below the talking line, too small (seated at the back), or too close to a second person: no name.
  assert.equal(clipSpeaker({ tracks: [track('person:member:이정한', 0.70, -0.1)] }), null);
  assert.equal(clipSpeaker({ tracks: [track('person:member:이정한', 0.70, 1.2, 0.03)] }), null);
  assert.equal(clipSpeaker({ tracks: [track('person:member:이정한', 0.50, 1.2, 0.12, 0.45)] }), null);
});

test('a voice group takes the person most of its checked sentences show talking, at least two and 70%', () => {
  const features = ['a', 'b', 'c', 'd', 'e'].map(id => ({ segment_id: id, cluster: 'v1', voiced_s: 4, purity: 0.95, mixed: false }));
  const clips = [{ segment_id: 'a', tracks: [track('person:official:강애숙', 0.6, 2)] }, { segment_id: 'b', tracks: [track('person:official:강애숙', 0.55, 1)] },
    { segment_id: 'c', tracks: [track('person:member:이정한', 0.6, -1)] }];
  const names = faceNames(clips, features, people);
  assert.equal(names.a.via, 'sentence'); assert.equal(names.d.name, '강애숙'); assert.equal(names.d.via, 'group'); assert.equal(names.c.name, '강애숙');
  // Named sentences take the review's person key; the reference key is kept beside it (2026-12-25).
  assert.equal(names.a.key, personKey('강애숙')); assert.equal(names.d.key, personKey('강애숙')); assert.equal(names.a.face_key, 'person:official:강애숙');
  assert.match(names.a.key, /^[A-Za-z0-9-]{0,40}:[1-8]$/);
  // Two people talking in a group's checked sentences: neither reaches 70%, so the group stays unnamed.
  const split = faceNames([...clips, { segment_id: 'c', tracks: [track('person:member:이정한', 0.6, 1)] }].slice(1), features, people);
  assert.equal(split.d, undefined); assert.equal(split.b.name, '강애숙');
});

test('faces are enrolled only for sentences named by evidence and only when one face clearly talks', () => {
  const confirmed = { a: { name: '강애숙', role: 'official', title: '경제활력국장' }, b: { name: '강애숙', role: 'official' }, c: { name: '강애숙', role: 'official' } };
  const clips = [{ segment_id: 'a', tracks: [track(null, 0, 2.5), track('person:member:이정한', 0.7, -3)] },
    { segment_id: 'b', tracks: [track(null, 0, 2.5), track('person:member:이정한', 0.7, 0.5)] },
    { segment_id: 'c', tracks: [track('person:member:이정한', 0.7, 3)] }, { segment_id: 'x', tracks: [track(null, 0, 3)] }];
  const profiles = enrollFaces(null, clips, confirmed, 'm1');
  assert.deepEqual(Object.keys(profiles.people), ['person:official:강애숙']);
  assert.deepEqual(profiles.people['person:official:강애숙'].vectors.map(item => item.segment_id), ['a']);
});

test('sentences are spread over voice groups and the sentences without one', () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({ segment_id: 's' + i, start_ms: i * 5000, end_ms: i * 5000 + 4000 }));
  const features = rows.slice(0, 30).map((row, i) => ({ segment_id: row.segment_id, cluster: i < 20 ? 'v1' : 'v2', voiced_s: 3, mixed: false }));
  const picked = pickSentences(rows, features, { perGroup: 4, unclustered: 3, maxClips: 100 });
  assert.equal(picked.length, 11); assert.equal(new Set(picked.map(row => row.segment_id)).size, 11);
});

test('the replay video segments keep the replay clock and refuse entries outside the replay folder', async () => {
  const base = 'https://vod.council.jeju.kr/vod/_definst_//2026/456/20261124_2_gyo/';
  const reply = text => ({ ok: true, body: [Buffer.from(text)] });
  const fetchImpl = async url => String(url).endsWith('playlist.m3u8') ? reply('#EXTM3U\nchunklist_w1.m3u8\n')
    : reply('#EXTM3U\n#EXTINF:13.5,\nmedia_w1_0.ts\n#EXTINF:9.9,\nmedia_w1_1.ts\n#EXT-X-ENDLIST\n');
  const segments = await replayVideoSegments(base + 'playlist.m3u8', { fetchImpl });
  assert.deepEqual(segments.map(item => [item.url.slice(base.length), item.start_ms, item.duration_ms]), [['media_w1_0.ts', 0, 13500], ['media_w1_1.ts', 13500, 9900]]);
  const outside = async url => String(url).endsWith('playlist.m3u8') ? reply('#EXTM3U\nchunklist_w1.m3u8\n') : reply('#EXTM3U\n#EXTINF:10,\n../other.ts\n#EXT-X-ENDLIST\n');
  await assert.rejects(replayVideoSegments(base + 'playlist.m3u8', { fetchImpl: outside }), /Unexpected replay playlist entry/);
});
