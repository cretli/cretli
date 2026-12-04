import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSubagentRoute, isNativePreviewChat } from '../app_front/features/native-subagents/nativeSubagentModel.js';
import { sharedRequestedAt } from '../app_front/features/chat/chatHistorySyncPoll.js';
import { loadWhenShown } from '../app_front/features/settings/loadWhenShown.js';

const sub = `nsa_${'a'.repeat(32)}`;

test('parseSubagentRoute reuses the parse for the same search and follows a new one', () => {
  const first = parseSubagentRoute(`?chat=p1&subagent=${sub}`);
  assert.deepEqual(first, { parentId: 'p1', subagentId: sub });
  assert.equal(parseSubagentRoute(`?chat=p1&subagent=${sub}`), first, 'same search returns the cached route');
  assert.ok(Object.isFrozen(first), 'the shared route cannot be mutated by a caller');
  assert.deepEqual(parseSubagentRoute('?chat=p2'), { parentId: '', subagentId: '' });
  assert.deepEqual(parseSubagentRoute(`?chat=p2&subagent=${sub}`), { parentId: 'p2', subagentId: sub });
  assert.equal(isNativePreviewChat({ id: 'p2' }, `?chat=p2&subagent=${sub}`), true);
  assert.equal(isNativePreviewChat({ id: 'p1' }, `?chat=p2&subagent=${sub}`), false);
});

test('sharedRequestedAt keeps the earlier send time of a shared agent-states read', () => {
  assert.equal(sharedRequestedAt({ requestedAt: 1000 }, 1500), 1000, 'joined an earlier request');
  assert.equal(sharedRequestedAt({ requestedAt: 2000 }, 1500), 1500, 'never later than the caller asked');
  assert.equal(sharedRequestedAt({}, 1500), 1500);
  assert.equal(sharedRequestedAt(null, 1500), 1500);
});

test('loadWhenShown loads on each show, and reload only while visible', () => {
  const saved = globalThis.IntersectionObserver;
  /** @type {((entries: Array<{ isIntersecting: boolean }>) => void) | null} */
  let fire = null;
  globalThis.IntersectionObserver = class {
    constructor(cb) { fire = cb; }
    observe() {}
    disconnect() {}
  };
  try {
    let loads = 0;
    const reload = loadWhenShown(/** @type {any} */ ({}), () => { loads += 1; });
    assert.equal(loads, 0, 'hidden at boot: nothing is fetched');
    reload();
    assert.equal(loads, 0, 'a reload while hidden is dropped');
    fire?.([{ isIntersecting: true }]);
    assert.equal(loads, 1, 'shown: loads');
    reload();
    assert.equal(loads, 2, 'a reload while visible loads');
    fire?.([{ isIntersecting: true }]);
    assert.equal(loads, 2, 'staying visible does not reload');
    fire?.([{ isIntersecting: false }]);
    fire?.([{ isIntersecting: true }]);
    assert.equal(loads, 3, 'shown again: reloads');
  } finally {
    globalThis.IntersectionObserver = saved;
  }
});

test('loadWhenShown without IntersectionObserver loads at once', () => {
  const saved = globalThis.IntersectionObserver;
  // @ts-ignore
  delete globalThis.IntersectionObserver;
  try {
    let loads = 0;
    const reload = loadWhenShown(/** @type {any} */ ({}), () => { loads += 1; });
    assert.equal(loads, 1);
    reload();
    assert.equal(loads, 2);
  } finally {
    globalThis.IntersectionObserver = saved;
  }
});

test('normalizeWorkspacePath fast path matches the full normalization', async () => {
  const { normalizeWorkspacePath, chatBelongsToWorkspaceGroup } = await import('../app_front/features/sidebar/workspaceChatMatch.js');
  const full = (v) => (typeof v === 'string' ? v.replace(/\\/g, '/').replace(/\/$/, '').trim() : '');
  for (const v of ['', '/a/b', '/a/b/', ' /a/b', '/a/b ', 'C:\\x\\y\\', '\t/a', '/a/b/ ', 'a', '/', ' ', '\u00a0/a', '/a\u00a0', undefined, null, 5]) {
    assert.equal(normalizeWorkspacePath(v), full(v), JSON.stringify(v));
  }
  const cloneFolders = ['/w/clone/'];
  const params = { workspaceFile: '/w/x.code-workspace', groupFolder: '/w', cloneFolders };
  assert.equal(chatBelongsToWorkspaceGroup({ workspaceFile: '/w/x.code-workspace', workspaceFolder: '/w/clone' }, params), false);
  assert.equal(chatBelongsToWorkspaceGroup({ workspaceFile: '/w/x.code-workspace', workspaceFolder: '/w' }, params), true);
  // A new array (configuration change) is normalized afresh, not served from the cache.
  assert.equal(chatBelongsToWorkspaceGroup({ workspaceFile: '/w/x.code-workspace', workspaceFolder: '/w/clone' }, { ...params, cloneFolders: [] }), true);
});
