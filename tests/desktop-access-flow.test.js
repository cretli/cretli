import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/desktop-agent-fixture.js';
import { lockedDisplay, requestUnlock, unlockCommand } from '../lib/desktop/linux-session.js';
import { consentWidgetPresentation, createConsentWidgetBridge } from '../lib/chat-widgets/types/consent.js';

const input = { chatId: 'chat-1', workspaceKey: '/project', origin: 'interactive-chat' };
const auth = { chatId: input.chatId, ownerSessionId: 'owner-1' };
const answer = { decision: 'grant', level: 'view', minutes: 5, actions: 50 };
const target = { uid: 1001, id: 'c2' };

test('one-time access survives checks only until revoked and never persists', async () => {
  let allowed = true;
  const fx = setup({ policy: false, agentOptions: { canAsk: () => allowed, remember: assert.fail } });
  try {
    const card = fx.agent.request(input);
    assert.equal(card.entry.askOnce, true);
    assert.equal((await fx.agent.resolve(card.id, answer, auth)).ok, true);
    await fx.agent.screenshot(input.chatId);
    allowed = false;
    await fx.agent.policyChanged();
    assert.equal(fx.agent.state().active, false);
    assert.equal(fx.agent.request(input).error, 'desktop-policy-off');
  } finally { fx.cleanup(); }
});

test('only the owner can remember a project and the next session still needs a card', async () => {
  const saved = [];
  const fx = setup({ policy: false, agentOptions: { canAsk: () => true, remember(key) { saved.push(key); fx.state.policy = true; } } });
  try {
    const card = fx.agent.request(input);
    const grant = { ...answer, remember: true };
    assert.equal((await fx.agent.resolve(card.id, grant, { ...auth, ownerSessionId: '' })).ok, false);
    assert.deepEqual(saved, []);
    assert.equal((await fx.agent.resolve(card.id, grant, auth)).ok, true);
    assert.deepEqual(saved, [input.workspaceKey]);
    await fx.agent.endGrant();
    assert.equal(fx.agent.request(input).entry.askOnce, undefined);
    assert.equal(fx.agent.state().active, false);
  } finally { fx.cleanup(); }
});

for (const outcome of ['deny', 'grant', 'takeover', 'logout', 'sharing-ended']) {
  test('signed unlock before helper startup and relock on exit: ' + outcome, async () => {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    let locks = 0;
    const fx = setup({ agentOptions: { requestUnlock: async (entry) => { entry.onUnlockTicket({ id: 'ticket', ref: 'r1', expiresAt: 1 }); return pending; } } });
    try {
      const card = fx.agent.request(input, target);
      assert.equal(card.entry.locked, true);
      assert.equal(card.entry.target, undefined);
      const reply = await fx.agent.resolve(card.id, answer, auth);
      assert.equal(reply.decision, 'pending');
      assert.equal(reply.unlock.id, 'ticket');
      assert.equal(fx.agent.get(card.id).stage, 'sign');
      assert.equal(fx.agent.get(card.id).unlock.ref, 'r1');
      assert.equal(fx.launches.length, 0);
      if (outcome === 'logout') await fx.agent.sessionRevoked(auth.ownerSessionId);
      finish(outcome === 'deny' ? null : async () => { locks++; return true; });
      const success = ['grant', 'takeover', 'sharing-ended'].includes(outcome);
      assert.equal(await card.outcome, success ? 'grant' : 'error');
      assert.equal(fx.launches.length, Number(success));
      await fx.agent.endGrant(outcome);
      assert.equal(locks, Number(['grant', 'logout', 'sharing-ended'].includes(outcome)));
      if (outcome === 'sharing-ended') {
        const last = fx.agent.state(input.chatId).lastRequest;
        assert.equal(last.reason, outcome);
        assert.equal(last.locked, true);
      }
    } finally { fx.cleanup(); }
  });
}

test('locked display must be local, active, graphical and owned by the server user', async () => {
  const info = 'User=1001\nActive=yes\nRemote=no\nType=wayland\nLockedHint=yes';
  const display = text => lockedDisplay(async op => op === 'show-user' ? 'c2' : text, 1001);
  assert.deepEqual(await display(info), target);
  for (const bad of ['Remote=yes', 'Active=no', 'User=1002', 'Type=tty', 'LockedHint=no'])
    assert.equal(await display(info + '\n' + bad), null);
  assert.throws(() => unlockCommand({ ...target, id: 'c2; whoami' }, 1000));
  assert.match(unlockCommand(target, 1000), /unlock-session c2$/);
});

