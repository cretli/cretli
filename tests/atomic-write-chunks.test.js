import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeJsonAtomic, writeTextAtomic } from '../lib/persist/atomic-write.js';

test('large text, buffers and JSON are written whole across chunk borders', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-chunks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'a.json');
  // A 3-byte character on an odd offset is split by a 1 MB border.
  const text = `x${'€'.repeat(900_000)}`;
  writeTextAtomic(file, text);
  assert.ok(fs.readFileSync(file, 'utf8') === text);
  writeTextAtomic(file, Buffer.from(text));
  assert.ok(fs.readFileSync(file, 'utf8') === text);
  writeJsonAtomic(file, { text }, 'utf8', { compact: true });
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).text === text);
  writeTextAtomic(file, '');
  assert.equal(fs.readFileSync(file, 'utf8'), '');
  writeTextAtomic(file, 'secret', 'utf8', { mode: 0o600 });
  assert.equal(fs.readFileSync(file, 'utf8'), 'secret');
  assert.deepEqual(fs.readdirSync(dir), ['a.json']);
});
