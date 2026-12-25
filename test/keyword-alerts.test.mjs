import test from 'node:test';
import assert from 'node:assert/strict';
import { parseKeywords, matchKeywords, KEYWORD_LIMIT, readKeywordSettings, writeKeywordSettings } from '../public/keyword-alerts.mjs';

test('keyword settings enforce count, length and minimum size and drop spacing duplicates', () => {
  assert.deepEqual(parseKeywords(' 제2공항, 제2 공항\n버스 준공영제,, '), { keywords: ['제2공항', '버스 준공영제'] });
  assert.match(parseKeywords('가').error, /2자 이상/);
  assert.match(parseKeywords('가'.repeat(41)).error, /40자 이내/);
  assert.match(parseKeywords(Array.from({ length: KEYWORD_LIMIT + 1 }, (_, i) => '키워드' + i).join(',')).error, /20개까지/);
  assert.deepEqual(parseKeywords(''), { keywords: [] });
});

test('matching ignores spacing and letter case but not different words', () => {
  const keywords = ['제2공항', 'CCTV', '애월'];
  assert.deepEqual(matchKeywords('제2 공항 건설과 cctv 설치 예산', keywords), ['제2공항', 'CCTV']);
  assert.deepEqual(matchKeywords('공항 이용객 통계', keywords), []);
});

test('each broadcast keeps its own keywords and the earlier single list is only the starting list', () => {
  const legacy = JSON.stringify({ keywords: ['제2공항'], notify: true, sound: false });
  // The single list stored before 2026-12-25 starts every channel that has no list of its own.
  assert.deepEqual(readKeywordSettings(legacy, 'ch3'), { keywords: ['제2공항'], notify: true, sound: false });
  const saved = writeKeywordSettings(legacy, 'ch3', { keywords: ['애월', '버스'], notify: false, sound: true });
  assert.deepEqual(readKeywordSettings(saved, 'ch3'), { keywords: ['애월', '버스'], notify: false, sound: true });
  assert.deepEqual(readKeywordSettings(saved, 'ch7'), { keywords: ['제2공항'], notify: true, sound: false });
  // Clearing one channel keeps that channel empty and leaves the other channels unchanged.
  const cleared = writeKeywordSettings(saved, 'ch7', { keywords: [], notify: false, sound: true });
  assert.deepEqual(readKeywordSettings(cleared, 'ch7').keywords, []);
  assert.deepEqual(readKeywordSettings(cleared, 'ch3').keywords, ['애월', '버스']);
  assert.deepEqual(readKeywordSettings(cleared, 'ch9').keywords, ['제2공항']);
  // Nothing stored, a damaged value or an invalid list gives the defaults.
  for (const raw of [null, '{', '"x"', JSON.stringify({ version: 2, channels: { ch3: { keywords: ['가'] } } })])
    assert.deepEqual(readKeywordSettings(raw, 'ch3'), { keywords: [], notify: false, sound: true });
  assert.deepEqual(JSON.parse(writeKeywordSettings(null, 'ch1', { keywords: ['예산'], notify: false, sound: true })),
    { version: 2, channels: { ch1: { keywords: ['예산'], notify: false, sound: true } } });
});
