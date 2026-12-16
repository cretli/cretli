/**
 * Chat consent card for the workspace "Cretli Chrome extension" Browser policy
 * (`chrome_ext_policy`): a disabled policy raises a card instead of a bare error,
 * and once / allow / deny decide whether the chrome_ext_* call proceeds.
 */
import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createChromeExtPolicyConsent, CHROME_EXT_POLICY_CONSENT_KIND } from '../lib/browser/chrome-ext-policy-consent.js';
import { createChromeExtToolExecutor } from '../lib/mcp/builtin/chrome-ext-tools.js';
import { validateChatWidget } from '../lib/chat-widgets/registry.js';
import { CONSENT_WIDGET_DECISIONS, consentWidgetPresentation, consentWidgetSummary } from '../lib/chat-widgets/types/consent.js';
import { consentAnswerRequest } from '../app_front/features/chat/widgets/consent/consentWidgetModel.js';

const folder = '/work/acme';
const session = { chatId: 'chat-1', sessionId: 'run-1', harness: 'codex', workspaceFolder: folder, mode: 'agent' };

function setup({ waitMs = 1_000 } = {}) {
  const persisted = [];
  let enabled = false;
  // Timers stay referenced so node:test keeps the loop alive while a call waits.
  const consent = createChromeExtPolicyConsent({
    waitMs,
    setTimeoutFn: (fn, ms) => ({ handle: setTimeout(fn, ms), unref() {} }),
    clearTimeoutFn: (timer) => clearTimeout(timer?.handle),
    persistPolicy: (key) => { persisted.push(key); enabled = true; },
  });
  const created = [];
  consent.observe((event) => { if (event.type === 'create') created.push(event); });
  const calls = [];
  const execute = createChromeExtToolExecutor({
    loadChat: async () => ({ id: session.chatId, workspaceFolder: folder }),
    resolveOwner: () => 'user-1', ownerActive: () => true,
    allowsExtension: () => enabled,
    policyConsent: () => consent,
    bridge: {
      status: () => ({ paired: true, connected: true }),
      async execute(context, name) { await context.authorize(); calls.push(name); return { ok: true, data: {} }; },
    },
  });
  return { consent, created, persisted, calls, execute };
}

const waitForCard = async (created) => {
  for (let i = 0; i < 50 && !created.length; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(created.length, 1, 'a consent card is raised');
  return created[0];
};

test('allow turns the workspace policy on and the waiting call proceeds', async () => {
  const fx = setup();
  const pending = fx.execute('chrome_ext_docs', { tabId: 1 }, session);
  const card = await waitForCard(fx.created);
  assert.equal(card.chatId, 'chat-1');
  assert.equal(card.entry.toolName, 'chrome_ext_docs');
  assert.equal('workspaceKey' in card.entry, false, 'the workspace key stays server-side');
  assert.deepEqual(fx.consent.resolve(card.id, 'allow', { chatId: 'other' }), { ok: false, status: 403, error: 'forbidden-chat' });
  assert.equal(fx.consent.resolve(card.id, 'allow', { chatId: 'chat-1' }).ok, true);
  await pending;
  assert.equal(fx.persisted.length, 1);
  assert.deepEqual(fx.calls, ['list_documents']);
});

test('once allows only this chat in memory; deny refuses', async () => {
  const fx = setup();
  const first = fx.execute('chrome_ext_docs', { tabId: 1 }, session);
  const card = await waitForCard(fx.created);
  fx.consent.resolve(card.id, 'once', { chatId: 'chat-1' });
  await first;
  await fx.execute('chrome_ext_docs', { tabId: 1 }, session);
  assert.equal(fx.created.length, 1, 'the once grant is reused without a new card');
  assert.equal(fx.persisted.length, 0);

  const other = setup();
  const denied = other.execute('chrome_ext_docs', { tabId: 1 }, session);
  const otherCard = await waitForCard(other.created);
  other.consent.resolve(otherCard.id, 'deny', { chatId: 'chat-1' });
  await assert.rejects(denied, (error) => error.code === 'OUT_OF_SCOPE' && /chrome-ext-policy-denied/.test(error.message));
  assert.deepEqual(other.calls, []);
});

test('an unanswered card returns a pending error and the card stays live', async () => {
  const fx = setup({ waitMs: 5 });
  await assert.rejects(fx.execute('chrome_ext_docs', { tabId: 1 }, session),
    (error) => error.code === 'OUT_OF_SCOPE' && /chrome-ext-policy-pending/.test(error.message));
  assert.equal(fx.consent.list('chat-1').length, 1);
  assert.equal(fx.consent.settleByWorkspace(() => true), 1);
  assert.equal(fx.consent.list('chat-1').length, 0);
});

test('widget kind, decisions, presentation and REST route', () => {
  assert.equal(CHROME_EXT_POLICY_CONSENT_KIND, 'chrome_ext_policy');
  assert.deepEqual([...CONSENT_WIDGET_DECISIONS.chrome_ext_policy], ['once', 'allow', 'deny']);
  assert.equal(validateChatWidget('consent', { kind: 'chrome_ext_policy', consent_id: 'cep-1' }).ok !== false, true);
  assert.deepEqual(consentWidgetPresentation('chrome_ext_policy', { toolName: 'chrome_ext_open', expiresAt: 5 }),
    { toolName: 'chrome_ext_open', expiresAt: 5 });
  assert.equal(consentWidgetSummary('chrome_ext_policy', { toolName: 'chrome_ext_open' }), 'chrome_ext_open');
  assert.deepEqual(consentAnswerRequest('chrome_ext_policy', 'cep-1', 'chat-1', 'allow'),
    { url: '/api/browser/chrome-ext/policy-consents/cep-1', body: { chatId: 'chat-1', decision: 'allow' } });
});
