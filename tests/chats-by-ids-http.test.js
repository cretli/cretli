import { removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import express from 'express';
import { registerChatsRoutes } from '../lib/routes/chats-routes.js';
import { widgetChatListScope } from '../lib/widget/widget-chat-scope.ts';
import { useChatsBackendFromEnv, registerChatsBackendTeardown, seedChatRows } from './helpers/chats-backends.js';

await useChatsBackendFromEnv();

/** GET /api/chats/by-ids: bounded read of listed chats with the access rules of /api/chats/page. */

const at = '2026-01-01T00:00:00.000Z';
const row = (id, extra) => ({
  id, title: id, agentTransport: 'opencode', workspaceFile: '/work/a', createdAt: at, updatedAt: at, ...extra,
});
const big = (i) => row(`big-${i}`, { title: 'x'.repeat(3000) });
await seedChatRows([
  row('live'),
  row('old', { archivedAt: at }),
  row('widget-own', { widgetInstallationId: 'inst-1', archivedAt: at }),
  row('widget-foreign', { widgetInstallationId: 'inst-2', archivedAt: at }),
  ...Array.from({ length: 100 }, (_, i) => big(i)),
]);

const app = express();
app.use((req, _res, next) => {
  const installationId = req.headers['x-test-widget'];
  if (installationId) req.widgetAccess = { installationId, chatScope: 'all', workspaceFile: '/work/a' };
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
const server = await new Promise((resolve) => {
  const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
});
const base = `http://127.0.0.1:${server.address().port}`;
async function read(ids, { widget = '', extra = {} } = {}) {
  const response = await fetch(`${base}/api/chats/by-ids?${new URLSearchParams({ ids: ids.join(','), ...extra })}`, {
    headers: widget ? { 'x-test-widget': widget } : {},
  });
  const text = await response.text();
  return { status: response.status, bytes: Buffer.byteLength(text), body: JSON.parse(text) };
}

{
  // The workspace of the current view does not narrow the answer.
  const { status, body } = await read(['old', 'live', 'nope', 'old'], { extra: { workspaceFile: '/work/b' } });
  assert.equal(status, 200);
  assert.deepEqual(body.chats.map((chat) => chat.id).sort(), ['live', 'old']);
  assert.ok(body.chats.find((chat) => chat.id === 'old').archivedAt);
  assert.deepEqual(body.missing, ['nope']);
}

// A widget cannot tell another installation's chat from one that does not exist.
{
  const { body } = await read(['widget-own', 'widget-foreign', 'live', 'nope'], { widget: 'inst-1' });
  assert.deepEqual(body.chats.map((chat) => chat.id), ['widget-own']);
  assert.deepEqual(body.missing, ['widget-foreign', 'live', 'nope']);
}

{
  assert.equal((await read([])).status, 400);
  assert.equal((await read([' ', ''])).status, 400);
  assert.equal((await read(Array.from({ length: 101 }, (_, i) => `x${i}`))).status, 400);
  assert.equal((await read(Array.from({ length: 100 }, (_, i) => `x${i}`))).body.missing.length, 100);
}

// Rows over the byte limit are left out and are not reported as missing.
{
  const { body, bytes } = await read(Array.from({ length: 100 }, (_, i) => `big-${i}`));
  assert.ok(bytes <= 128 * 1024, `${bytes} bytes`);
  assert.ok(body.chats.length > 0 && body.chats.length < 100);
  assert.deepEqual(body.missing, []);
}

await new Promise((resolve) => server.close(resolve));
removeIsolatedDataDir();
console.log('chats-by-ids-http.test.js OK');

registerChatsBackendTeardown();
