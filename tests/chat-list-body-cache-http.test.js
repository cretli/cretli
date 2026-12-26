/**
 * GET /api/chats response body cache, on both chats backends. A hit is proven by the rows
 * not being read again (`peekChatsAsync` calls), not by equal bodies.
 */
import { removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import express from 'express';
import { addChatAsync, deleteChatAsync, updateChatAsync } from '../lib/persist/chats-persist.js';
import { getActiveChatsRuntime, setActiveChatsRuntime } from '../lib/persist/chats-runtime.js';
import { resolveDataPath } from '../lib/runtime-paths.js';
import { registerChatsRoutes } from '../lib/routes/chats-routes.js';
import { widgetChatListScope } from '../lib/widget/widget-chat-scope.ts';
import { __stopHistoryRevisionPushForTest } from '../lib/ws/history-revision-push.js';
import { CHATS_BACKEND_KINDS, activateChatsBackend, seedChatRows } from './helpers/chats-backends.js';

const WORKSPACE_FILE = '/work/project.code-workspace';
const WORKSPACE_FOLDER = '/work/project';

const chatRow = (id, installationId) => ({
  id,
  title: id,
  widgetInstallationId: installationId,
  widgetPageSessionId: 'page-1',
  workspaceFile: WORKSPACE_FILE,
  workspaceFolder: WORKSPACE_FOLDER,
  agentTransport: 'sdk',
});

after(() => {
  __stopHistoryRevisionPushForTest();
  removeIsolatedDataDir();
});

/**
 * Fresh backend, fresh route registration (so an empty cache) and a runtime that counts row reads
 * and can run a one-shot hook around them.
 */
async function withListServer(kind, fn) {
  const backend = await activateChatsBackend(kind);
  let server = null;
  try {
    await seedChatRows([chatRow('chat-own', 'inst-1'), chatRow('chat-foreign', 'inst-2')]);

    const probe = { rowReads: 0, beforeRead: null, afterRead: null };
    const runtime = getActiveChatsRuntime();
    setActiveChatsRuntime({
      ...runtime,
      api: {
        ...runtime.api,
        peekChatsAsync: async () => {
          probe.rowReads += 1;
          const { beforeRead, afterRead } = probe;
          probe.beforeRead = null;
          probe.afterRead = null;
          await beforeRead?.();
          const rows = await runtime.api.peekChatsAsync();
          await afterRead?.();
          return rows;
        },
      },
    });

    const app = express();
    app.use((req, _res, next) => {
      if (req.headers['x-test-widget'] === '1') {
        req.widgetAccess = {
          installationId: 'inst-1',
          pageSessionId: 'page-1',
          workspaceFile: WORKSPACE_FILE,
          workspaceFolder: WORKSPACE_FOLDER,
        };
      }
      next();
    });
    registerChatsRoutes(app, {
      widgetChatListScope,
      dataDir: '',
      agentSessions: new Map(),
      agentCmd: '',
      agentModel: '',
      workspaceDirForAgent: () => '/tmp',
      getCurrentWorkspaceFile: () => null,
      getCurrentCwd: () => '/tmp',
      buildAgentSpawnEnv: () => ({}),
    });
    server = await new Promise((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });

    /** Never sends If-None-Match, so every answer is a full 200. */
    const list = async (headers = {}) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/chats`, { headers });
      assert.equal(response.status, 200);
      const text = await response.text();
      const body = JSON.parse(text);
      return {
        text,
        type: response.headers.get('content-type'),
        ids: body.chats.map((row) => row.id).sort(),
        title: (id) => body.chats.find((row) => row.id === id)?.title,
      };
    };
    await fn({ list, probe });
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await backend.close();
  }
}

for (const kind of CHATS_BACKEND_KINDS) {
  test(`${kind}: a repeated list request is answered without reading rows`, async () => {
    await withListServer(kind, async ({ list, probe }) => {
      const first = await list();
      assert.equal(probe.rowReads, 1);
      const second = await list();
      const third = await list();
      assert.equal(probe.rowReads, 1, 'cache hits must not read rows');
      assert.equal(second.text, first.text);
      assert.equal(third.text, first.text);
      assert.equal(second.type, first.type);
    });
  });

  test(`${kind}: add, update and delete give fresh content`, async () => {
    await withListServer(kind, async ({ list, probe }) => {
      await list();
      const added = await addChatAsync('sess-added', 'Added', WORKSPACE_FILE, WORKSPACE_FOLDER, undefined, {
        agentTransport: 'sdk',
      });
      assert.ok((await list()).ids.includes(added.id));
      await updateChatAsync(added.id, { title: 'Renamed' });
      assert.equal((await list()).title(added.id), 'Renamed');
      await deleteChatAsync(added.id);
      assert.ok(!(await list()).ids.includes(added.id));
      assert.equal(probe.rowReads, 4);
      await list();
      assert.equal(probe.rowReads, 4, 'the content after the last write is cached again');
    });
  });

  for (const moment of ['beforeRead', 'afterRead']) {
    test(`${kind}: a write ${moment} rows are read is not cached under the older revision`, async () => {
      await withListServer(kind, async ({ list, probe }) => {
        probe[moment] = () => updateChatAsync('chat-own', { title: 'Written in parallel' });
        const during = await list();
        assert.equal(during.title('chat-own'), moment === 'beforeRead' ? 'Written in parallel' : 'chat-own');
        assert.equal((await list()).title('chat-own'), 'Written in parallel');
        assert.equal(probe.rowReads, 2, 'the body built across a write must not be reused');
      });
    });
  }

  test(`${kind}: widget scope never gets or fills the unscoped body`, async () => {
    await withListServer(kind, async ({ list, probe }) => {
      const widget = { 'x-test-widget': '1' };
      assert.deepEqual((await list(widget)).ids, ['chat-own']);
      assert.deepEqual((await list()).ids, ['chat-foreign', 'chat-own'], 'a scoped body is not cached');
      assert.deepEqual((await list(widget)).ids, ['chat-own'], 'the warm unscoped body is not served');
      assert.equal(probe.rowReads, 3);
    });
  });
}

// The legacy revision is a hash of chats.json, so restoring the old bytes brings the old revision back.
test('legacy: an external edit is picked up and a returning revision never serves newer rows', async () => {
  await withListServer('legacy', async ({ list, probe }) => {
    const file = resolveDataPath('chats.json');
    const original = fs.readFileSync(file);
    probe.beforeRead = () => updateChatAsync('chat-own', { title: 'Written in parallel' });
    await list();
    fs.writeFileSync(file, original);
    assert.equal((await list()).title('chat-own'), 'chat-own');
    fs.writeFileSync(file, original.toString('utf8').replaceAll('"chat-own",\n      "widget', '"Edited outside",\n      "widget'));
    assert.equal((await list()).title('chat-own'), 'Edited outside');
  });
});
