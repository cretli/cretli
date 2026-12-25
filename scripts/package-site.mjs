import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { generateOutputs } from './build-docs-site.mjs';
import { checkLinks, checkBudget } from './docs-site/check-site.mjs';
import { privacyIssues } from './docs-site/privacy.mjs';

const { outputs, errors } = generateOutputs();
const icon = fs.readFileSync('website/icon.svg', 'utf8');
errors.push(...privacyIssues('icon.svg', icon));
outputs.set('icon.svg', icon);
const images = JSON.parse(fs.readFileSync('website/docs/img/manifest.json', 'utf8'));
for (const { name, sha256 } of images) {
  if (!/^[a-z0-9-]+$/.test(name)) throw Error('Invalid image name');
  const file = 'docs/img/' + name + '.png';
  if (![...outputs.values()].some(html => typeof html === 'string' && html.includes('/img/' + name + '.png'))) continue;
  const bytes = fs.readFileSync('website/' + file);
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw Error('Image changed: ' + file);
  const ocr = spawnSync('tesseract', ['stdin', 'stdout'], { input: bytes, encoding: 'utf8' });
  if (ocr.status !== 0) throw Error('OCR unavailable or failed: ' + file);
  errors.push(...privacyIssues(file, ocr.stdout));
  outputs.set(file, bytes);
}
if (errors.length) throw Error(errors.join('\n'));
// The chat proxy mounts the preview under a per-session path.
if (process.argv.includes('--preview')) {
  for (const [file, html] of outputs) {
    if (!file.endsWith('.html')) continue;
    const prefix = '../'.repeat(file.split('/').length - 1) || './';
    outputs.set(file, html.replace(/\b(href|src)="\/(?!\/)/g, (_, attr) => attr + '="' + prefix));
  }
}
const dir = fs.mkdtempSync('site-output-');
try {
  for (const [file, content] of outputs) {
    const target = path.resolve(dir, file);
    if (!target.startsWith(path.resolve(dir) + path.sep)) throw Error('Invalid output path');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, { flag: 'wx' });
  }
  errors.push(...checkLinks(path.resolve(dir)).errors, ...checkBudget(path.resolve(dir)).errors);
  if (errors.length) throw Error(errors.join('\n'));
  console.log(dir);
} catch (error) {
  fs.rmSync(dir, { recursive: true, force: true });
  throw error;
}
