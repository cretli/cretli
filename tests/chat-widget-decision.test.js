import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDecisionWidgetStateSync, decisionWidgetState, describeDecisionWidgetLine } from '../lib/chat-widgets/types/decision.js';
import { validateChatWidget } from '../lib/chat-widgets/registry.js';
import { registerChatWidgetRoutes } from '../lib/chat-widgets/routes.js';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { WIDGET_MCP_TOOLS } from '../lib/mcp/builtin/widget-tools.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { decisionAnswerLabel, resolveDecisionWidgetView } from '../app_front/features/chat/widgets/decision/decisionWidgetModel.js';
import { renderDecisionWidget } from '../app_front/features/chat/widgets/decision/index.js';
import { renderDecisionCard } from '../app_front/features/decisions/decisionCardHost.js';
import { en } from '../app_front/i18n/en.js';
import { flattenLit } from './helpers/flatten-lit.js';

const pending = {
  id: 'dec-1', kind: 'question', status: 'pending', revision: 3, title: 'Pick a port', summary: 'Two options',
  options: [
    { id: 'a', label: 'Use 3000', effect: 'Restart on 3000', risk: 'medium', reversible: false },
    { id: 'b', label: 'Keep 5173', effect: 'No change', risk: 'medium', reversible: false },
  ],
  recommended: 'a', why: 'Matches the proxy', workspaceFolder: '/ws', subject: { chatId: 'chat-1' },
};
const decided = { ...pending, status: 'decided', optionId: 'a', response: { text: '' } };

// Props schema.
assert.equal(validateChatWidget('decision', { decision_id: 'dec-1' }).ok, true);
assert.equal(validateChatWidget('decision', { decision_id: '' }).ok, false);
assert.equal(validateChatWidget('decision', { decision_id: 'dec-1', option: 'a' }).ok, false, 'an option can never ride in the props');

// Instance state follows the card.
assert.equal(decisionWidgetState(pending), 'live');
assert.equal(decisionWidgetState({ status: 'deciding' }), 'live');
assert.equal(decisionWidgetState(decided), 'done');
assert.equal(decisionWidgetState({ status: 'stale' }), 'done');
assert.equal(decisionWidgetState({ status: 'expired' }), 'expired');
assert.equal(decisionWidgetState(null), 'live');

// Fallback text.
assert.equal(describeDecisionWidgetLine(pending, 'dec-1'), 'Decision "Pick a port" — pending; options: Use 3000 — Restart on 3000 | Keep 5173 — No change; recommended: a. Only the human resolves it.');
assert.equal(describeDecisionWidgetLine(decided, 'dec-1'), 'Decision "Pick a port" — decided: a');
assert.match(describeDecisionWidgetLine(null, 'dec-x'), /^Decision dec-x — not found/);

// Widget view state.
assert.deepEqual(resolveDecisionWidgetView(null, ''), { kind: 'loading' });
assert.deepEqual(resolveDecisionWidgetView(null, 'not_found'), { kind: 'missing' });
assert.deepEqual(resolveDecisionWidgetView(null, 'load_failed'), { kind: 'error' });
assert.equal(resolveDecisionWidgetView(pending, '').state, 'live');
assert.deepEqual(resolveDecisionWidgetView(decided, ''), { kind: 'card', state: 'done', labelKey: 'chatWidgets.decision.resolved', answer: 'Use 3000' });
assert.equal(resolveDecisionWidgetView({ ...pending, status: 'expired' }, '').labelKey, 'chatWidgets.decision.expired');
assert.equal(resolveDecisionWidgetView({ ...pending, status: 'stale' }, '').labelKey, 'chatWidgets.decision.closed');
assert.equal(decisionAnswerLabel({ ...decided, optionId: '__other__', response: { text: 'Use 8080' } }), 'Use 8080');

