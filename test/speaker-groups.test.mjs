import test from 'node:test';
import assert from 'node:assert/strict';
import { groupNames, cutText, sentenceParts, groupIdentities, updateProfiles, profileMatches } from '../src/speaker-acoustics.mjs';

const unit = i => Array.from({ length: 8 }, (_, k) => +(k === i));
const feature = (id, cluster, extra = {}) => ({ segment_id: id, session_id: 's', cluster: 's:' + cluster, purity: 1, voiced_s: 6, mixed: false, vector: unit(0), ...extra });
const identity = (name, evidence) => ({ name, role: 'member', title: '위원', key: 'person-' + name, evidence_id: evidence, evidence_kind: 'self' });

test('a voice group is named only by two separate pieces of evidence, and then names its other clean sentences', () => {
  const features = ['a', 'b', 'c', 'd'].map(id => feature(id, 'voice-1'));
  // Two reviewed sentences resting on one introduction do not name the group (2026-12-15: 69 wrong sentences on the gold).
  assert.deepEqual(groupNames(features, { a: identity('강영아', 'intro'), b: identity('강영아', 'intro') }), {});
  const named = groupNames(features, { a: identity('강영아', 'intro'), b: identity('강영아', 'call') });
  assert.equal(named.c.name, '강영아'); assert.equal(named.d.via, 'group');
});

test('a sentence holding a change of voice is split at the change, and the corrected text is cut where each part ends', () => {
  assert.deepEqual(cutText('국장님, 예산은 얼마입니까? 예, 삼억 원입니다.', ['국장님 예산은 얼마입니까', '예 3억 원입니다']),
    ['국장님, 예산은 얼마입니까?', '예, 삼억 원입니다.']);
  const features = [feature('q1', 'voice-1'), feature('q2', 'voice-1'), feature('a1', 'voice-2'), feature('a2', 'voice-2')];
  const identities = groupIdentities(features, { q1: identity('김태현', 'x'), q2: identity('김태현', 'y'), a1: { ...identity('변영근', 'u'), role: 'official' }, a2: { ...identity('변영근', 'v'), role: 'official' } });
  const row = { segment_id: 'm', start_ms: 0, end_ms: 10000, corrected_text: '국장님, 예산은 얼마입니까? 예, 삼억 원입니다.',
    recognized_spans: [{ start_ms: 0, end_ms: 4000, text: '국장님 예산은 얼마입니까' }, { start_ms: 4200, end_ms: 9000, text: '예 3억 원입니다' }] };
  const turns = [{ start_ms: 0, end_ms: 4100, cluster: 's:voice-1' }, { start_ms: 4100, end_ms: 9500, cluster: 's:voice-2' }];
  const parts = sentenceParts(row, { ...feature('m', 'voice-1', { mixed: true }), turns }, identities);
  assert.deepEqual(parts.map(part => [part.name, part.text]), [['김태현', '국장님, 예산은 얼마입니까?'], ['변영근', '예, 삼억 원입니다.']]);
});

test('voices are remembered only from rule evidence and match only people on the next meeting roster', () => {
  const features = [feature('a', 'voice-1'), feature('b', 'voice-1'), feature('c', 'voice-2', { vector: unit(3) })];
  const assignments = { a: identity('이경심', 'x'), b: identity('이경심', 'y'), c: { ...identity('김태현', 'v'), evidence_kind: undefined, method: 'same-meeting-voice' } };
  const profiles = updateProfiles(null, features, assignments, 'meeting-1');
  assert.deepEqual(Object.keys(profiles.people), ['이경심']);
  const next = [feature('n1', 'voice-9')];
  assert.equal(profileMatches(next, profiles, [{ name: '이경심', role: 'member', title: '위원장' }]).n1.name, '이경심');
  assert.deepEqual(profileMatches(next, profiles, [{ name: '강영아', role: 'member', title: '위원' }]), {});
});

