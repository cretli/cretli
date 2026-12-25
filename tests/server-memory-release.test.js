import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createMemoryRelease, startMemoryRelease, unaccountedBytes } from '../lib/server-health/memory-release.js';

const MB = 1024 * 1024;

function setup() {
  const state = { excess: 0, at: 0 };
  /** @type {boolean[]} */
  const modes = [];
  /** @type {string[]} */
  const lines = [];
  const release = createMemoryRelease({
    readMemory: () => ({ rss: (1200 + state.excess) * MB, heapTotal: 1000 * MB, external: 200 * MB }),
    setReduceMode: (on) => modes.push(on),
    now: () => state.at,
    log: (line) => lines.push(line),
  });
  return { state, modes, lines, release };
}

test('buffers and the main heap are not counted as unused memory', () => {
  assert.equal(unaccountedBytes({ rss: 10, heapTotal: 6, external: 1 }), 3);
  assert.equal(unaccountedBytes({ rss: 5, heapTotal: 6, external: 1 }), 0);
});

test('a small surplus is left alone', () => {
  const { state, modes, release } = setup();
  state.excess = 799;
  assert.equal(release.step(), false);
  assert.deepEqual(modes, []);
});

test('the mode is on only until the memory drops', () => {
  const { state, modes, lines, release } = setup();
  state.excess = 1700;
  assert.equal(release.step(), true);
  state.at += 1000;
  assert.equal(release.step(), true, 'still waiting for the collection');
  assert.deepEqual(modes, [true]);
  state.at += 4000;
  state.excess = 700;
  assert.equal(release.step(), false);
  assert.deepEqual(modes, [true, false]);
  assert.match(lines[0], /rss 2900 -> 1900 MB in 5 s/);
});

test('without an effect the mode ends on time and the remainder is not chased', () => {
  const { state, modes, release } = setup();
  state.excess = 1500;
  release.step();
  state.at += 30_000;
  assert.equal(release.step(), false);
  state.at += 60 * 60_000;
  state.excess = 1899;
  assert.equal(release.step(), false, 'below the remembered floor plus growth');
  state.excess = 1900;
  assert.equal(release.step(), true);
  assert.deepEqual(modes, [true, false, true]);
});

test('releases keep their distance', () => {
  const { state, release } = setup();
  state.excess = 1700;
  release.step();
  state.excess = 600;
  release.step();
  state.excess = 1700;
  state.at += 10 * 60_000 - 1;
  assert.equal(release.step(), false);
  state.at += 1;
  assert.equal(release.step(), true);
});

test('stopping during a release restores the normal mode', () => {
  const { state, modes, release } = setup();
  state.excess = 1700;
  release.step();
  release.stop();
  assert.deepEqual(modes, [true, false]);
});

test('the environment switch turns it off', (t) => {
  const before = process.env.CRETLI_MEMORY_RELEASE;
  t.after(() => { if (before === undefined) delete process.env.CRETLI_MEMORY_RELEASE; else process.env.CRETLI_MEMORY_RELEASE = before; });
  process.env.CRETLI_MEMORY_RELEASE = '0';
  assert.equal(startMemoryRelease(), null);
});

test('a busy process gives held pages back to the system', async () => {
  const url = new URL('../lib/server-health/memory-release.js', import.meta.url).href;
  const script = `
    const { createMemoryRelease } = await import(${JSON.stringify(url)});
    const MB = 1048576;
    const text = JSON.stringify(Array.from({ length: 60000 }, (_, i) => ({ id: 'id-' + i, a: { b: [i, i + 1] }, t: 'text ' + i })));
    let peak = Array.from({ length: 24 }, () => JSON.parse(text));
    peak = null;
    gc();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const before = process.memoryUsage().rss;
    const small = JSON.stringify(Array.from({ length: 3000 }, (_, i) => ({ id: i })));
    const churn = setInterval(() => { JSON.parse(small); JSON.parse(small); }, 10);
    const release = createMemoryRelease({ startDelayMs: 1, pollMs: 200, firstExcessBytes: 100 * MB, releasedBytes: 100 * MB, log: () => {
      clearInterval(churn); release.stop();
      console.log(JSON.stringify({ before: before / MB, after: process.memoryUsage().rss / MB }));
    } });
    release.start();
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], { timeout: 60_000 });
  const { before, after } = JSON.parse(stdout);
  assert.ok(before - after > 100, `rss ${Math.round(before)} -> ${Math.round(after)} MB`);
});
