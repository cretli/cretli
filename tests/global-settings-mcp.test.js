import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { classifyDeckOptions } from '../app_front/features/decisions/decisionDeckModel.js';
import { loadSettings, saveSettings } from '../lib/persist/settings.js';
import { msgLang } from '../lib/messages.js';
import express from 'express';
import { registerDecisionsRoutes } from '../lib/routes/decisions-routes.js';
import assert from 'node:assert/strict';
import { addChat } from '../lib/persist/chats-legacy-store.js';
import { createInProcessMcpClient } from '../lib/mcp/mcp-inprocess-client.js';
import { createCretliMcpToolHandlers } from '../lib/mcp/mcp-builtin-tools.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { closeDecisionStores, getDecision } from '../lib/decisions/decision-store.js';
import { executeDecision } from '../lib/decisions/decision-adapters.js';
import { createSession, getCsrfTokenForSessionToken, AUTH_CSRF_HEADER } from '../lib/auth.js';

const makeChat = (name, folder, agentTransport) => addChat(name, name, null, folder, 'model', { agentTransport, sdkMode: 'agent' });
const from = makeChat('Sender', dataDir, 'claude');
setBuiltinMcpRuntimeDeps({ dataDir });
const session = { chatId: from.id, workspaceFolder: dataDir, harness: 'claude', mode: 'agent' };
const { settings_get, settings_set } = createCretliMcpToolHandlers(createInProcessMcpClient(session), session);
const token = createSession();
const human = { headers: { cookie: 'cr_session=' + encodeURIComponent(token), [AUTH_CSRF_HEADER]: getCsrfTokenForSessionToken(token) } };
const app = express();
app.use(express.json());
registerDecisionsRoutes(app, { dataDir, getCurrentCwd: () => dataDir });
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const answer = (card, optionId, gesture = false) => fetch(`http://127.0.0.1:${server.address().port}/api/decisions/${card.id}`, {
  method: 'POST', headers: { ...human.headers, 'content-type': 'application/json' },
  body: JSON.stringify({ optionId, gesture, expectedRevision: card.revision }),
});
try {
  const view = await settings_get({});
  assert.equal(view.structuredContent.settings.debugRemote.approval, true);
  for (const [key, spec] of Object.entries(view.structuredContent.settings)) {
    if (!spec.approval) continue;
    const label = 'decisions.settingsChange.labels.' + key.replaceAll('.', '_');
    for (const lang of ['en', 'pl']) assert.notEqual(msgLang(lang, label), label);
  }
  assert.equal(view.structuredContent.settings.openaiApiKey, undefined);
  for (const key of ['__proto__', 'openaiApiKey', 'constructor', 'uploads']) {
    assert.equal((await settings_set({ key, value: true })).isError, true);
  }
  assert.equal((await settings_set({ key: 'restartGraceMs', value: 1 })).isError, true);
  await settings_set({ key: 'uiLanguage', value: 'pl' });
  assert.equal(loadSettings().uiLanguage, 'pl');
  const propose = async key => {
    const result = await settings_set({ key, value: true });
    assert.match(result.content[0].text, /cretli-widget id=/);
    const card = await getDecision(dataDir, result.structuredContent.decision_id);
    assert.equal(card.humanOnly, true);
    assert.notEqual(classifyDeckOptions(card).mode, 'binary');
    assert.equal(card.proposal.key, key);
    return card;
  };
  const card = await propose('debugRemote');
  assert.equal((await executeDecision(card, 'apply', dataDir)).ok, false);
  assert.equal((await answer(card, 'apply', true)).status, 403);
  assert.notEqual(loadSettings().debugRemote, true);
  const accepted = await answer(card, 'apply');
  assert.equal(accepted.status, 200, await accepted.text());
  assert.equal(loadSettings().debugRemote, true);
  assert.notEqual((await answer(card, 'apply')).status, 200);
  const denied = await propose('debugApi');
  assert.equal((await answer(denied, 'reject')).status, 200);
  assert.notEqual(loadSettings().debugApi, true);
  const stale = await propose('uploads.retentionEnabled');
  saveSettings({ ...loadSettings(), uploads: { retentionEnabled: false, retentionDays: 23 } });
  assert.notEqual((await answer(stale, 'apply')).status, 200);
  assert.equal(loadSettings().uploads.retentionEnabled, false);
  assert.equal(loadSettings().uploads.retentionDays, 23);
} finally {
  server.close();
  await closeDecisionStores();
}
