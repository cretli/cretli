import { setSharedViewContextStore } from '../app_front/app/appShell/viewContextBridge.js';
import assert from 'node:assert/strict';
import {
  getWorkspaceWatcherView,
  isWatcherTabVisible,
  isWorkspaceWatcherRead,
  pollWorkspaceWatcherView,
  whenWatcherTabVisible,
} from '../app_front/features/watcher/watcherGetCoalesce.js';

assert.equal(isWorkspaceWatcherRead('/api/workspace-watcher'), true);
assert.equal(isWorkspaceWatcherRead('/api/workspace-watcher?workspaceFolder=%2Fw'), true);
assert.equal(isWorkspaceWatcherRead('/api/workspace-watcher', { method: 'POST', body: '{}' }), false);
assert.equal(isWorkspaceWatcherRead('/api/todos'), false);
assert.equal(isWorkspaceWatcherRead('/api/workspace-watcher/blocked'), true);
assert.equal(isWorkspaceWatcherRead('/api/workspace-watcher/blocked?workspaceFolder=%2Fw'), true);
assert.equal(isWorkspaceWatcherRead('/api/workspace-watcher/duplicate-review?workspaceFolder=%2Fw'), true);
assert.equal(isWorkspaceWatcherRead('/api/workspace-watcher/duplicate-review/abc/decision', { method: 'POST', body: {} }), false);
assert.equal(isWorkspaceWatcherRead('/api/workspace-watcher/runtime-control'), true);
assert.equal(isWorkspaceWatcherRead('/api/workspace-watcher/runtime-control', { method: 'PATCH', body: {} }), false);
assert.equal(isWorkspaceWatcherRead('/api/workspace-watcher/stats'), false);
assert.equal(isWorkspaceWatcherRead('/api/workspace-watcher/blockedx'), false);

const originalFetch = globalThis.fetch;
let calls = 0;
globalThis.fetch = async () => {
  calls += 1;
  await new Promise((resolve) => setTimeout(resolve, 20));
  return new Response(JSON.stringify({ ok: true, mode: 'observe' }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};

try {
  const path = '/api/workspace-watcher?workspaceFolder=%2Ftmp%2Fapp';
  const [first, second] = await Promise.all([
    getWorkspaceWatcherView(path),
    getWorkspaceWatcherView(path),
  ]);
  assert.equal(calls, 1);
  assert.equal(first.status, 200);
  assert.equal(second.json?.mode, 'observe');
  assert.equal(first, second);

  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(url);
    return new Response(JSON.stringify({ ok: true, scope: url }), { status: 200 });
  };
  let folder = '/ws/coalesce-a';
  setSharedViewContextStore({ getState: () => ({ runtime: { workspaceFolder: folder } }) });
  const a = getWorkspaceWatcherView('/api/workspace-watcher');
  assert.equal(getWorkspaceWatcherView('/api/workspace-watcher'), a);
  folder = '/ws/coalesce-b';
  const b = getWorkspaceWatcherView('/api/workspace-watcher');
  assert.notEqual(a, b, 'concurrent workspace reads must not share a response');
  await Promise.all([a, b]);
  assert.deepEqual(urls.map((url) => new URL(url, 'http://localhost').searchParams.get('workspaceFolder')),
    ['/ws/coalesce-a', '/ws/coalesce-b']);
  assert.equal(getWorkspaceWatcherView('/api/workspace-watcher'), b, 'recent reads stay in their workspace');
  folder = '/ws/coalesce-a';
  assert.equal(getWorkspaceWatcherView('/api/workspace-watcher'), a);
  setSharedViewContextStore(null);

  calls = 0;
  const rejectPath = '/api/workspace-watcher?workspaceFolder=%2Ftmp%2Freject';
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error('network down');
  };
  const shared = getWorkspaceWatcherView(rejectPath);
  const duplicate = getWorkspaceWatcherView(rejectPath);
  assert.equal(shared, duplicate);
  assert.equal(calls, 1);
  await assert.rejects(shared, /network down/);
  await new Promise((resolve) => setImmediate(resolve));

  // Several surfaces reading the view and the blocked groups at once: one request per path.
  /** @type {string[]} */
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(new URL(String(url), 'http://localhost').pathname);
    await new Promise((resolve) => setTimeout(resolve, 10));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const viewPath = '/api/workspace-watcher?workspaceFolder=%2Fws%2Fmany';
  const blockedPath = '/api/workspace-watcher/blocked?workspaceFolder=%2Fws%2Fmany';
  const reads = await Promise.all([
    ...Array.from({ length: 5 }, () => getWorkspaceWatcherView(viewPath)),
    ...Array.from({ length: 5 }, () => getWorkspaceWatcherView(blockedPath)),
  ]);
  assert.ok(reads.every((read) => read.status === 200));
  assert.deepEqual(seen.sort(), ['/api/workspace-watcher', '/api/workspace-watcher/blocked']);

  // The start gate is server-wide: every workspace shares one runtime-control read.
  seen.length = 0;
  await Promise.all([
    getWorkspaceWatcherView('/api/workspace-watcher/runtime-control?workspaceFolder=%2Fws%2Fone'),
    getWorkspaceWatcherView('/api/workspace-watcher/runtime-control?workspaceFolder=%2Fws%2Ftwo'),
    getWorkspaceWatcherView('/api/workspace-watcher/runtime-control'),
  ]);
  assert.deepEqual(seen, ['/api/workspace-watcher/runtime-control']);

  // A hidden tab does not poll; becoming visible runs the deferred read once.
  const listeners = new Set();
  const fakeDocument = {
    visibilityState: 'hidden',
    getElementById: () => null,
    addEventListener: (type, fn) => { if (type === 'visibilitychange') listeners.add(fn); },
    removeEventListener: (type, fn) => { if (type === 'visibilitychange') listeners.delete(fn); },
  };
  globalThis.document = /** @type {any} */ (fakeDocument);
  seen.length = 0;
  assert.equal(isWatcherTabVisible(), false);
  assert.equal(await pollWorkspaceWatcherView('/api/workspace-watcher/blocked?workspaceFolder=%2Fws%2Fhidden'), null);
  assert.equal(await pollWorkspaceWatcherView('/api/workspace-watcher?workspaceFolder=%2Fws%2Fhidden'), null);
  assert.deepEqual(seen, [], 'a hidden tab sends no watcher poll');
  let deferredRuns = 0;
  whenWatcherTabVisible(() => { deferredRuns += 1; });
  assert.equal(deferredRuns, 0);
  fakeDocument.visibilityState = 'visible';
  for (const fn of [...listeners]) fn();
  assert.equal(deferredRuns, 1);
  assert.equal(listeners.size, 0, 'the visibility listener is removed after it ran');
  const visibleRead = await pollWorkspaceWatcherView('/api/workspace-watcher?workspaceFolder=%2Fws%2Fhidden');
  assert.equal(visibleRead?.status, 200);
  assert.deepEqual(seen, ['/api/workspace-watcher']);
  delete globalThis.document;

  console.log('watcher-get-coalesce.test.js ok');
} finally {
  setSharedViewContextStore(null);
  globalThis.fetch = originalFetch;
  delete globalThis.document;
}
