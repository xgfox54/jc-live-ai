import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';

// Builds the reference photographs for the face check of the post-meeting speaker review (src/face-review.mjs).
// Usage: node scripts/face-gallery.mjs [data/face-gallery]
// Council members come from the council's current member list. Senior officials (director level and above) come from
// officials.json in the same folder: one entry per person with the official page that shows the portrait. Photographs and
// the manifest stay in data/ (not in git); only official web pages are used as sources.
const folder = resolve(process.argv[2] ?? 'data/face-gallery'); const photos = join(folder, 'photos'); mkdirSync(photos, { recursive: true });
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36' };
const ALLOWED = /^https:\/\/(?:[a-z0-9-]+\.)*(?:council\.jeju\.kr|jeju\.go\.kr|jejusi\.go\.kr|seogwipo\.go\.kr)\//;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
async function get(url, binary = false) {
  if (!ALLOWED.test(url)) throw new Error('Not an official address: ' + url);
  const response = await fetch(url, { headers: UA, redirect: 'follow', signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(response.status + ' ' + url);
  if (!ALLOWED.test(response.url)) throw new Error('Redirected away from the official site: ' + response.url);
  return binary ? Buffer.from(await response.arrayBuffer()) : response.text();
}
const imageType = bytes => bytes[0] === 0xff && bytes[1] === 0xd8 ? 'jpg' : bytes.subarray(1, 4).toString() === 'PNG' ? 'png'
  : bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP' ? 'webp' : bytes.subarray(0, 3).toString() === 'GIF' ? 'gif' : null;

const checked_at = new Date().toISOString(); const people = [];
const listUrl = 'https://www.council.jeju.kr/cmember/active/name.do';
const html = await get(listUrl);
for (const item of html.matchAll(/<li>\s*<p class="img"><a href="\/member\/([a-z0-9_]+)\/index\.do"[^>]*><img src="(\/upload\/member\/[a-f0-9-]+\.(?:jpg|png))" alt="([가-힣]{2,4}) 사진"/gi))
  people.push({ key: 'member:' + item[1], name: item[3], role: 'member', title: '의원', org: '제주특별자치도의회',
    photo_source: 'https://www.council.jeju.kr' + item[2], page_url: 'https://www.council.jeju.kr/member/' + item[1] + '/index.do' });
if (people.length < 40) throw new Error('The council member list was not recognized: ' + people.length + ' members');
const officialsFile = join(folder, 'officials.json');
const officials = existsSync(officialsFile) ? JSON.parse(readFileSync(officialsFile, 'utf8')) : [];
for (const official of officials) {
  if (!official.photo_url) continue;
  people.push({ key: 'official:' + official.org + ':' + official.name, name: official.name, role: 'official', title: official.title, org: official.org,
    photo_source: official.photo_url, page_url: official.page_url, note: official.note ?? null });
}
const manifest = [];
for (const person of people) {
  try {
    const bytes = await get(person.photo_source, true); const type = imageType(bytes);
    if (!type || bytes.length < 2000) throw new Error('not a photograph (' + bytes.length + ' bytes)');
    const file = 'photos/' + digest(person.key).slice(0, 16) + '.' + type; writeFileSync(join(folder, file), bytes);
    manifest.push({ ...person, file, sha256: digest(bytes), bytes: bytes.length, checked_at });
  } catch (error) { manifest.push({ ...person, file: null, error: error.message, checked_at }); }
}
writeFileSync(join(folder, 'manifest.json'), JSON.stringify({ checked_at, sources: [listUrl, ...new Set(officials.map(item => item.page_url).filter(Boolean))], people: manifest }, null, 1));
const ok = manifest.filter(item => item.file);
console.log(JSON.stringify({ members: ok.filter(item => item.role === 'member').length, officials: ok.filter(item => item.role === 'official').length,
  failed: manifest.filter(item => !item.file).map(item => item.key + ' ' + item.error) }));

