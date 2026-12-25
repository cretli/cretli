/** Owner routes of the desktop agent, the consent card bridge, the workspace flag and the lifecycle signals. */
import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import * as auth from '../lib/auth.js';
import { registerDesktopAgentRoutes } from '../lib/desktop/agent-routes.js';
import { desktopLockMiddleware } from '../lib/desktop/agent-lock.js';
import { setup, tick } from './helpers/desktop-agent-fixture.js';
import { createConsentWidgetBridge, consentWidgetPresentation, consentWidgetSummary, CONSENT_WIDGET_DECISIONS } from '../lib/chat-widgets/types/consent.js';
import { validateChatWidget } from '../lib/chat-widgets/registry.js';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { normalizePolicy } from '../lib/browser/url-policy.js';
import { setWorkspacePolicy, getWorkspacePolicy } from '../lib/browser/policy-store.js';
import { consentAnswerRequest, consentWidgetView } from '../app_front/features/chat/widgets/consent/consentWidgetModel.js';
import { desktopAgentBannerView, formatRemaining } from '../app_front/features/devices/desktopAgentBannerModel.js';
import { onChatDeleted, deleteChatAsync, addChatAsync } from '../lib/persist/chats-persist.js';

auth.setPassword('desktop-agent-routes-password');
const owner = auth.createSession();
const ownerHeaders = { cookie: `cr_session=${owner}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(owner), 'content-type': 'application/json' };

async function start(fx) {
  const app = express();
  app.use(express.json());
  app.use(auth.requireAuth);
  app.use(desktopLockMiddleware());
  registerDesktopAgentRoutes(app, { agent: fx.agent });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/desktop/agent`;
  const call = async (route, { method = 'POST', headers = ownerHeaders, body = {} } = {}) => {
    const res = await fetch(`${base}/${route}`, { method, headers, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { call, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('the answer carries the unlock ticket, and only the owner can ask again after the end', async () => {
  const unlock = { id: 'u1', ref: 'r1', expiresAt: 5 };
  const fx = setup({
    ownerActive: (id) => auth.isBrowserOwnerSessionActive(id),
    agentOptions: { requestUnlock: async (entry) => { entry.onUnlockTicket(unlock); await tick(20); return async () => true; } },
  });
  const api = await start(fx);
  try {
    const card = fx.agent.request({ chatId: 'chat-1', workspaceKey: '/w', origin: 'interactive-chat' }, { uid: 1001, id: 'c2' });
    const granted = await api.call(`consents/${card.id}`, { body: { chatId: 'chat-1', decision: 'grant', level: 'control', minutes: 15, actions: 50 } });
    assert.deepEqual(granted.body, { ok: true, decision: 'pending', unlock });
    assert.equal(await card.outcome, 'grant');
    assert.equal((await api.call(`consents/${card.id}/again`, { body: { chatId: 'chat-1' } })).status, 423);
    await fx.agent.endGrant('expired');
    await fx.clock.advance(1100);
    assert.equal((await api.call(`consents/${card.id}/again`, { headers: { cookie: ownerHeaders.cookie, 'content-type': 'application/json' }, body: { chatId: 'chat-1' } })).status, 403);
    assert.equal((await api.call(`consents/${card.id}/again`, { body: { chatId: 'chat-2' } })).status, 404);
    assert.equal((await api.call(`consents/${card.id}/again`, { body: { chatId: 'chat-1' } })).status, 200);
    assert.equal(fx.agent.list('chat-1').length, 1);
    assert.equal(fx.agent.state('chat-1').active, false);
  } finally { await api.close(); fx.cleanup(); }
});

test('only the signed-in owner (with CSRF) can answer the card and use Stop, Pause, Resume and Takeover', async () => {
  const fx = setup({ ownerActive: (id) => auth.isBrowserOwnerSessionActive(id) });
  const api = await start(fx);
  try {
    const requested = fx.agent.request({ chatId: 'chat-1', workspaceKey: '/w', origin: 'interactive-chat' });
    const grantBody = { chatId: 'chat-1', decision: 'grant', level: 'control', minutes: 15, actions: 50 };
    // Not allowed: anonymous, no CSRF, preview / agent sessions.
    assert.equal((await api.call(`consents/${requested.id}`, { headers: { 'content-type': 'application/json' }, body: grantBody })).status, 401);
    assert.equal((await api.call(`consents/${requested.id}`, { headers: { cookie: ownerHeaders.cookie, 'content-type': 'application/json' }, body: grantBody })).status, 403);
    for (const options of [{ browserPreview: true }, { agentSession: true }]) {
      const restricted = auth.createSession(options);
      const headers = { cookie: `cr_session=${restricted}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(restricted), 'content-type': 'application/json' };
      assert.equal((await api.call(`consents/${requested.id}`, { headers, body: grantBody })).status, 403);
      assert.equal((await api.call('stop', { headers })).status, 403);
      assert.equal((await api.call('state', { method: 'GET', headers })).status, 403);
    }
    assert.equal(fx.launches.length, 0);
    // A wrong chat id is refused, the right one answers.
    assert.equal((await api.call(`consents/${requested.id}`, { body: { ...grantBody, chatId: 'chat-2' } })).status, 403);
    const granted = await api.call(`consents/${requested.id}`, { body: grantBody });
    assert.equal(granted.status, 200);
    const state = (await api.call('state', { method: 'GET' })).body;
    assert.equal(state.active, true);
    assert.equal(state.consent.level, 'control');
    assert.equal(state.consent.actionsLimit, 50);
    assert.equal('sessionId' in state.consent, false, 'the helper session id never leaves the server');
    // While the lock is on, a second card cannot be answered (423) except through the owner controls.
    const paused = await api.call('pause');
    assert.equal(paused.status, 200);
    assert.equal(paused.body.consent.paused, true);
    assert.equal((await api.call('resume')).body.consent.paused, false);
    const stopped = await api.call('stop');
    assert.equal(stopped.status, 200);
    await tick(); await fx.clock.advance(1100);
    assert.equal((await api.call('state', { method: 'GET' })).body.active, false);
    assert.equal((await api.call('stop')).status, 409, 'nothing to stop');
  } finally { await api.close(); fx.cleanup(); }
});

test('takeover answers only after the lock came off', async () => {
  const fx = setup({ ownerActive: (id) => auth.isBrowserOwnerSessionActive(id) });
  const api = await start(fx);
  try {
    const { answered: granted } = await fx.grant({ ownerSessionId: owner.split('.')[0] });
    assert.equal(granted.ok, true);
    let answered = false;
    const pending = api.call('takeover').then((r) => { answered = true; return r; });
    await tick(8);
    assert.equal(answered, false, 'still waiting for release + 1 s');
    await fx.clock.advance(1100);
    const result = await pending;
    assert.equal(result.status, 200);
    assert.equal(result.body.active, false);
    assert.equal(fx.agent.lockState(), 'inactive');
  } finally { await api.close(); fx.cleanup(); }
});

test('the consent card goes through the chat widget bridge and settles with the summary', async () => {
  const fx = setup();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-agent-widget-'));
  try {
    const store = createChatWidgetStore({ dataDir: dir });
    const bridge = createConsentWidgetBridge({ getStore: () => store, appendHistory: async () => ({ ok: true }), warn: () => {} });
    bridge.attach('desktop_agent', fx.agent);
    const requested = fx.agent.request({ chatId: 'chat-1', workspaceKey: '/w', workspaceLabel: 'My project', requestedLevel: 'view', origin: 'interactive-chat' });
    const [item] = store.list('chat-1');
    assert.equal(item.type, 'consent');
    assert.deepEqual(item.props, { kind: 'desktop_agent', consent_id: requested.id });
    assert.equal(validateChatWidget('consent', item.props).ok, true);
    const enriched = bridge.enrich(item, store);
    assert.deepEqual(enriched.consent, { requestedLevel: 'view', workspaceLabel: 'My project', levels: ['view', 'control'], minutes: [5, 15, 30], actions: [50, 200, 500], expiresAt: requested.entry.expiresAt });
    assert.equal(JSON.stringify(enriched).includes('/w"'), false, 'the workspace key stays server-side');
    assert.deepEqual([...CONSENT_WIDGET_DECISIONS.desktop_agent], ['grant', 'deny']);
    assert.equal((await fx.agent.resolve(requested.id, { decision: 'grant', level: 'view', minutes: 5, actions: 50 }, { chatId: 'chat-1', ownerSessionId: 'owner-1' })).ok, true);
    const settled = store.list('chat-1')[0];
    assert.equal(settled.state, 'done');
    assert.equal(settled.resolution.decision, 'grant');
    assert.match(settled.resolution.summary, /view · 5 min · 50/);
    assert.equal(consentWidgetPresentation('desktop_agent', null), null);
    assert.equal(consentWidgetSummary('desktop_agent', { workspaceLabel: 'P' }), 'P');
  } finally { fx.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the workspace flag allowDesktopControl defaults to false and is stored through the policy', () => {
  assert.equal(normalizePolicy({}).allowDesktopControl, false);
  assert.equal(normalizePolicy({ allowDesktopControl: 'yes' }).allowDesktopControl, false);
  assert.equal(normalizePolicy({ allowDesktopControl: true }).allowDesktopControl, true);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-flag-'));
  try {
    assert.equal(getWorkspacePolicy(dataDir, '/proj').allowDesktopControl, false);
    assert.equal(getWorkspacePolicy(dataDir, '/proj').desktopBlocked, false);
    setWorkspacePolicy(dataDir, '/proj', { allowDesktopControl: true });
    assert.equal(getWorkspacePolicy(dataDir, '/proj').allowDesktopControl, true);
    // Independent of the Chrome switches.
    assert.equal(getWorkspacePolicy(dataDir, '/proj').allowCretliChromeExtension, false);
    setWorkspacePolicy(dataDir, '/proj', { allowCretliChromeExtension: true });
    assert.equal(getWorkspacePolicy(dataDir, '/proj').allowDesktopControl, true);
    setWorkspacePolicy(dataDir, '/proj', { allowDesktopControl: false });
    assert.equal(getWorkspacePolicy(dataDir, '/proj').allowDesktopControl, false);
    assert.equal(getWorkspacePolicy(dataDir, '/proj').allowCretliChromeExtension, true);
    assert.equal(getWorkspacePolicy(dataDir, '/proj').desktopBlocked, true);
    setWorkspacePolicy(dataDir, '/proj', { allowDesktopControl: false, desktopBlocked: false });
    assert.equal(getWorkspacePolicy(dataDir, '/proj').desktopBlocked, false);
    assert.equal(getWorkspacePolicy(dataDir, '/proj').allowDesktopControl, false);
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('login ends and chat deletion signals reach subscribers', async () => {
  const seen = [];
  const off = auth.onSessionRevoked((id) => seen.push(id));
  const doomed = auth.createSession();
  const [id] = doomed.split('.');
  auth.clearSession({ headers: { cookie: `cr_session=${doomed}` } });
  off();
  assert.deepEqual(seen, [id]);
  const deleted = [];
  const offDelete = onChatDeleted((chatId) => deleted.push(chatId));
  const chat = await addChatAsync('desktop-agent-delete-test', 'Delete me', '', process.cwd(), 'auto');
  await deleteChatAsync(chat.id);
  offDelete();
  assert.deepEqual(deleted, [chat.id]);
});

test('UI models: answer request carries level, minutes and actions; banner view follows the state', () => {
  const request = consentAnswerRequest('desktop_agent', 'dag-1', 'chat-1', 'grant', { level: 'control', minutes: 15, actions: 200 });
  assert.deepEqual(request, { url: '/api/desktop/agent/consents/dag-1', body: { level: 'control', minutes: 15, actions: 200, chatId: 'chat-1', decision: 'grant' } });
  assert.equal(consentAnswerRequest('desktop_agent', 'dag-1', 'chat-1', 'once'), null);
  assert.deepEqual(consentWidgetView({ props: { kind: 'desktop_agent', consent_id: 'x' }, consent: {} }).decisions, ['grant', 'deny']);
  assert.equal(desktopAgentBannerView(null).visible, false);
  const active = { active: true, lock: 'active', consent: { level: 'control', paused: false, ending: false, remainingMs: 61000 } };
  assert.deepEqual(desktopAgentBannerView(active), { visible: true, mode: 'control', paused: false, suspended: false, releasing: false, other: false, canPause: true, canResume: false, canStop: true, canObserve: true, canTakeover: true, lockNote: true });
  const paused = { active: true, lock: 'inactive', consent: { level: 'control', paused: true, ending: false } };
  const view = desktopAgentBannerView(paused);
  assert.equal(view.canResume, true); assert.equal(view.canPause, false); assert.equal(view.lockNote, false);
  assert.equal(desktopAgentBannerView({ active: true, lock: 'inactive', consent: { level: 'view' } }).lockNote, false);
  assert.equal(formatRemaining(61000), '1:01');
  assert.equal(formatRemaining(-5), '0:00');
});