test('Admin ticket is scoped to the chat, checked once and followed by a lock check', async () => {
  const calls = [];
  let locked = true;
  const query = async (op, ...args) => {
    if (op === 'show-user') return 'c2';
    if (op === 'lock-session') locked = true;
    if (args.includes('User') && args.includes('--value')) return String(target.uid);
    if (args.includes('--value')) return locked ? 'yes' : 'no';
    return 'User=1001\nActive=yes\nRemote=no\nType=x11\nLockedHint=yes';
  };
  const registry = { admin: { tools: ['admin_shell', 'admin_status'].map(name => ({ name, handler(args, { session, embedded }) {
    calls.push(name);
    assert.equal(embedded, true);
    assert.equal(session.chatId, input.chatId);
    if (name === 'admin_shell') return { structuredContent: { id: 'ticket', ref: 'r1' } };
    assert.equal(args.id, 'ticket');
    locked = false;
    return { structuredContent: { status: 'done', result: { code: 0 } } };
  } })) } };
  const tickets = [];
  const relock = await requestUnlock({ ...input, target, expiresAt: Date.now() + 60000, onUnlockTicket: (ticket) => tickets.push(ticket) }, () => true, registry, query);
  assert.equal(locked, false);
  assert.equal(await relock(), true);
  assert.deepEqual(calls, ['admin_shell', 'admin_status']);
  assert.deepEqual(tickets.map(({ id, ref }) => [id, ref]), [['ticket', 'r1']]);
});

for (const status of ['unknown', 'throw', 'denied', 'expired', 'failed', 'changed-owner']) {
  test('unlock cleanup after ' + status, async () => {
    let locks = 0;
    let attempts = 0;
    let locked = true;
    const query = async (op, ...args) => {
      if (op === 'show-user') return target.id;
      if (op === 'lock-session') {
        if (++locks === 1) throw new Error('temporary error');
        locked = true;
        return;
      }
      if (!args.includes('--value')) return 'User=1001\nActive=yes\nRemote=no\nType=x11\nLockedHint=yes';
      if (args.includes('User')) return status === 'changed-owner' ? '2002' : String(target.uid);
      return locked ? 'yes' : 'no';
    };
    const registry = { admin: { tools: [
      { name: 'admin_shell', handler() { attempts++; return { structuredContent: { id: 'ticket' } }; } },
      { name: 'admin_status', handler() {
        if (['denied', 'expired'].includes(status)) return { structuredContent: { status } };
        locked = false;
        if (status === 'throw') throw new Error('lost response');
        if (status === 'failed') return { structuredContent: { status: 'done', result: { code: 1 } } };
        return { structuredContent: { status: 'unknown' } };
      } },
    ] } };
    const entry = { ...input, target, expiresAt: Date.now() + 60000 };
    assert.equal(await requestUnlock(entry, () => true, registry, query), null);
    assert.equal(attempts, 1);
    assert.equal(entry.unlockDenied, status === 'denied' ? true : undefined);
    const skipped = ['denied', 'expired'].includes(status);
    assert.equal(locks, skipped || status === 'changed-owner' ? 0 : 2);
    assert.equal(entry.relockConfirmed, skipped ? undefined : status !== 'changed-owner');
  });
}

for (const result of [true, false, 'throw']) {
  test('failed helper startup reports relock result ' + result, async () => {
    const fx = setup({ agentOptions: { requestUnlock: async () => async () => {
      if (result === 'throw') throw new Error('lock failed');
      return result;
    } } });
    try {
      fx.helper.handlers.ping = () => { throw new Error('startup failed'); };
      const card = fx.agent.request(input, target);
      await fx.agent.resolve(card.id, answer, auth);
      assert.equal(await card.outcome, 'error');
      assert.equal(fx.agent.state(input.chatId).lastRequest.locked, result === true);
      assert.equal(fx.agent.busyForHandoff(), false);
    } finally { fx.cleanup(); }
  });
}

test('an unlock the owner refused settles the card as denied, a failed ticket answers with the error', async () => {
  for (const denied of [true, false]) {
    const fx = setup({ agentOptions: { requestUnlock: async (entry) => { if (denied) entry.unlockDenied = true; return null; } } });
    try {
      const card = fx.agent.request(input, target);
      const reply = await fx.agent.resolve(card.id, answer, auth);
      assert.equal(reply.ok, false);
      assert.equal(await card.outcome, denied ? 'deny' : 'error');
    } finally { fx.cleanup(); }
  }
});

test('the consent card carries the signing step and the Admin prompt gets no card of its own', () => {
  const unlock = { id: 'u1', ref: 'r1', expiresAt: 5 };
  const view = consentWidgetPresentation('desktop_agent', { locked: true, stage: 'sign', unlock });
  assert.deepEqual([view.stage, view.unlock], ['sign', unlock]);
  const created = [];
  const store = { create: (row) => { created.push(row); return { id: 'w1' }; } };
  const bridge = createConsentWidgetBridge({ getStore: () => store, appendHistory: async () => {} });
  bridge.onCreate('admin_run', { id: 'u1', chatId: 'chat-1', entry: { embedded: true } });
  assert.equal(created.length, 0);
  bridge.onCreate('admin_run', { id: 'u2', chatId: 'chat-1', entry: {} });
  assert.equal(created.length, 1);
});
