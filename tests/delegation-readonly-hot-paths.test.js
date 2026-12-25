import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// Hot read-only paths must not deep-clone the whole store (loadDelegations) on every call.
const source = fs.readFileSync(new URL('../lib/delegation-service.js', import.meta.url), 'utf8');

test('drainQueue reads only the queued rows through the store indexes', () => {
  const start = source.indexOf('async function drainQueue(');
  assert.ok(start > 0);
  const body = source.slice(start, source.indexOf('\n  }\n', start));
  assert.match(body, /listQueuedDelegations\(\)/);
  assert.match(body, /listDelegationsForController\(only\)/);
  assert.doesNotMatch(body, /\bloadDelegations(?:Readonly)?\(/);
});

test('only the mutating boot/restart loops still take caller-owned copies', () => {
  const copies = source.split('\n').filter((line) => /\bloadDelegations\(\)/.test(line) && !/^\s*(\/\/|\*)/.test(line));
  assert.ok(copies.length <= 2, `unexpected loadDelegations() callers: ${copies.join('\n')}`);
});

test('read-only consumers use the shared snapshot instead of copying every job', () => {
  for (const file of [
    'mcp/builtin/catalog-tools.js', 'workspace-watcher-review-gate-guard.js', 'workspace-watcher-cycle-close.js',
    'usage/keep-alive-service.ts', 'delegation-takeover.js',
  ]) {
    const text = fs.readFileSync(new URL(`../lib/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /\bloadDelegations\b/, file);
  }
});
