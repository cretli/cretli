import './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { makeTempDir } from './helpers/temp-dir.js';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { setPassword, createSession, getCsrfTokenForSessionToken, AUTH_CSRF_HEADER, requireAuth } from '../lib/auth.js';
import { createDecision, closeDecisionStores } from '../lib/decisions/decision-store.js';
import { registerDecisionsRoutes } from '../lib/routes/decisions-routes.js';
import { loadSettings, saveSettings } from '../lib/persist/settings.js';

const wsA = makeTempDir('cretli-decisions-all-a-');
const wsB = makeTempDir('cretli-decisions-all-b-');
const wsOff = makeTempDir('cretli-decisions-all-off-');
const idA = 'cretli:ws:decisions-all-a';
const idB = 'cretli:ws:decisions-all-b';
const idOff = 'cretli:ws:decisions-all-off';
const previousSettings = loadSettings();
saveSettings({
  ...previousSettings,
  workspaces: [
    { id: idA, kind: 'folders', label: 'WS A' },
    { id: idB, kind: 'folders', label: 'WS B' },
    { id: idOff, kind: 'folders', label: 'WS Off' },
  ],
  workspaceSidebarConfig: {
    [idA]: { enabled: true, folder: wsA },
    [idB]: { enabled: true, folder: wsB },
    [idOff]: { enabled: false, folder: wsOff },
  },
});

setPassword('decision-all-test-password');
const session = createSession();
const agentSession = createSession({ agentSession: true });
const cookie = (token) => `cr_session=${encodeURIComponent(token)}`;
const humanHeaders = { cookie: cookie(session), [AUTH_CSRF_HEADER]: getCsrfTokenForSessionToken(session) };
const app = express();
app.use(express.json());
app.use(requireAuth);
registerDecisionsRoutes(app, { dataDir, getCurrentCwd: () => wsA });
const server = await new Promise((resolve) => {
  const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await closeDecisionStores();
  saveSettings(previousSettings);
});
const base = `http://127.0.0.1:${server.address().port}`;
async function get(url, headers) {
  const response = await fetch(base + url, { headers });
  return { status: response.status, body: await response.json() };
}
const question = (workspaceFolder, title) => createDecision(dataDir, {
  kind: 'question', workspaceFolder, subject: { chatId: `all-${randomUUID()}`, updatedAt: '1' },
  title, dedupeKey: `all:${randomUUID()}`,
  options: [{ id: 'a', label: 'A', effect: 'A' }, { id: 'b', label: 'B', effect: 'B' }],
});

test('GET /api/decisions?scope=all lists pending cards of every enabled workspace with their workspace', async () => {
  const cardA = await question(wsA, 'From A');
  const cardB = await question(wsB, 'From B');
  const cardOff = await question(wsOff, 'From disabled');

  const all = await get('/api/decisions?scope=all', humanHeaders);
  assert.equal(all.status, 200);
  assert.equal(all.body.scope, 'all');
  const byId = new Map(all.body.items.map((card) => [card.id, card]));
  assert.equal(byId.get(cardA.id)?.workspaceId, idA);
  assert.equal(byId.get(cardB.id)?.workspaceId, idB);
  assert.ok(byId.get(cardB.id)?.workspaceFolder, 'card keeps its owning folder for later actions');
  assert.equal(byId.has(cardOff.id), false, 'a disabled workspace is not listed');

  const single = await get(`/api/decisions?workspaceFolder=${encodeURIComponent(wsA)}`, humanHeaders);
  assert.equal(single.status, 200);
  const singleIds = new Set(single.body.items.map((card) => card.id));
  assert.ok(singleIds.has(cardA.id));
  assert.equal(singleIds.has(cardB.id), false, 'the single-workspace view stays scoped');

  const metrics = await get('/api/decisions/metrics?scope=all', humanHeaders);
  assert.equal(metrics.status, 200);
  const history = await get('/api/decisions/history?scope=all', humanHeaders);
  assert.equal(history.status, 200);
  assert.ok(Array.isArray(history.body.items));
});

test('scope=all is refused for an agent session', async () => {
  const headers = { cookie: cookie(agentSession) };
  for (const url of ['/api/decisions?scope=all', '/api/decisions/history?scope=all', '/api/decisions/metrics?scope=all']) {
    assert.equal((await get(url, headers)).status, 403, url);
  }
});
