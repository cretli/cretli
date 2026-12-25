import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HINT = 'use `details.cr-disclosure` (components/ui/cr-disclosure.js) or `cr-collapsible`';

function sources(dir, pattern) {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && pattern.test(entry.name))
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)));
}
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const withoutComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const scripts = sources('app_front', /\.js$/).filter((file) => !file.includes('node_modules'));
const lineOf = (text, index) => text.slice(0, index).split('\n').length;

test('every native details element uses the shared disclosure look', () => {
  const bare = [];
  for (const file of [...scripts, 'public/index.html']) {
    // Blank comments out instead of removing them, so reported lines stay right.
    const text = read(file).replace(/\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, ' '));
    for (const match of text.matchAll(/<details(?=[\s>])[^>]*/g)) {
      if (!/class="[^"]*\bcr-disclosure\b/.test(match[0])) bare.push(`${file}:${lineOf(text, match.index)}`);
    }
    for (const match of text.matchAll(/createElement\(['"]details['"]\)/g)) {
      const next = text.slice(match.index, match.index + 300);
      if (!/\bcr-disclosure\b/.test(next)) bare.push(`${file}:${lineOf(text, match.index)}`);
    }
  }
  assert.deepEqual(bare, [], `bare <details> shows the browser arrow; ${HINT}`);
});

test('no text arrows stand in for a chevron', () => {
  const files = [...scripts, ...sources('app_front', /\.scss$/).filter((file) => !file.includes('node_modules')), 'public/index.html'];
  const found = files.filter((file) => /[▸▾▶▼►◀◂▴▲◄▿▹]/.test(withoutComments(read(file))));
  assert.deepEqual(found, [], `draw the chevron or use an mdi icon; ${HINT}`);
});

test('shadow-root components bring the disclosure styles with them', () => {
  const missing = scripts.filter((file) => {
    const text = read(file);
    return /static styles/.test(text) && /<details[^>]*cr-disclosure/.test(text) && !/\bdisclosureStyles\b/.test(text);
  });
  assert.deepEqual(missing, [], 'the global sheet does not reach a shadow root; add disclosureStyles to static styles');
});
