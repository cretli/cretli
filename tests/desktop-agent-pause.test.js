import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, tick } from './helpers/desktop-agent-fixture.js';
import { getDesktopLock, evaluateMcpToolCall } from '../lib/desktop/agent-lock.js';
import { createDesktopToolExecutor } from '../lib/mcp/builtin/desktop-tools.js';
import { wakeChatAfterDesktopGrant, consumeDesktopGrantWake } from '../lib/desktop/grant-wake.js';
import { consentWidgetPresentation } from '../lib/chat-widgets/types/consent.js';
import { expectUnlockCard, forgetUnlockCard, readAdminMethod, saveAdminMethod, takeUnlockCard } from '../app_front/features/chat/widgets/consent/consentWidgetModel.js';
import { desktopAgentBannerView } from '../app_front/features/devices/desktopAgentBannerModel.js';

const owner = { ownerSessionId: 'owner-1' };
const click = { op: 'click', shotId: 'old', x: 1, y: 1 };
const shots = { save: () => ({ id: 'shot', path: '/x', width: 10, height: 10 }), get: () => true, purgeConsent() {}, purgeAll() {} };
const blocked = (toolName, chatId = 'chat-1') => evaluateMcpToolCall({ builtin: true, toolName, chatId }).blocked;

async function suspended(fx) {
  const pausing = fx.agent.suspend('chat-1');
  await tick();
  assert.equal(getDesktopLock().state, 'releasing', 'the lock outlives the release');
  await fx.clock.advance(1000);
  return pausing;
}

test('an agent pause lifts the lock inside one consent and the next screenshot restores it', async () => {
  const fx = setup({ agentOptions: { shots } });
  try {
    await fx.grant();
    assert.equal(blocked('chrome_ext_status'), true);
    assert.equal(blocked('desktop_pause'), false);
    assert.equal(blocked('desktop_pause', 'chat-2'), true);
    const state = await suspended(fx);
    assert.equal(state.consent.pausedBy, 'agent');
    assert.equal(getDesktopLock().state, 'inactive');
    assert.equal(blocked('chrome_ext_status'), false);
    const before = fx.helper.events.length;
    await assert.rejects(fx.agent.perform('chat-1', click), { code: 'screenshot-required' });
    assert.equal(fx.helper.events.length, before, 'no input while paused');
    assert.equal(fx.agent.request({ chatId: 'chat-2', workspaceKey: '/work', origin: 'interactive-chat' }).error, 'desktop-consent-active');

    await Promise.all([fx.agent.capture('chat-1'), fx.agent.capture('chat-1')]);
    assert.equal(getDesktopLock().state, 'active');
    assert.equal(fx.agent.state('chat-1').consent.paused, false);
    assert.equal(fx.launches.length, 1, 'the same desktop session');
    await fx.clock.advance(5000);
    assert.equal(getDesktopLock().state, 'active', 'a late release timer does not lift the new lock');
  } finally { fx.cleanup(); }
});

test('the agent cannot resume a pause of the owner', async () => {
  const fx = setup({ agentOptions: { shots, pauseWaitMs: 0 } });
  try {
    await fx.grant();
    await suspended(fx);
    await fx.agent.pause(owner);
    await assert.rejects(Promise.race([fx.agent.capture('chat-1'), fx.clock.advance(10).then(() => new Promise(() => {}))]), { code: 'desktop-paused' });
    assert.equal(getDesktopLock().state, 'inactive');
    await fx.agent.resume(owner);
    assert.equal(fx.agent.state().consent.paused, false);
  } finally { fx.cleanup(); }
});

test('an owner pause during the agent resume wins', async () => {
  const fx = setup({ agentOptions: { shots } });
  try {
    await fx.grant();
    await suspended(fx);
    let finish;
    const gate = new Promise((resolve) => { finish = resolve; });
    const control = fx.service.control;
    fx.service.control = async (...args) => { if (args[2]) await gate; return control(...args); };
    const capture = assert.rejects(fx.agent.capture('chat-1'), { code: 'desktop-paused' });
    await tick();
    await fx.agent.pause(owner);
    finish();
    await capture;
    await fx.clock.advance(2000);
    assert.equal(fx.agent.state().consent.paused, true);
    assert.equal(getDesktopLock().state, 'inactive');
  } finally { fx.cleanup(); }
});

test('a paused consent still expires, and a chat without consent cannot pause', async () => {
  const fx = setup({ agentOptions: { shots } });
  try {
    await assert.rejects(fx.agent.suspend('chat-1'), { code: 'desktop-no-consent' });
    await fx.grant({ minutes: 5 });
    await assert.rejects(fx.agent.suspend('chat-2'), { code: 'desktop-no-consent' });
    await suspended(fx);
    await fx.clock.advance(5 * 60000);
    assert.equal(fx.agent.state().active, false);
  } finally { fx.cleanup(); }
});

