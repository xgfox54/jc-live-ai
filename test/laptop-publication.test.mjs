import test from 'node:test';
import assert from 'node:assert/strict';
import { archiveViewer, laptopArchive } from '../cloudflare/priority-routing.mjs';
import { laptopPublisher } from '../cloudflare/worker.mjs';
import { handoffKey } from '../src/handoff.mjs';

const id = letter => letter.repeat(64);
const memory = () => {
  const rows = new Map(); let next = 0;
  return { rows, read: async path => rows.get(path) ?? null, write: async (path, value) => { rows.set(path, { etag: 'e' + next++, value }); },
    exists: async path => rows.has(path), readView: async () => null, saveView: async () => {} };
};

test('laptop publications stay under laptop/ and fill only meetings the desktop has not published', async () => {
  const storage = memory();
  await laptopArchive(storage).write('minutes/' + id('a') + '.json', { document: { id: id('a'), from: 'laptop' } });
  assert.deepEqual([...storage.rows.keys()], ['laptop/minutes/' + id('a') + '.json']);
  storage.rows.set('site.json', { etag: 'desktop', value: { minutes_index: [{ id: id('b'), scheduled_at: '2026-12-08 10:00', from: 'desktop' }] } });
  storage.rows.set('laptop/site.json', { etag: 'laptop', value: { minutes_index: [{ id: id('a'), scheduled_at: '2026-12-09 16:00' },
    { id: id('b'), scheduled_at: '2026-12-08 10:00', from: 'laptop' }] } });
  const viewer = archiveViewer(storage, doc => doc);
  const index = (await viewer.read('site.json')).value.minutes_index;
  assert.deepEqual(index.map(item => item.id), [id('a'), id('b')]);
  assert.equal(index[1].from, 'desktop');
  assert.equal((await viewer.read('minutes/' + id('a') + '.json')).value.document.from, 'laptop');
  storage.rows.set('minutes/' + id('b') + '.json', { etag: 'x', value: { document: { from: 'desktop' } } });
  storage.rows.set('laptop/minutes/' + id('b') + '.json', { etag: 'y', value: { document: { from: 'laptop' } } });
  assert.equal((await viewer.read('minutes/' + id('b') + '.json')).value.document.from, 'desktop');
});

test('only the laptop publication key, distinct from the desktop key, selects laptop storage', () => {
  const request = secret => new Request('https://jc-live.xgfox54.workers.dev/api/sync', { method: 'POST', headers: { Authorization: 'Bearer ' + secret } });
  const env = { JC_SYNC_SECRET: id('d'), JC_LAPTOP_SYNC_SECRET: id('e') };
  assert.equal(laptopPublisher(request(id('e')), env), true);
  assert.equal(laptopPublisher(request(id('d')), env), false);
  assert.equal(laptopPublisher(request(id('e')), { ...env, JC_LAPTOP_SYNC_SECRET: undefined }), false);
  assert.equal(laptopPublisher(request(id('d')), { ...env, JC_LAPTOP_SYNC_SECRET: id('d') }), false);
});

test('a council HLS meeting shares its sentences under its broadcast ID, a YouTube broadcast under its video', () => {
  assert.equal(handoffKey({ kind: 'council', video_id: null, broadcast_id: id('c') }), id('c'));
  assert.equal(handoffKey({ kind: 'youtube', video_id: 'abcdefghijk', broadcast_id: id('c') }), 'abcdefghijk');
  assert.equal(handoffKey({ kind: 'capture', broadcast_id: id('c') }), null);
});

