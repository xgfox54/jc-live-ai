import { readFileSync } from 'node:fs';
// Queries OSV for every locked npm (web, Cloudflare deploy tools) and crates.io (transcription worker) package.
const queries = [];
const seen = new Set();
for (const file of ['web/package-lock.json', 'cloudflare/package-lock.json']) {
  const lock = JSON.parse(readFileSync(file, 'utf8'));
  for (const [path, item] of Object.entries(lock.packages)) {
    const name = path.split('node_modules/').at(-1);
    if (!path || !item.version || seen.has(name + '@' + item.version)) continue;
    seen.add(name + '@' + item.version);
    queries.push({ package: { ecosystem: 'npm', name }, version: item.version });
  }
}
for (const block of readFileSync('worker/Cargo.lock', 'utf8').split('[[package]]').slice(1)) {
  const name = block.match(/name = "([^"]+)"/)?.[1]; const version = block.match(/version = "([^"]+)"/)?.[1];
  if (name && version && /source = "registry/.test(block)) queries.push({ package: { ecosystem: 'crates.io', name }, version });
}
const response = await fetch('https://api.osv.dev/v1/querybatch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ queries }) });
if (!response.ok) throw new Error('OSV ' + response.status);
const { results } = await response.json();
const hits = results.map((result, i) => ({ ...queries[i].package, version: queries[i].version, vulns: (result.vulns ?? []).map(v => v.id) })).filter(item => item.vulns.length);
console.log(JSON.stringify({ checked: queries.length, npm: queries.filter(q => q.package.ecosystem === 'npm').length, crates: queries.filter(q => q.package.ecosystem === 'crates.io').length, vulnerable: hits }, null, 1));
if (hits.length) process.exitCode = 1;