test('desktop_status waits for the answer and drops the queued wake-up of that grant', async () => {
  const fx = setup();
  const seen = [];
  try {
    const run = createDesktopToolExecutor({
      agent: fx.agent, service: fx.service, loadChat: async (id) => ({ id, workspaceFolder: process.cwd() }),
      resolveOwner: () => 'owner-1', ownerActive: () => true, consumeWake: async (...args) => { seen.push(args); },
    });
    const session = { chatId: 'chat-1', workspaceFolder: process.cwd(), mode: 'agent', harness: 'claude' };
    await assert.rejects(run('desktop_status', { wait_ms: 24001 }, session), { code: 'VALIDATION_ERROR' });
    const card = fx.agent.request({ chatId: 'chat-1', workspaceKey: '/work', origin: 'interactive-chat' });
    let answered = false;
    const waiting = run('desktop_status', { wait_ms: 24000 }, session).then((result) => { answered = true; return result; });
    await tick(20);
    assert.equal(answered, false);
    await fx.agent.resolve(card.id, { decision: 'grant', level: 'view', minutes: 5, actions: 50 }, { chatId: 'chat-1', ...owner });
    assert.equal((await waiting).structuredContent.consent.id, card.id);
    assert.deepEqual(seen, [['chat-1', card.id]]);
  } finally { fx.cleanup(); }
});

test('the wait ends by time and by a dropped connection', async () => {
  const fx = setup();
  try {
    fx.agent.request({ chatId: 'chat-1', workspaceKey: '/work', origin: 'interactive-chat' });
    const timed = fx.agent.whenSettled('chat-1', 1000);
    await fx.clock.advance(1000);
    await timed;
    const gone = new AbortController();
    const dropped = fx.agent.whenSettled('chat-1', 1000, gone.signal);
    gone.abort();
    await dropped;
  } finally { fx.cleanup(); }
});

test('a grant wakes the chat once and a failure never throws', async () => {
  const calls = [];
  const load = async () => ({
    wakeChatWithHumanAnswer: async (input) => { calls.push(input); return { ok: true }; },
    consumeQueuedHumanAnswer: async (input) => { calls.push(input); return true; },
  });
  await wakeChatAfterDesktopGrant('chat-1', 'dag-1', { load });
  await consumeDesktopGrantWake('chat-1', 'dag-1', { load });
  assert.equal(calls[0].requestId, calls[1].requestId);
  assert.match(calls[0].displayText, /[a-z]/i, 'readable in the chat, not an icon alone');
  assert.equal((await wakeChatAfterDesktopGrant('chat-1', 'x', { load: async () => { throw new Error('no'); }, log: {} })).ok, false);
});

test('only the unlock card that follows the consent opens by itself, once', () => {
  assert.equal(takeUnlockCard('chat-1', 0), false);
  expectUnlockCard('chat-1', 0);
  assert.equal(takeUnlockCard('chat-2', 1), false);
  assert.equal(takeUnlockCard('chat-1', 1), true);
  assert.equal(takeUnlockCard('chat-1', 1), false);
  expectUnlockCard('chat-1', 0);
  assert.equal(takeUnlockCard('chat-1', 20000), false, 'too late');
  expectUnlockCard('chat-1', 0);
  forgetUnlockCard('chat-1');
  assert.equal(takeUnlockCard('chat-1', 1), false);
  assert.equal(consentWidgetPresentation('admin_run', { purpose: 'desktop_unlock' }).purpose, 'desktop_unlock');
  assert.equal(consentWidgetPresentation('admin_run', { purpose: 'other' }).purpose, undefined);
});

test('the phone app opens the signing method chosen before, and none before the first choice', () => {
  const kept = new Map();
  const storage = /** @type {any} */ ({ getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value) });
  assert.equal(readAdminMethod(storage), '');
  saveAdminMethod('browser', storage);
  assert.equal(readAdminMethod(storage), 'browser');
  saveAdminMethod('phone', storage);
  assert.equal(readAdminMethod(storage), 'phone');
  kept.set([...kept.keys()][0], 'other');
  assert.equal(readAdminMethod(storage), '');
  const denied = /** @type {any} */ ({ getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } });
  saveAdminMethod('phone', denied);
  assert.equal(readAdminMethod(denied), '');
});

test('banner: the owner can hold an agent that paused itself', () => {
  const view = desktopAgentBannerView({ active: true, lock: 'inactive', consent: { level: 'control', paused: true, pausedBy: 'agent' } });
  assert.deepEqual([view.suspended, view.canPause, view.canResume, view.canStop], [true, true, false, true]);
});
