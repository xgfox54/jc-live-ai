import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { FACE_MODELS } from '../src/face-review.mjs';

// Installs the models of the face check in the post-meeting speaker review (src/face-review.mjs) into bin/face-review.
// Usage: node scripts/setup-face-review.mjs. The Python packages (OpenCV, PyTorch) are in worker/speaker-review-requirements.txt
// and are installed by scripts/setup-speaker-review.mjs. Every file is checked against its pinned SHA-256 before it is kept.
const root = resolve('bin/face-review');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
for (const [name, model] of Object.entries(FACE_MODELS)) {
  const target = resolve(root, model.file);
  if (existsSync(target) && digest(readFileSync(target)) === model.sha256) { console.log('ok', name); continue; }
  const response = await fetch(model.url, { signal: AbortSignal.timeout(300000) });
  if (!response.ok) throw new Error(name + ' download failed: ' + response.status);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (digest(bytes) !== model.sha256) throw new Error(name + ' checksum mismatch');
  mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, bytes); console.log('installed', name, bytes.length);
}
