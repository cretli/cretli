import './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { createChromeAccessRegistry } from '../lib/browser/chrome-access.js';
import { createNavigationConsentRegistry } from '../lib/browser/navigation-consent.js';
import { registerBrowserRoutes } from '../lib/browser/routes.js';
import { addChatAsync } from '../lib/persist/chats-persist.js';
import { createSession, getSessionIdFromRequest, requireAuth, setPassword, getCsrfTokenForSessionToken, getHumanIdentity } from '../lib/auth.js';

setPassword('browser-access-test');
const human = createSession();
const preview = createSession({ browserPreview: true });
const agent = createSession({ agentSession: true });
const chat = await addChatAsync('browser-run', 'Preview checkout', null, dataDir, 'test');
const access = createChromeAccessRegistry({ onChange: () => {} });
const navigation = createNavigationConsentRegistry();
const app = express();
app.use(express.json());
app.use(requireAuth);
registerBrowserRoutes(app, { browserManager: {}, dataDir, chromeAccess: access,
  navigationConsent: navigation, getOwnerSessionId: getSessionIdFromRequest });
const server = await new Promise((resolve) => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
const base = `http://127.0.0.1:${server.address().port}`;
after(() => new Promise((resolve) => server.close(resolve)));

async function request(route, token = human, body) {
  const response = await fetch(base + route, {
    method: body ? 'POST' : 'GET',
    headers: { cookie: `cr_session=${encodeURIComponent(token)}`, 'content-type': 'application/json',
      'x-cretli-csrf': getCsrfTokenForSessionToken(token) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
}

test('global queue includes the chat name and both request kinds; only a human session can answer', async () => {
  const chromeWaiting = access.request('run-1', chat.id);
  const navWaiting = navigation.request({ chatId: chat.id, workspaceKey: dataDir, origin: 'https://example.com' });
  const listing = await request('/api/browser/requests');
  assert.equal(listing.status, 200);
  assert.deepEqual(listing.body.prompts.map((prompt) => prompt.kind).sort(), ['chrome', 'navigation']);
  assert.ok(listing.body.prompts.every((prompt) => prompt.chatTitle === chat.title));
  assert.ok(listing.body.prompts.every((prompt) => !('ownerSessionId' in prompt)));
  const prompt = listing.body.prompts.find((row) => row.kind === 'chrome');
  for (const token of [preview, agent]) {
    assert.equal((await request('/api/browser/requests', token)).status, 403);
    assert.equal((await request(`/api/browser/access/${prompt.id}`, token, { chatId: chat.id, decision: 'allow' })).status, 403);
  }
  assert.equal((await request(`/api/browser/access/${prompt.id}`, human, { chatId: 'other', decision: 'allow' })).status, 404);
  assert.equal((await request(`/api/browser/access/${prompt.id}`, human, { chatId: chat.id, decision: 'always' })).status, 400);
  assert.equal((await request(`/api/browser/access/${prompt.id}`, human, { chatId: chat.id, decision: 'allow' })).status, 200);
  assert.deepEqual(await chromeWaiting, { decision: 'allow', ownerSessionId: human.split('.')[0] });
  assert.equal((await request(`/api/browser/access/${prompt.id}`, human, { chatId: chat.id, decision: 'deny' })).status, 404);
  navigation.resolve(listing.body.prompts.find((row) => row.kind === 'navigation').id, 'deny', { chatId: chat.id });
  assert.equal(await navWaiting, 'deny');
  assert.deepEqual((await request('/api/browser/requests')).body.prompts, []);
});

test('duplicate requests share one card, and silence or a changed run never grants access', async () => {
  let now = 1000;
  let current = true;
  const registry = createChromeAccessRegistry({ now: () => now, timeoutMs: 100, onChange: () => {} });
  const first = registry.request('key', 'chat', () => current);
  const second = registry.request('key', 'chat', () => current);
  assert.equal(registry.list().length, 1);
  const [prompt] = registry.list();
  now = 1101;
  assert.deepEqual(registry.list(), []);
  assert.equal((await first).decision, 'timeout');
  assert.equal((await second).decision, 'timeout');
  assert.equal(registry.resolve(prompt.id, 'allow', 'chat', 'human').code, 'not-found');
  const third = registry.request('next', 'chat', () => current);
  current = false;
  assert.deepEqual(registry.list(), []);
  assert.equal((await third).decision, 'timeout');
});

test('human can approve a chat session through REST; the grant stays scoped and is revoked explicitly', async () => {
  const waiting = access.request('session-run', chat.id, () => true, 'chat-workspace-scope');
  const prompt = access.list().find((row) => row.chatId === chat.id);
  for (const token of [preview, agent]) {
    assert.equal((await request(`/api/browser/access/${prompt.id}`, token, { chatId: chat.id, decision: 'session' })).status, 403);
  }
  assert.equal((await request(`/api/browser/access/${prompt.id}`, human, { chatId: chat.id, decision: 'session' })).status, 200);
  assert.equal((await waiting).decision, 'allow');
  assert.equal(access.get('another-run', 'chat-workspace-scope').ownerSessionId, human.split('.')[0]);
  assert.equal(access.get('another-run', 'other-chat-workspace'), null);
  access.revoke('another-run', 'chat-workspace-scope');
  assert.equal(access.get('another-run', 'chat-workspace-scope'), null);
});

test('grant management REST is human-only, scope/duration are validated, persistence fails closed', async () => {
  const waiting = access.request('rest-scope', chat.id, () => true, { chat: 'rc', workspace: 'rw' }, { actor: 'chat', actorId: chat.id });
  const prompt = (await request('/api/browser/requests')).body.prompts.find((row) => row.id && row.scopes?.includes('workspace'));
  assert.deepEqual(prompt.scopes, ['run', 'chat', 'workspace']);
  assert.equal(prompt.persistentAvailable, false);
  const answer = (token, body) => request(`/api/browser/access/${prompt.id}`, token, { chatId: chat.id, ...body });
  assert.equal((await answer(human, { decision: 'grant', scope: 'tree', duration: 'h1' })).status, 400);
  assert.equal((await answer(human, { decision: 'grant', scope: 'workspace', duration: 'until-revoked' })).body.code, 'persistent-identity-unavailable');
  assert.equal((await answer(agent, { decision: 'grant', scope: 'workspace', duration: 'h1' })).status, 403);
  assert.equal((await answer(human, { decision: 'grant', scope: 'workspace', duration: 'h1' })).status, 200);
  assert.equal((await waiting).decision, 'allow');
  for (const token of [preview, agent]) {
    assert.equal((await request('/api/browser/access/grants', token)).status, 403);
    assert.equal((await request('/api/browser/access/revoke-all', token, { x: 1 })).status, 403);
    assert.equal((await request('/api/browser/access/kill', token, { killed: true })).status, 403);
  }
  const listing = (await request('/api/browser/access/grants')).body;
  // Run approvals from earlier steps are listed too; the workspace grant is the one under test.
  const workspaceGrants = listing.grants.filter((grant) => grant.scope === 'workspace');
  assert.equal(workspaceGrants.length, 1);
  assert.ok(!JSON.stringify(listing).includes('ownerSessionId'));
  const revoke = await fetch(`${base}/api/browser/access/grants/${workspaceGrants[0].id}`, { method: 'DELETE',
    headers: { cookie: `cr_session=${encodeURIComponent(human)}`, 'x-cretli-csrf': getCsrfTokenForSessionToken(human) } });
  assert.equal(revoke.status, 200);
  assert.equal((await request('/api/browser/access/grants')).body.grants.filter((grant) => grant.scope === 'workspace').length, 0);
  // The kill switch is checked on its own and wipes whatever grants exist.
  assert.equal((await request('/api/browser/access/kill', human, { killed: 'yes' })).status, 400);
  assert.equal((await request('/api/browser/access/kill', human, { killed: true })).body.killed, true);
  assert.equal((await request('/api/browser/access/grants')).body.killed, true);
  await request('/api/browser/access/kill', human, { killed: false });
});

test('host auth supplies a stable human identity only for human logins, so persistent grants work through the real path', async () => {
  const id = (token) => getHumanIdentity(token.split('.')[0]);
  const other = createSession();
  assert.match(id(human), /^[0-9a-f]{32}$/);
  assert.equal(id(human), id(other), 'same owner across logins');
  for (const token of [preview, agent]) assert.equal(id(token), '');
  assert.equal(getHumanIdentity(''), '');
  assert.equal(getHumanIdentity('unknown-session'), '');
  const registry = createChromeAccessRegistry({ onChange: () => {}, humanIdentity: getHumanIdentity });
  const waiting = registry.request('persist', chat.id, () => true, { workspace: 'ws-persist' });
  const [prompt] = registry.list();
  assert.equal(prompt.persistentAvailable, true);
  assert.equal(registry.resolve(prompt.id, 'grant', chat.id, preview.split('.')[0], { scope: 'workspace', duration: 'until-revoked' }).code, 'persistent-identity-unavailable');
  assert.equal(registry.resolve(prompt.id, 'grant', chat.id, human.split('.')[0], { scope: 'workspace', duration: 'until-revoked' }).ok, true);
  await waiting;
  assert.equal(registry.get('x', { workspace: 'ws-persist' }).identity, id(human));
});

test('POST /api/browser/access/grants is human-only and creates a revocable global grant', async () => {
  for (const token of [preview, agent]) {
    assert.equal((await request('/api/browser/access/grants', token, { scope: 'global', duration: 'h1' })).status, 403);
  }
  assert.equal((await request('/api/browser/access/grants', human, { scope: 'workspace', duration: 'h1' })).status, 400);
  assert.equal((await request('/api/browser/access/grants', human, { scope: 'global', duration: 'until-revoked' })).body.code, 'persistent-identity-unavailable');
  const created = await request('/api/browser/access/grants', human, { scope: 'global', duration: 'h1' });
  assert.equal(created.status, 200);
  assert.ok(created.body.grantId);
  const listing = (await request('/api/browser/access/grants')).body;
  const globalGrants = listing.grants.filter((grant) => grant.scope === 'global');
  assert.equal(globalGrants.length, 1);
  const revoke = await fetch(`${base}/api/browser/access/grants/${globalGrants[0].id}`, { method: 'DELETE',
    headers: { cookie: `cr_session=${encodeURIComponent(human)}`, 'x-cretli-csrf': getCsrfTokenForSessionToken(human) } });
  assert.equal(revoke.status, 200);
  assert.equal((await request('/api/browser/access/grants')).body.grants.filter((grant) => grant.scope === 'global').length, 0);
});
