import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMinutes } from '../src/minutes.mjs';
import { personKey } from '../src/person-key.mjs';
import { personIdentity } from '../src/speaker-decisions.mjs';
import { publicMinutes, minutesPage } from '../web/lib/model.mjs';

// 2026-12-25: 15 meetings whose post-meeting review named sentences from talking faces stored the face reference key
// (person:<role>:<name>). Their minutes had a speaker number of null, listed the same member twice, and failed the public
// data check, so the published copies stopped being updated.
const segment = (i, text) => ({ segment_id: 's' + i, session_id: 'one', timeline_epoch: 0, start_ms: i * 10000, end_ms: i * 10000 + 9000,
  raw_text: text, corrected_text: text, ai_corrected: true, version: 2, speaker_scope: 'scope', speaker_state: 'unknown', speaker_id: null });

test('the person key is the one every review step gives a name', () => {
  assert.equal(personKey('송영훈'), personIdentity({ name: '송영훈', role: 'member' }).key);
  assert.match(personKey('송영훈'), /^person-[0-9a-f]{24}:1$/);
  assert.notEqual(personKey('송영훈'), personKey('하성용'));
});

test('minutes with face names stored under the face reference key pass the public data check with one participant per person', () => {
  const sessions = [{ session_id: 'one', state: 'stopped', started_ms: Date.parse('2026-12-24T01:40:00Z') }];
  const segments = [segment(0, '질의하겠습니다.'), segment(1, '답변 바랍니다.'), segment(2, '추가로 질의합니다.'), segment(3, '감사합니다.'), segment(4, '정리합니다.')];
  const record = { id: 'f'.repeat(64), title: '1차 본회의', sources: [], stream_id: 'ch13' };
  const voice = { name: '송영훈', role: 'member', title: '의원', key: personKey('송영훈'), method: 'voice' };
  const face = { name: '송영훈', role: 'member', title: '의원', key: 'person:member:송영훈', method: 'face', via: 'sentence' };
  const other = { name: '하성용', role: 'member', title: '의원', key: 'person:member:하성용', method: 'face', via: 'group' };
  const finalSpeakers = { phase: 'partial', assigned: 3, unresolved: 2, assignments: { s0: voice, s1: other, s2: face, s3: null }, updated_ms: 1,
    parts: { s4: [{ start_ms: 40000, end_ms: 44000, text: '정리', ...other }, { start_ms: 44000, end_ms: 49000, text: '합니다.', key: null }] } };
  const value = buildMinutes(record, sessions, segments, [], { finalSpeakers });
  const keys = value.transcript.map(item => item.speaker_key);
  assert.deepEqual(keys, [personKey('송영훈'), personKey('하성용'), personKey('송영훈'), null, null]);
  for (const item of value.transcript) if (item.speaker_key) assert.ok(Number.isInteger(item.speaker_id) && item.speaker_id >= 1 && item.speaker_id <= 8);
  assert.deepEqual(value.participants.map(item => [item.label, item.paragraph_count]), [['송영훈', 2], ['하성용', 2]]);
  assert.ok(value.participants.every(item => Number.isInteger(item.speaker_id)));
  const published = publicMinutes({ ...value, publication_policy: 'ai-corrected-v1' });
  minutesPage(published);
  assert.equal(published.participants.length, 2);
  assert.doesNotMatch(JSON.stringify(published), /person:(?:member|official):/);
});
