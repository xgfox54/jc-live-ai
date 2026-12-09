import { committees, committeeForChannel, CHANNELS, GENERAL_CHANNEL, PLENARY_CHANNEL } from '../public/committees.mjs';

export const normalize = value => String(value ?? '').replace(/[\s·.ㆍ]/g, '');
// Plenary sessions go to the plenary channel; broadcasts without exactly one other match (joint meetings) go to channel 0.
const broadcastChannels = [PLENARY_CHANNEL, ...committees];
export function matchCommittee(record) {
  const exact = broadcastChannels.find(c => normalize(c.name) === normalize(record.committee));
  if (exact) return exact;
  const matches = broadcastChannels.filter(c => normalize(record.title).includes(normalize(c.name)));
  return matches.length === 1 ? matches[0] : GENERAL_CHANNEL;
}
export function initializeCommitteeChannels(store) {
  const existing = new Map(store.streams().map(stream => [stream.stream_id, stream]));
  for (const committee of CHANNELS) {
    if (existing.has(committee.stream_id)) continue;
    const stream = { stream_id: committee.stream_id, name: committee.name, committee_id: committee.id,
      kind: 'pending', approved: false, auto_start: false, page_url: '', video_id: null };
    store.saveStream(stream); store.event('stream', stream);
  }
}
export function namedCommitteeStream(stream) {
  const committee = committeeForChannel(stream.stream_id);
  return committee ? { ...stream, name: committee.name, committee_id: committee.id } : stream;
}
