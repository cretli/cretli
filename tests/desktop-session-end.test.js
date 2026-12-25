import './helpers/isolated-data-dir.js';
/** How an ended desktop session reaches its chat card, asking again, and the accessibility switch. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup, tick, mockHelper } from './helpers/desktop-agent-fixture.js';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { createConsentWidgetBridge } from '../lib/chat-widgets/types/consent.js';
import { createAccessibilitySwitch } from '../lib/desktop/accessibility.js';
import { createDesktopService } from '../lib/desktop/service.js';
import { desktopEndView } from '../app_front/features/chat/widgets/consent/consentWidgetModel.js';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';

const input = { chatId: 'chat-1', workspaceKey: '/project', origin: 'interactive-chat', requestedLevel: 'view' };
const auth = { chatId: input.chatId, ownerSessionId: 'owner-1' };
const answer = { decision: 'grant', level: 'control', minutes: 5, actions: 50 };
const temp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-desktop-end-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

for (const locked of [true, false]) {
  test(`the settled card records why the session ended and the lock state (locked=${locked})`, async (t) => {
    const store = createChatWidgetStore({ dataDir: temp(t) });
    const bridge = createConsentWidgetBridge({ getStore: () => store, appendHistory: async () => {} });
    const fx = setup({ agentOptions: { requestUnlock: async (entry) => { entry.onUnlockTicket({ id: 'u', ref: 'r', expiresAt: 1 }); return async () => locked; } } });
    t.after(fx.cleanup);
    bridge.attach('desktop_agent', fx.agent);
    const card = fx.agent.request(input, { uid: 1001, id: 'c2' });
    await fx.agent.resolve(card.id, answer, auth);
    await card.outcome;
    const read = () => store.list('chat-1').find((row) => row.props.consent_id === card.id);
    assert.equal(read().resolution.decision, 'grant');
    assert.equal(desktopEndView(read()), null);
    await fx.agent.endGrant('sharing-ended');
    assert.equal(read().resolution.decision, 'grant');
    assert.deepEqual(read().resolution.end, { reason: 'sharing-ended', locked });
    const view = desktopEndView(read());
    assert.equal(view.textKey, 'chatWidgets.desktopEnd.sharing');
    assert.equal(view.warn, !locked);
    assert.equal(view.canAskAgain, true);
  });
}

test('asking again raises a new card for the same chat only and grants nothing', async (t) => {
  const fx = setup();
  t.after(fx.cleanup);
  const first = fx.agent.request(input);
  assert.equal((await fx.agent.requestAgain(first.id, 'chat-1')).error, 'desktop-request-unknown');
  await fx.agent.resolve(first.id, answer, auth);
  await fx.agent.endGrant('expired');
  await fx.clock.advance(2000);
  assert.equal((await fx.agent.requestAgain(first.id, 'chat-2')).error, 'desktop-request-unknown');
  const again = await fx.agent.requestAgain(first.id, 'chat-1');
  assert.equal(again.ok, true);
  assert.notEqual(again.id, first.id);
  assert.equal(again.entry.requestedLevel, 'view');
  assert.equal(fx.agent.state('chat-1').consent, null);
  assert.equal((await fx.agent.requestAgain(first.id, 'chat-1')).error, 'desktop-consent-pending');
});

test('an unsigned unlock that expired is named and can be asked for again', async (t) => {
  const fx = setup({ agentOptions: { requestUnlock: async (entry) => { entry.unlockExpired = true; return null; } } });
  t.after(fx.cleanup);
  const events = [];
  fx.agent.observe((event) => events.push(event));
  const card = fx.agent.request(input, { uid: 1001, id: 'c2' });
  await fx.agent.resolve(card.id, answer, auth);
  assert.deepEqual(events.filter((e) => e.type === 'end').map((e) => e.reason), ['desktop-unlock-expired']);
  assert.equal((await fx.agent.requestAgain(card.id, 'chat-1')).ok, true);
});

test('every end reason has a text in both languages', () => {
  const lookup = (pack, key) => key.split('.').reduce((node, part) => node?.[part], pack);
  for (const decision of ['grant', 'error']) {
    for (const reason of ['released-by-agent', 'takeover', 'stopped', 'expired', 'limit', 'sharing-ended', 'screen-locked', 'monitor-changed', 'logout',
      'policy-off', 'consent-required', 'desktop-unlock-expired', 'revoked', 'helper-lost', 'toString']) {
      const view = desktopEndView({ type: 'consent', props: { kind: 'desktop_agent' }, resolution: { decision, end: { reason, locked: false } } });
      for (const pack of [en, pl]) for (const key of [view.textKey, view.lockKey]) assert.equal(typeof lookup(pack, key), 'string', key);
    }
  }
});

function fakeBus(state) {
  return async (method, name, value) => {
    if (state.fail) throw new Error('no bus');
    if (method === 'Get') return `(<${state[name]}>,)`;
    state.writes.push(value);
    state[name] = value === '<true>';
    return '()';
  };
}

test('accessibility is on only for the session, and a crash is cleaned up later', async (t) => {
  const file = path.join(temp(t), 'desktop', 'marker');
  const state = { IsEnabled: false, ScreenReaderEnabled: false, writes: [], fail: false };
  const make = () => createAccessibilitySwitch({ file, call: fakeBus(state), log: {} });
  // Not awaited: the end of a session may arrive while its start is still switching.
  const first = make();
  void first.enable();
  await first.restore();
  assert.deepEqual(state.writes, ['<true>', '<false>']);
  assert.equal(fs.existsSync(file), false);

  await make().enable();
  state.fail = true;
  await make().restore();
  assert.equal(fs.existsSync(file), true);
  state.fail = false;
  await make().restore();
  assert.equal(state.IsEnabled, false);

  state.writes.length = 0;
  state.IsEnabled = true;
  await make().enable();
  await make().restore();
  assert.deepEqual(state.writes, []);

  state.IsEnabled = false;
  await make().enable();
  state.ScreenReaderEnabled = true;
  await make().restore();
  assert.equal(state.IsEnabled, true);
  assert.equal(fs.existsSync(file), false);
});

test('the service switches accessibility only for agent sessions with window access', async () => {
  for (const wireframe of [true, false]) {
    const calls = [];
    const accessibility = { enable: async () => { calls.push('on'); }, restore: async () => { calls.push('off'); } };
    const service = createDesktopService({ enabled: true, supported: true, platform: 'linux', launch: () => mockHelper(), linux: { accessibility }, helperPingMs: 1e9 });
    await service.start('agent:chat-1', { agent: true, agentUntil: Date.now() + 60000, wireframe });
    await service.stopOwner('agent:chat-1', 'stopped');
    await tick();
    service.dispose();
    assert.deepEqual(calls, wireframe ? ['on', 'off'] : []);
  }
});
