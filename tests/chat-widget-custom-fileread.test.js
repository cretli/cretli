/**
 * Bounded, non-blocking reads of package files (review finding 2): a FIFO swapped in for a file
 * never blocks, an oversized file is rejected without allocating beyond the cap, and a file that
 * grows between the fstat and the read is rejected.
 */
import './helpers/isolated-data-dir.js';
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readRegularFileBounded } from '../lib/chat-widgets/custom/package.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-custom-read-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const canFifo = process.platform !== 'win32';

describe('readRegularFileBounded', () => {
  it('reads a regular file and rejects a directory', () => {
    const file = path.join(root, 'a.txt');
    fs.writeFileSync(file, 'hello');
    assert.equal(readRegularFileBounded(file, 100).toString(), 'hello');
    assert.throws(() => readRegularFileBounded(root, 100));
  });

  it('does not block on a FIFO in place of a file', { skip: !canFifo }, () => {
    const fifo = path.join(root, 'pipe');
    execFileSync('mkfifo', [fifo]);
    // A blocking open(2) would hang this child until the timeout kills it (non-zero exit).
    const script = `import { readRegularFileBounded } from ${JSON.stringify(new URL('../lib/chat-widgets/custom/package.js', import.meta.url).href)};
      try { readRegularFileBounded(${JSON.stringify(fifo)}, 100); process.exit(2); } catch (e) { process.exit(e.message === 'not_regular_file' ? 0 : 3); }`;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 4000, stdio: 'pipe' });
  });

  it('readPackageFiles reports a FIFO as an error without blocking', { skip: !canFifo }, () => {
    const dir = path.join(root, 'pkg-fifo');
    fs.mkdirSync(dir);
    execFileSync('mkfifo', [path.join(dir, 'x.html')]);
    const script = `import { readPackageFiles } from ${JSON.stringify(new URL('../lib/chat-widgets/custom/package.js', import.meta.url).href)};
      const r = readPackageFiles(${JSON.stringify(fs.realpathSync(dir))}); process.exit(r.errors.length === 1 ? 0 : 3);`;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 4000, stdio: 'pipe' });
  });

  it('rejects a file over the cap without reading past cap + 1 bytes', () => {
    const file = path.join(root, 'big.bin');
    fs.writeFileSync(file, Buffer.alloc(300_000, 1));
    assert.throws(() => readRegularFileBounded(file, 1000), /file_too_large/);
    // Size on disk is within the limit at fstat time, then it grows far beyond: the loop stops at cap + 1.
    const growing = path.join(root, 'grow-big.bin');
    fs.writeFileSync(growing, Buffer.alloc(10, 1));
    const reads = [];
    const realRead = fs.readSync;
    fs.readSync = (fd, buffer, ...rest) => { reads.push(buffer.length); return realRead(fd, buffer, ...rest); };
    try {
      assert.throws(() => readRegularFileBounded(growing, 100, { afterFstat: () => fs.appendFileSync(growing, Buffer.alloc(5_000_000, 2)) }), /file_too_large/);
    } finally {
      fs.readSync = realRead;
    }
    assert.ok(reads.reduce((sum, n) => sum + n, 0) <= 101, `allocated ${reads.reduce((sum, n) => sum + n, 0)} bytes for a 100 byte cap`);
  });

  it('rejects a file that grows between the fstat and the read', () => {
    const file = path.join(root, 'grow.txt');
    fs.writeFileSync(file, 'abc');
    assert.throws(() => readRegularFileBounded(file, 100, { afterFstat: () => fs.appendFileSync(file, 'more bytes') }), /changed/);
  });

  it('rejects a symlink and an unexpected inode', () => {
    const target = path.join(root, 'target.txt');
    fs.writeFileSync(target, 'x');
    const link = path.join(root, 'link.txt');
    fs.symlinkSync(target, link);
    assert.throws(() => readRegularFileBounded(link, 100));
    assert.throws(() => readRegularFileBounded(target, 100, { expectIno: fs.statSync(target).ino + 1 }), /changed/);
  });
});