// The shared card renderer (also used by the Decisions panel): pending shows the options with the
// recommendation; a decided card has no option buttons; a queued answer shows Undo.
{
  const host = { pending: new Map(), autonomy: null, detailId: '', readDraft: () => '', evidence: () => '' };
  const markup = flattenLit(renderDecisionCard(host, pending));
  assert.match(markup, /data-card-id="dec-1" data-decision-status="pending"/);
  assert.match(markup, /class="decision-option primary" data-option-id="a"/);
  assert.match(markup, /class="decision-option secondary" data-option-id="b"/);
  assert.ok(markup.includes('Restart on 3000'));
  assert.ok(markup.includes(en.decisions.sendOther), 'the card carries the free-text answer like the panel');
  const done = flattenLit(renderDecisionCard(host, decided));
  assert.doesNotMatch(done, /data-option-id=/);
  assert.match(done, /data-decision-outcome/);
  const queued = flattenLit(renderDecisionCard({ ...host, pending: new Map([['dec-1', {}]]) }, pending));
  // A queued answer renders the countdown bar (its text and Undo label are properties).
  assert.match(queued, /<cr-countdown-bar/);
  assert.doesNotMatch(queued, /data-option-id=/);
}
assert.match(flattenLit(renderDecisionWidget({ id: 'w-1', chatId: 'chat-1', state: 'live', props: { decision_id: 'dec-1' } })),
  /<cr-decision-widget decision-id="dec-1" widget-id="w-1" chat-id="chat-1" instance-state="live">/);

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-widget-decision-'));
try {
  // Server sync: reading the instance settles it once the card is decided; open cards stay live.
  const store = createChatWidgetStore({ dataDir });
  /** @type {Array<{ chatId: string, widgetId: string }>} */
  const changes = [];
  store.setOnChanged((change) => changes.push(change));
  const live = store.create({ chatId: 'chat-1', type: 'decision', props: { decision_id: 'dec-1' } });
  const other = store.create({ chatId: 'chat-1', type: 'todo', props: { todo_ids: ['t-1'] } });
  /** @type {Record<string, any>} */
  const cards = { 'dec-1': pending };
  const sync = createDecisionWidgetStateSync({ store, getDecision: async (id) => cards[id] || null });
  assert.equal((await sync(live)).state, 'live');
  assert.equal((await sync(other)), other, 'other types are untouched');

  /** @type {Record<string, Function>} */
  const routes = {};
  const app = { get(/** @type {string} */ route, /** @type {Function} */ fn) { routes[route] = fn; } };
  registerChatWidgetRoutes(app, { store, getSessionId: () => 'session', syncItem: sync });
  const call = async (/** @type {string} */ route, /** @type {any} */ req) => {
    /** @type {any} */
    const res = { statusCode: 200, body: null, status(/** @type {number} */ code) { this.statusCode = code; return this; }, json(/** @type {any} */ body) { this.body = body; return this; } };
    await routes[route](req, res);
    return res;
  };
  const before = await call('/api/chat-widgets/:id', { params: { id: live.id }, query: { chatId: 'chat-1' } });
  assert.equal(before.body.item.state, 'live');
  cards['dec-1'] = decided;
  const changesBefore = changes.length;
  const after = await call('/api/chat-widgets/:id', { params: { id: live.id }, query: { chatId: 'chat-1' } });
  assert.equal(after.body.item.state, 'done');
  assert.equal(store.get(live.id, 'chat-1').state, 'done', 'the settled state is persisted');
  assert.equal(changes.length, changesBefore + 1, 'one chatWidgetChanged for the transition');
  const again = await call('/api/chat-widgets/:id', { params: { id: live.id }, query: { chatId: 'chat-1' } });
  assert.equal(again.body.item.state, 'done');
  assert.equal(changes.length, changesBefore + 1, 'no further writes once settled');
  const list = await call('/api/chat-widgets', { query: { chatId: 'chat-1' } });
  assert.deepEqual(list.body.items.map((/** @type {any} */ item) => item.state), ['done', 'live']);
  // A failing lookup keeps the stored item.
  const failing = createDecisionWidgetStateSync({ store, getDecision: async () => { throw new Error('store down'); } });
  const third = store.create({ chatId: 'chat-1', type: 'decision', props: { decision_id: 'dec-2' } });
  assert.equal((await failing(third)).state, 'live');

  // widget_show with a client that lacks the workspace-scoped read falls back to the chat-scoped
  // decision_request read (the workspace path is covered by chat-widget-decision-workspace.test.js).
  const handler = WIDGET_MCP_TOOLS[0].handler;
  setBuiltinMcpRuntimeDeps({ dataDir, chatWidgetStore: createChatWidgetStore({ dataDir }) });
  const session = { chatId: 'chat-1', workspaceFolder: dataDir };
  /** @type {any[]} */
  const requests = [];
  const client = {
    async decisionRequest(/** @type {any} */ input) {
      requests.push(input);
      if (input.decisionId !== 'dec-1' || input.chatId !== 'chat-1') throw Object.assign(new Error('Decision outside calling chat'), { code: 'OUT_OF_SCOPE' });
      return { ok: true, decision: pending, pending: true };
    },
  };
  const result = await handler({ type: 'decision', props: { decision_id: 'dec-1' } }, { session, client });
  const lines = result.content.map((/** @type {any} */ part) => part.text || '').join('\n').split('\n');
  assert.equal(lines[0], 'Chat widget decision (live)');
  assert.equal(lines[1], describeDecisionWidgetLine(pending, 'dec-1'));
  assert.match(lines[2], /^cretli-widget id=/);
  assert.deepEqual(requests[0], { decisionId: 'dec-1', workspaceFolder: dataDir, chatId: 'chat-1', waitMs: 0 });
  assert.equal(Object.keys(requests[0]).some((key) => /option/i.test(key)), false, 'widget_show never sends an answer');
  const count = createChatWidgetStore({ dataDir }).list('chat-1').length;
  await assert.rejects(handler({ type: 'decision', props: { decision_id: 'dec-foreign' } }, { session, client }), /not linked to this chat/);
  // The remote client returns the refusal as a body instead of throwing.
  const remote = { async decisionRequest() { return { ok: false, code: 'OUT_OF_SCOPE', error: 'Decision outside calling chat' }; } };
  await assert.rejects(handler({ type: 'decision', props: { decision_id: 'dec-1' } }, { session, client: remote }), /not linked to this chat/);
  assert.equal(createChatWidgetStore({ dataDir }).list('chat-1').length, count, 'a refused card stores no instance');
} finally {
  fs.rmSync(dataDir, { recursive: true, force: true });
}
