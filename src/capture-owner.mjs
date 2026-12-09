// One live media address is collected by one channel only. On 2026-12-09 the council stream XHC011 carried the 4·3특별위원회
// meeting from 16:00 while the plenary record (originally 14:00, retitled "[21:30] 7차 본회의") resolved to the same address,
// so channel 0 and channel 11 both collected the meeting.

// A meeting starting within this time may take a stream that is already on air (the council starts broadcasts early).
export const LOOKAHEAD_MS = 30 * 60_000;

// The address shared by all requests of one broadcast: the YouTube video, or the HLS path without the playlist file name
// (playlist.m3u8 and the per-request chunklist name).
export function mediaKey(stream) {
  if (stream?.kind === 'youtube') return stream.video_id ? 'youtube:' + stream.video_id : null;
  if (stream?.kind !== 'council' || !stream.media_url) return null;
  try {
    const url = new URL(stream.media_url);
    return 'hls:' + url.host.toLowerCase() + url.pathname.replace(/\/[^/]*\.m3u8$/i, '');
  } catch { return null; }
}

// Planned start in ms. A time in the listed title ("[21:30] 7차 본회의") is newer than the detail page's 일시, which kept 14:00.
export function plannedStart(record) {
  const date = record?.part_date ?? String(record?.scheduled_at ?? '').match(/^\d{4}-\d{2}-\d{2}/)?.[0];
  const time = String(record?.display_title || record?.title || '').match(/^\s*\[(\d{1,2}):(\d{2})\]/)
    ?? String(record?.scheduled_at ?? '').match(/\s(\d{1,2}):(\d{2})/);
  if (!date || !time) return null;
  const value = Date.parse(date + 'T' + time[1].padStart(2, '0') + ':' + time[2] + ':00+09:00');
  return Number.isFinite(value) ? value : null;
}

// candidates: [{ stream_id, record, active }] sharing one media key. The owner is the meeting planned latest among those
// started or starting within LOOKAHEAD_MS (a committee channel before channel 0 at the same time). A running collection
// keeps the stream until another meeting's planned start has passed, so a meeting running over its time keeps its end.
export function captureOwner(candidates, now) {
  const ranked = candidates.map(item => ({ ...item, start: plannedStart(item.record) }));
  const order = (a, b) => (b.start ?? -Infinity) - (a.start ?? -Infinity) || Number(a.stream_id === 'ch0') - Number(b.stream_id === 'ch0')
    || a.stream_id.localeCompare(b.stream_id);
  const due = ranked.filter(item => item.start === null || item.start <= now + LOOKAHEAD_MS).sort(order);
  const best = due[0] ?? [...ranked].sort((a, b) => a.start - b.start || order(a, b))[0];
  const current = ranked.find(item => item.active);
  if (current && best && best.stream_id !== current.stream_id && !(best.start !== null && best.start <= now)) return current;
  return best ?? null;
}
