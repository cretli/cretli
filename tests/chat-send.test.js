import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import express from 'express';
import { registerDecisionsRoutes } from '../lib/routes/decisions-routes.js';
import { classifyDeckOptions } from '../app_front/features/decisions/decisionDeckModel.js';
import assert from 'node:assert/strict';
import { getChatByIdAsync, updateChatAsync } from '../lib/persist/chats-persist.js';
import { addChat } from '../lib/persist/chats-legacy-store.js';
import { createInProcessMcpClient } from '../lib/mcp/mcp-inprocess-client.js';
import { createCretliMcpToolHandlers } from '../lib/mcp/mcp-builtin-tools.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { closeDecisionStores, getDecision } from '../lib/decisions/decision-store.js';
import { executeDecision } from '../lib/decisions/decision-adapters.js';
import { createSession, getCsrfTokenForSessionToken, AUTH_CSRF_HEADER } from '../lib/auth.js';
import { registerMockChatRunAdapter, getMockChatRunStartCount, getMockChatRun, seedMockChatRun } from '../lib/chat-run/mock-adapter.ts';
import { drainChatMailbox } from '../lib/delegation-mailbox.js';
import { getMailboxMessageById } from '../lib/persist/delegation-mailbox-persist.js';

const makeChat = (name, folder, agentTransport) => addChat(name, name, null, folder, 'model', { agentTransport, sdkMode: 'agent' });
const from = makeChat('Sender', dataDir, 'claude');
const to = makeChat('Recipient', dataDir, 'antigravity');
const other = makeChat('Other', dataDir + '/other', 'opencode');
registerMockChatRunAdapter('antigravity');
setBuiltinMcpRuntimeDeps({ dataDir });
const session = { chatId: from.id, workspaceFolder: dataDir, harness: 'claude', mode: 'agent' };
const { chat_send } = createCretliMcpToolHandlers(createInProcessMcpClient(session), session);
const args = { chat: to.id.slice(0, 8), text: '## Update\nVersion 53 is ready.', idempotency_key: 'version' };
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
  for (const chat of [from.id, other.id, 'Recipient', '1234']) {
    assert.equal((await chat_send({ ...args, chat })).isError, true);
  }
  const cross = await chat_send({ ...args, chat: other.id, scope: 'all', idempotency_key: 'cross' });
  assert.equal(cross.structuredContent.status, 'pending');
  const pending = await chat_send(args);
  assert.match(pending.content[0].text, /cretli-widget id=/);
  const card = await getDecision(dataDir, pending.structuredContent.decision_id);
  assert.equal(card.humanOnly, true);
  assert.equal(card.summary, args.text);
  const retry = await chat_send(args);
  assert.equal(retry.structuredContent.decision_id, card.id);
  assert.equal(retry.content[0].text, pending.content[0].text);
  assert.equal((await executeDecision(card, 'send', dataDir, '', human)).reason, 'stale');
  assert.equal(getMockChatRunStartCount(), 0);
  assert.equal((await chat_send({ ...args, text: 'changed' })).isError, true);
  assert.equal((await executeDecision(card, 'send', dataDir)).reason, 'human_required');
  assert.equal(classifyDeckOptions(card).mode, 'list');
  assert.equal((await answer(card, 'send', true)).status, 403);
  const cancel = await answer(await getDecision(dataDir, cross.structuredContent.decision_id), 'cancel');
  assert.equal((await cancel.json()).decision.response.delivery, 'cancelled');
  assert.equal(getMockChatRunStartCount(), 0);
  seedMockChatRun(to.id, { busy: true });
  const responses = await Promise.all([answer(card, 'send'), answer(card, 'send')]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  const result = (await responses.find(r => r.ok).json()).decision;
  assert.equal(result.response.delivery, 'queued');
  assert.equal(getMailboxMessageById(result.response.messageId).kind, 'peer');
  assert.equal((await chat_send(args)).structuredContent.status, 'queued');
  seedMockChatRun(to.id, { busy: false });
  await drainChatMailbox(to.id);
  assert.equal((await chat_send(args)).structuredContent.status, 'delivered');
  const run = getMockChatRun(to.id);
  assert.ok(run.prompt.includes(from.id) && run.prompt.includes(args.text));
  assert.equal((await executeDecision(card, 'send', dataDir, '', human)).response.messageId, result.response.messageId);
  assert.equal(getMockChatRunStartCount(), 1);

  // An archived recipient is offered a restore instead of an error; the restore happens only on the human's answer.
  const parked = makeChat('Parked', dataDir, 'antigravity');
  assert.ok(await updateChatAsync(parked.id, { archived: true }));
  const archivedSend = await chat_send({ ...args, chat: parked.id.slice(0, 8), idempotency_key: 'parked' });
  assert.equal(archivedSend.structuredContent.status, 'pending');
  const archivedCard = await getDecision(dataDir, archivedSend.structuredContent.decision_id);
  assert.deepEqual(archivedCard.options.map(option => option.id), ['restore_send', 'cancel']);
  assert.equal((await executeDecision(archivedCard, 'send', dataDir, '', human)).ok, false);
  assert.ok((await getChatByIdAsync(parked.id)).archivedAt);
  // Invalidating the sender must also prevent the preliminary unarchive side effect.
  const alternate = makeChat('Alternate', dataDir, 'claude');
  const alternateSession = { ...session, chatId: alternate.id };
  const alternateTools = createCretliMcpToolHandlers(createInProcessMcpClient(alternateSession), alternateSession);
  const proposal = await alternateTools.chat_send({ ...args, chat: parked.id, idempotency_key: 'parked' });
  const abandoned = await getDecision(dataDir, proposal.structuredContent.decision_id);
  assert.notEqual(abandoned.id, archivedCard.id);
  await updateChatAsync(alternate.id, { archived: true });
  assert.equal((await answer(abandoned, 'restore_send')).status, 409);
  assert.ok((await getChatByIdAsync(parked.id)).archivedAt);
  const restored = await answer(archivedCard, 'restore_send');
  assert.equal(restored.status, 200);
  assert.equal((await restored.json()).decision.response.delivery, 'delivered');
  assert.ok(!(await getChatByIdAsync(parked.id)).archivedAt);
} finally {
  await new Promise(resolve => server.close(resolve));
  await closeDecisionStores();
}
