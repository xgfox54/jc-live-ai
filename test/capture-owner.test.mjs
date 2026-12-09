import test from 'node:test';
import assert from 'node:assert/strict';
import { mediaKey, plannedStart, captureOwner } from '../src/capture-owner.mjs';

const at = time => Date.parse('2026-12-09T' + time + ':00+09:00');
const stream = 'https://vod.council.jeju.kr/live/XHC011/';
// The two records of 9 December 2026: the plenary retitled to 21:30 (its detail page kept 14:00) and the 4·3 committee at 16:00.
const plenary = { title: '[21:30] 7차 본회의', scheduled_at: '2026-12-09 14:00' };
const committee = { title: '7차 4·3특별위원회', scheduled_at: '2026-12-09 16:00' };

test('requests of one council stream share a media key; another stream or a YouTube video does not', () => {
  assert.equal(mediaKey({ kind: 'council', media_url: stream + 'playlist.m3u8' }), mediaKey({ kind: 'council', media_url: stream + 'chunklist_w123.m3u8?x=1' }));
  assert.notEqual(mediaKey({ kind: 'council', media_url: stream + 'playlist.m3u8' }), mediaKey({ kind: 'council', media_url: 'https://vod.council.jeju.kr/live/XHC021/playlist.m3u8' }));
  assert.equal(mediaKey({ kind: 'youtube', video_id: 'abcdefghijk' }), 'youtube:abcdefghijk');
  assert.equal(mediaKey({ kind: 'capture' }), null);
});

test('a time in the listed title replaces the detail page time', () => {
  assert.equal(plannedStart(plenary), at('21:30'));
  assert.equal(plannedStart(committee), at('16:00'));
  assert.equal(plannedStart({ title: '공식 방송' }), null);
});

test('one channel collects the stream the plenary and the 4·3 committee shared on 9 December', () => {
  const candidates = [{ stream_id: 'ch0', record: plenary, active: false }, { stream_id: 'ch11', record: committee, active: false }];
  // At 15:39 the plenary is planned for 21:30 and the committee starts within 30 minutes.
  assert.equal(captureOwner(candidates, at('15:39')).stream_id, 'ch11');
  // With the old 14:00 title the committee is still the later planned meeting.
  assert.equal(captureOwner([{ ...candidates[0], record: { title: '7차 본회의', scheduled_at: '2026-12-09 14:00' } }, candidates[1]], at('15:39')).stream_id, 'ch11');
  // From 21:00 the plenary starts within 30 minutes and is the later planned meeting.
  assert.equal(captureOwner(candidates, at('21:20')).stream_id, 'ch0');
  assert.equal(captureOwner([candidates[0]], at('21:20')).stream_id, 'ch0');
});

test('a running collection is handed over only after the other meeting has started', () => {
  const morning = { title: '예산결산특별위원회', scheduled_at: '2026-12-09 10:00' };
  const running = [{ stream_id: 'ch9', record: morning, active: true }, { stream_id: 'ch11', record: committee, active: false }];
  assert.equal(captureOwner(running, at('15:45')).stream_id, 'ch9');
  assert.equal(captureOwner(running, at('16:00')).stream_id, 'ch11');
  // At the same planned time a committee channel comes before channel 0.
  assert.equal(captureOwner([{ stream_id: 'ch0', record: committee, active: false }, { stream_id: 'ch11', record: committee, active: false }], at('16:00')).stream_id, 'ch11');
});

