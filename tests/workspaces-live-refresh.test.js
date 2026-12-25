import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { initWorkspacesLiveRefresh } from '../app_front/app/appShell/workspacesLiveRefresh.js';
import { broadcastWorkspacesChanged, subscribeChatListUpdates } from '../lib/chat-list-updates.js';
import { invalidateWorkspacesCache, setWorkspacesChangedHook } from '../lib/workspace-registry-service.js';

function socket() {
  const messages = [];
  return Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, messages, send: (payload) => messages.push(JSON.parse(payload)) });
}

test('a burst of registry writes is announced once, to owner windows only', async () => {
  const session = socket();
  const widget = socket();
  subscribeChatListUpdates(session, { kind: 'session' });
  subscribeChatListUpdates(widget, { kind: 'widget', chatIds: ['own'] });
  setWorkspacesChangedHook(broadcastWorkspacesChanged);
  try {
    for (let i = 0; i < 20; i += 1) invalidateWorkspacesCache();
    await wait(400);
    assert.deepEqual(session.messages.filter((m) => m.type === 'workspacesChanged'), [{ type: 'workspacesChanged' }]);
    assert.equal(widget.messages.some((m) => m.type === 'workspacesChanged'), false);
    invalidateWorkspacesCache();
    await wait(400);
    assert.equal(session.messages.filter((m) => m.type === 'workspacesChanged').length, 2);
  } finally {
    setWorkspacesChangedHook(null);
  }
});

test('an open window repaints only when the project list really changed', async () => {
  const previous = { window: globalThis.window, document: globalThis.document };
  const target = /** @type {any} */ (new EventTarget());
  const page = /** @type {any} */ (new EventTarget());
  page.visibilityState = 'visible';
  globalThis.window = target;
  globalThis.document = page;
  try {
    let server = [{ id: 'a', icon: 'old' }];
    let list = server;
    let changes = 0;
    let loads = 0;
    initWorkspacesLiveRefresh({
      getWorkspacesList: () => list,
      ensureWorkspacesListLoaded: async () => { loads += 1; list = server; },
      onChanged: () => { changes += 1; },
      delayMs: 5,
    });
    target.dispatchEvent(new Event('cretli-workspaces-changed'));
    await wait(30);
    assert.deepEqual([loads, changes], [1, 0]);

    server = [{ id: 'a', icon: 'new' }];
    target.dispatchEvent(new Event('cretli-workspaces-changed'));
    target.dispatchEvent(new Event('cretli-workspaces-changed'));
    await wait(30);
    assert.deepEqual([loads, changes], [2, 1]);

    // A frame missed while the app was suspended is made up for on return.
    server = [{ id: 'a', icon: 'newest' }];
    page.visibilityState = 'hidden';
    page.dispatchEvent(new Event('visibilitychange'));
    await wait(30);
    assert.equal(loads, 2);
    page.visibilityState = 'visible';
    page.dispatchEvent(new Event('visibilitychange'));
    await wait(30);
    assert.deepEqual([loads, changes], [3, 2]);
  } finally {
    globalThis.window = previous.window;
    globalThis.document = previous.document;
  }
});
