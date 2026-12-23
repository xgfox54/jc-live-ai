// Standby controller for a laptop that transcribes only while the desktop is down (docs/LAPTOP-STANDBY.md).
// It asks the Worker whether the desktop answers (every 60 seconds; every 15 seconds after an unanswered check and while
// the laptop transcribes), writes the lease the engine checks, starts the engine after 60 seconds of confirmed desktop
// silence and shuts it down when the desktop answers again.
// Usage: node scripts/standby/laptop-standby.mjs [config.local.json]
import { readFileSync, writeFileSync, openSync, closeSync, mkdirSync, renameSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { StandbyPolicy, checkInterval } from './standby-policy.mjs';
import { CLOUDFLARE_SITE } from '../../src/sites.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const configPath = resolve(root, process.argv[2] ?? 'config.local.json');
const config = JSON.parse(readFileSync(configPath, 'utf8'));
// The laptop engine runs only while the desktop does not answer. It may publish ended meetings with the laptop publication key
// (publisher 'laptop'), which the Worker keeps apart from the desktop's documents; never with the desktop's key.
if (config.cloudSyncFiles?.length || (config.cloudSyncFile
  && JSON.parse(readFileSync(resolve(root, config.cloudSyncFile), 'utf8')).publisher !== 'laptop'))
  throw new Error('Standby engine publishes only with the laptop publication key');
if (!config.standbyLeaseFile) throw new Error('Set standbyLeaseFile in the standby engine configuration');
const site = process.env.JC_LIVE_SITE ?? CLOUDFLARE_SITE;
const state = resolve(root, 'data/standby'); mkdirSync(state, { recursive: true });
const token = JSON.parse(readFileSync(resolve(root, config.tokenFile), 'utf8')).adminToken;
const secret = readFileSync(resolve(state, 'gateway.secret'), 'utf8').trim();
const leasePath = resolve(root, config.standbyLeaseFile);
const restartFlag = resolve(state, 'restart-tunnel.flag');
const engine = 'http://127.0.0.1:' + (config.port ?? 4320);
const policy = new StandbyPolicy();
let child = null, lastRole = '', lastPath = '', pathFailures = 0, stopping = false;
// The engine and the gateway read the lease every two seconds. It is written to a temporary file and renamed, so a reader
// never sees half of it; a rename refused for a moment (the file is being read) is tried again after 20 ms.
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function writeLease(value) {
  const text = JSON.stringify(value); const temporary = leasePath + '.tmp';
  writeFileSync(temporary, text);
  for (let attempt = 0; ; attempt++) {
    try { renameSync(temporary, leasePath); return; }
    catch (error) {
      if (attempt < 5 && ['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) { pause(20); continue; }
      writeFileSync(leasePath, text); return;
    }
  }
}
async function tick() {
  let desktop = null, laptopPath = null;
  const nonce = randomBytes(16).toString('hex');
  try {
    const response = await fetch(site + '/api/failover', { headers: { 'X-JC-Laptop-Key': secret, 'X-JC-Nonce': nonce },
      redirect: 'error', signal: AbortSignal.timeout(10000) });
    if (response.ok) {
      const data = await response.json();
      // A fresh answer echoes this check's nonce. A Worker from before 2026-12-23 sends none; its answer counts when the two
      // clocks agree within 20 seconds.
      const fresh = data.nonce !== undefined ? data.nonce === nonce
        : Number.isFinite(data.checked_ms) && Math.abs(Date.now() - data.checked_ms) < 20000;
      if (typeof data.desktop_ready === 'boolean' && fresh) desktop = data.desktop_ready;
      if (fresh && typeof data.laptop_path === 'string') laptopPath = data.laptop_path;
    }
  } catch (error) { if (!(error instanceof Error)) throw error; }
  const active = policy.observe(desktop, Date.now());
  const role = active ? 'laptop' : desktop === true ? 'desktop' : 'waiting';
  writeLease({ role, desktop_ready: desktop, laptop_path: laptopPath, checked_ms: Date.now(), valid_until: active ? Date.now() + 25000 : 0 });
  if (role !== lastRole) { console.log(JSON.stringify({ event: 'standby.role', role, at: new Date().toISOString() })); lastRole = role; }
  // The Worker could not reach this laptop's gateway in three checks in a row: ensure-standby.ps1 starts the tunnel again.
  if (laptopPath !== null && laptopPath !== lastPath) { console.log(JSON.stringify({ event: 'standby.path', path: laptopPath, at: new Date().toISOString() })); lastPath = laptopPath; }
  pathFailures = laptopPath === 'unreachable' ? pathFailures + 1 : laptopPath === null ? pathFailures : 0;
  if (pathFailures >= 3 && !existsSync(restartFlag)) {
    writeFileSync(restartFlag, new Date().toISOString()); pathFailures = 0;
    console.error(JSON.stringify({ event: 'standby.path_unreachable', action: 'tunnel restart requested', at: new Date().toISOString() }));
  }
  let running = false;
  try { running = (await fetch(engine + '/health/live', { signal: AbortSignal.timeout(2000) })).ok; }
  catch (error) { if (!(error instanceof Error)) throw error; }
  if (!active && running) {
    const response = await fetch(engine + '/api/admin/shutdown', { method: 'POST', headers: { Authorization: 'Bearer ' + token },
      redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error('Standby shutdown HTTP ' + response.status);
  }
  if (active && !running && !child) {
    const out = openSync(resolve(state, 'engine.out.log'), 'a'), err = openSync(resolve(state, 'engine.err.log'), 'a');
    child = spawn(process.execPath, ['src/main.mjs', configPath], { cwd: root, windowsHide: true, stdio: ['ignore', out, err] });
    closeSync(out); closeSync(err);
    child.once('error', error => { console.error(JSON.stringify({ event: 'standby.start_failed', error: error.message })); child = null; });
    child.once('exit', () => { child = null; });
  }
  return checkInterval(active, desktop);
}
process.on('SIGINT', () => { stopping = true; });
process.on('SIGTERM', () => { stopping = true; });
while (!stopping) {
  let wait = 15000;
  try { wait = await tick(); }
  catch (error) {
    if (!(error instanceof Error)) throw error;
    // A failed check never ends an active laptop's lease here; the lease runs out by itself 25 seconds after its last renewal.
    if (!policy.active) writeLease({ role: 'waiting', valid_until: 0 });
    console.error(JSON.stringify({ event: 'standby.check_failed', error: error.message }));
  }
  await new Promise(resolve => setTimeout(resolve, wait));
}
