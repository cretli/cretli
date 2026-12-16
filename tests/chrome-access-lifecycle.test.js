import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';

const temp = mkdtempSync(path.join(os.tmpdir(), 'cretli-chrome-life-'));
process.env.CRETLI_DATA_DIR = temp;
const { createChromeAccessRegistry } = await import('../lib/browser/chrome-access.js');
const { createChromeToolExecutor } = await import('../lib/mcp/builtin/chrome-tools.js');
const { rememberMcpExecutionContext, resetMcpExecutionRegistryForTests } = await import('../lib/mcp/mcp-execution-registry.js');
after(() => rmSync(temp, { recursive: true, force: true }));

const scopes = { chat: 'c1', workspace: 'w1', tree: ['t1'] };
const make = (extra = {}) => {
  let t = Date.parse('2026-11-25T10:00:00');
  const registry = createChromeAccessRegistry({ now: () => t, onChange: () => {}, ...extra });
  return { registry, advance: (ms) => { t += ms; } };
};
const ask = (registry, key = 'run', s = scopes) => {
  const pending = registry.request(key, 'chat-1', () => true, s, { actor: 'chat', actorId: 'chat-1', workspaceLabel: 'ws' });
  return { pending, id: registry.list().at(-1)?.id };
};

test('scope matrix: run, chat, workspace and tree grants apply only to their own keys', async () => {
  for (const [scope, own, other] of [['chat', { chat: 'c1' }, { chat: 'c2' }], ['workspace', { workspace: 'w1' }, { workspace: 'w2' }],
    ['tree', { tree: ['t1'] }, { tree: ['t2'] }]]) {
    const { registry } = make();
    const { pending, id } = ask(registry);
    assert.equal(registry.resolve(id, 'grant', 'chat-1', 'owner', { scope, duration: 'login' }).ok, true);
    assert.equal((await pending).decision, 'allow');
    assert.equal(registry.get('another-run', own).decision, 'allow');
    assert.equal(registry.get('another-run', other), null, scope);
  }
  const { registry } = make();
  const { id } = ask(registry);
  assert.equal(registry.resolve(id, 'grant', 'chat-1', 'owner', { scope: 'nope', duration: 'login' }).code, 'invalid-scope');
  assert.equal(registry.resolve(id, 'grant', 'chat-1', 'owner', { scope: 'chat', duration: 'forever' }).code, 'invalid-duration');
  assert.equal(registry.resolve(id, 'grant', 'chat-1', 'owner', { scope: 'chat', duration: 'call' }).code, 'invalid-scope');
});

test('timed grants expire exactly, are audited, and cannot be revived by a later get', () => {
  const { registry, advance } = make();
  const { id } = ask(registry);
  registry.resolve(id, 'grant', 'chat-1', 'owner', { scope: 'workspace', duration: 'm15' });
  advance(14 * 60_000);
  assert.ok(registry.get('r', scopes));
  advance(2 * 60_000);
  assert.equal(registry.get('r', scopes), null);
  assert.equal(registry.listGrants().length, 0);
  assert.ok(registry.listAudit().some((row) => row.event === 'expired'));
  const second = ask(registry, 'run2');
  registry.resolve(second.id, 'grant', 'chat-1', 'owner', { scope: 'chat', duration: 'eod' });
  advance(24 * 3600_000);
  assert.equal(registry.get('r', scopes), null);
});

test('revoke one, revoke all and the kill switch stop cached approvals; kill is separate from policy', async () => {
  const { registry } = make();
  const a = ask(registry, 'a');
  registry.resolve(a.id, 'grant', 'chat-1', 'owner', { scope: 'chat', duration: 'h1' });
  const run = ask(registry, 'run-only', {});
  registry.resolve(run.id, 'allow', 'chat-1', 'owner');
  assert.equal(registry.get('run-only', '').decision, 'allow');
  const [grant] = registry.listGrants();
  assert.deepEqual(registry.revokeGrant(grant.id), { ok: true });
  assert.equal(registry.get('x', scopes), null);
  assert.equal(registry.revokeGrant(grant.id).code, 'not-found');
  assert.equal(registry.revokeAll().ok, true);
  assert.equal(registry.get('run-only', ''), null);
  const b = ask(registry, 'b');
  registry.resolve(b.id, 'grant', 'chat-1', 'owner', { scope: 'chat', duration: 'h1' });
  registry.setKilled(true);
  assert.equal(registry.get('x', scopes).decision, 'killed');
  assert.equal((await registry.request('z', 'chat-1', () => true, scopes)).decision, 'killed');
  assert.equal(registry.resolve('any', 'allow', 'chat-1', 'o').code, 'killed');
  registry.setKilled(false);
  assert.equal(registry.get('x', scopes), null);
});

test('persistent grants fail closed without a stable human identity and never persist a session id', () => {
  const file = path.join(temp, 'no-identity.json');
  const { registry } = make({ file });
  const { id } = ask(registry);
  assert.equal(registry.resolve(id, 'grant', 'chat-1', 'session-id', { scope: 'workspace', duration: 'until-revoked' }).code, 'persistent-identity-unavailable');
  assert.equal(registry.list()[0].persistentAvailable, false);
  assert.equal(registry.listGrants().length, 0);
  assert.ok(!existsSync(file) || !JSON.parse(readFileSync(file, 'utf8')).grants.length);
});

test('persistent grants with a real identity survive restart; revoked or expired ones do not; corrupt store engages the kill switch', () => {
  const file = path.join(temp, 'identity.json');
  const identityOf = (session) => (session === 'login-1' ? 'human-A' : '');
  const first = make({ file, humanIdentity: identityOf });
  const { id } = ask(first.registry);
  assert.equal(first.registry.resolve(id, 'grant', 'chat-1', 'login-1', { scope: 'workspace', duration: 'until-revoked' }).ok, true);
  const reopened = make({ file, humanIdentity: identityOf }).registry;
  const [grant] = reopened.listGrants();
  assert.equal(grant.persistent, true);
  assert.equal(reopened.get('x', scopes).identity, 'human-A');
  assert.deepEqual(reopened.revokeGrant(grant.id), { ok: true });
  assert.equal(make({ file, humanIdentity: identityOf }).registry.listGrants().length, 0);
  writeFileSync(file, '{broken');
  const corrupt = make({ file }).registry;
  assert.equal(corrupt.isKilled(), true);
  assert.equal(corrupt.killState().loadError, true);
});

test('audit is bounded, numeric and holds no arguments or secrets', () => {
  const { registry } = make({ auditMax: '12abc' });
  for (let i = 0; i < 40; i += 1) { const { id } = ask(registry, `k${i}`); registry.resolve(id, 'deny', 'chat-1', 'owner'); }
  assert.ok(registry.listAudit(1000).length <= 500);
  const small = make({ auditMax: 10 }).registry;
  for (let i = 0; i < 30; i += 1) small.request(`k${i}`, 'chat-1', () => true, scopes, { actorId: 'chat-1' });
  assert.equal(small.listAudit(1000).length, 10);
  assert.equal(make({ auditMax: 1 }).registry.listAudit(1000).length, 0);
  const text = JSON.stringify(small.listAudit(1000));
  assert.ok(!/arguments|cookie|token|password/i.test(text));
});

const session = { chatId: 'orch', sessionId: 's1', harness: 'codex', workspaceFolder: temp, mode: 'agent' };
const treeKey = (id) => JSON.stringify(['chrome-tree', id, path.resolve(temp)]);
function executor(chats, overrides = {}) {
  const calls = [];
  const execute = createChromeToolExecutor({
    loadChat: async (id) => chats[id] || null, resolveOwner: () => 'user-1', ownerActive: () => true,
    allowsChrome: () => true, subscription: () => true,
    bridge: { async execute(context, tool) { await context.authorize(); calls.push(tool); return { content: [{ type: 'text', text: 'ok' }], isError: false }; } },
    ...overrides,
  });
  return { execute, calls };
}
const args = { tool: 'read_page', arguments: { tabId: 1 }, confirm: true };

test('delegations are denied by default; only an explicit tree grant of a host-confirmed ancestor allows them', async () => {
  const chats = { orch: { id: 'orch', workspaceFolder: temp }, kid: { id: 'kid', workspaceFolder: temp, delegationParentChatId: 'orch' },
    foreign: { id: 'foreign', workspaceFolder: '/another', delegationParentChatId: 'orch' }, solo: { id: 'solo', workspaceFolder: temp, delegationId: 'd' } };
  const { registry } = make();
  const child = { ...session, chatId: 'kid', delegationId: 'd1' };
  const { execute, calls } = executor(chats, { access: registry });
  await assert.rejects(execute('chrome_call', args, child), { code: 'OUT_OF_SCOPE' });
  assert.equal(registry.list().length, 0, 'a delegation must never open a prompt');
  // A chat grant of the orchestrator does not extend to its children.
  const orchRun = registry.request('o', 'orch', () => true, { chat: JSON.stringify(['orch', path.resolve(temp)]), tree: [treeKey('orch')] });
  const pending = registry.list()[0];
  registry.resolve(pending.id, 'grant', 'orch', 'user-1', { scope: 'chat', duration: 'h1' });
  await orchRun;
  await assert.rejects(execute('chrome_call', args, child), { code: 'OUT_OF_SCOPE' });
  const treeReq = registry.request('o2', 'orch', () => true, { tree: [treeKey('orch')], workspace: 'wk' });
  registry.resolve(registry.list()[0].id, 'grant', 'orch', 'user-1', { scope: 'tree', duration: 'h1' });
  await treeReq;
  assert.equal((await execute('chrome_call', args, child)).content.at(-1).text, 'ok');
  assert.equal(calls.length, 1);
  // Lineage comes from persisted records: a child whose parent is in another workspace or has no parent is denied.
  await assert.rejects(execute('chrome_call', args, { ...child, chatId: 'foreign' }), { code: 'OUT_OF_SCOPE' });
  await assert.rejects(execute('chrome_call', args, { ...child, chatId: 'solo' }), { code: 'OUT_OF_SCOPE' });
  registry.setKilled(true);
  await assert.rejects(execute('chrome_call', args, child), /browser-access-killed/);
});

test('revoke, expiry and kill are rechecked after the bridge starts, before the page action', async () => {
  for (const cause of ['revoke', 'expiry', 'kill']) {
    const { registry, advance } = make();
    rememberMcpExecutionContext({ ...session, chatId: 'orch', runId: 'r', attemptId: '', delegationId: '' });
    try {
      const wsKey = JSON.stringify(['orch', path.resolve(temp)]);
      const req = registry.request('seed', 'orch', () => true, { chat: wsKey });
      registry.resolve(registry.list()[0].id, 'grant', 'orch', 'user-1', { scope: 'chat', duration: 'm15' });
      await req;
      let acted = false;
      const { execute } = executor({ orch: { id: 'orch', workspaceFolder: temp } }, { access: registry, allowsChrome: () => false, bridge: { async execute(context) {
        if (cause === 'revoke') registry.revokeAll();
        if (cause === 'expiry') advance(16 * 60_000);
        if (cause === 'kill') registry.setKilled(true);
        await context.authorize();
        acted = true;
      } } });
      await assert.rejects(execute('chrome_call', args, session), { code: 'OUT_OF_SCOPE' });
      assert.equal(acted, false, cause);
    } finally { resetMcpExecutionRegistryForTests(); }
  }
});

test('a one-call approval is consumed and the next call asks again', async () => {
  const { registry } = make();
  rememberMcpExecutionContext({ ...session, chatId: 'orch', runId: 'r', attemptId: '', delegationId: '' });
  try {
    const { execute, calls } = executor({ orch: { id: 'orch', workspaceFolder: temp } }, { access: registry, resolveOwner: () => '', allowsChrome: () => false,
      ownerActive: (o) => o === 'human' });
    const first = execute('chrome_call', args, session);
    await new Promise(setImmediate);
    assert.equal(registry.resolve(registry.list()[0].id, 'grant', 'orch', 'human', { scope: 'run', duration: 'call' }).ok, true);
    await first;
    const second = assert.rejects(execute('chrome_call', args, session), /browser-access-deny/);
    await new Promise(setImmediate);
    assert.equal(registry.list().length, 1, 'second call prompts again');
    registry.resolve(registry.list()[0].id, 'deny', 'orch', 'human');
    await second;
    assert.equal(calls.length, 1);
  } finally { resetMcpExecutionRegistryForTests(); }
});

test('operator requests access as itself, never as a chat, and only a host flag enables it', async () => {
  const { registry } = make();
  const operator = { chatId: '', sessionId: 'op-1', harness: 'external', workspaceFolder: temp, mode: 'agent', operatorBrowser: true };
  const { execute, calls } = executor({}, { access: registry, ownerActive: (o) => o === 'human' });
  const waiting = execute('chrome_tools', {}, operator);
  await new Promise(setImmediate);
  const [prompt] = registry.list();
  assert.equal(prompt.actor, 'operator');
  assert.equal(prompt.chatId, '');
  assert.ok(prompt.scopes.includes('operator') && !prompt.scopes.includes('chat'));
  registry.resolve(prompt.id, 'grant', '', 'human', { scope: 'operator', duration: 'h1' });
  await waiting;
  assert.equal(calls.length, 1);
  // Without the host flag a chat-less session is not an operator.
  await assert.rejects(execute('chrome_tools', {}, { ...operator, operatorBrowser: false }), { code: 'OUT_OF_SCOPE' });
});

test('a workspace or chat grant never reaches a delegated descendant; only an explicit ancestor tree grant does', async () => {
  const chats = { orch: { id: 'orch', workspaceFolder: temp }, kid: { id: 'kid', workspaceFolder: temp, delegationParentChatId: 'orch' } };
  const { registry } = make();
  const ws = path.resolve(temp);
  const child = { ...session, chatId: 'kid', delegationId: 'd1' };
  const { execute, calls } = executor(chats, { access: registry, allowsChrome: () => false });
  const seed = registry.request('s', 'kid', () => true, { chat: JSON.stringify(['kid', ws]), workspace: JSON.stringify(['chrome-workspace', ws]) });
  registry.resolve(registry.list()[0].id, 'grant', 'kid', 'human', { scope: 'workspace', duration: 'h1' });
  await seed;
  const seedChat = registry.request('s2', 'kid', () => true, { chat: JSON.stringify(['kid', ws]) });
  registry.resolve(registry.list()[0]?.id, 'grant', 'kid', 'human', { scope: 'chat', duration: 'h1' });
  await seedChat;
  await assert.rejects(execute('chrome_call', args, child), /browser-access-denied/);
  assert.equal(calls.length, 0);
});

test('one approval cannot authorize two parallel calls, and the reservation stays revocable', async () => {
  for (const revoke of [false, true]) {
    const { registry } = make();
    rememberMcpExecutionContext({ ...session, chatId: 'orch', runId: 'r', attemptId: '', delegationId: '' });
    try {
      let entered = 0;
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const { execute } = executor({ orch: { id: 'orch', workspaceFolder: temp } }, { access: registry, resolveOwner: () => '', allowsChrome: () => false,
        ownerActive: (o) => o === 'human',
        bridge: { async execute(context) {
          entered += 1;
          await gate; // both calls are past their first authorization here
          await context.authorize();
          return { content: [{ type: 'text', text: 'ok' }], isError: false };
        } } });
      const first = execute('chrome_call', args, session);
      await new Promise(setImmediate);
      assert.equal(registry.resolve(registry.list()[0].id, 'grant', 'orch', 'human', { scope: 'run', duration: 'call' }).ok, true);
      await new Promise(setImmediate);
      const second = execute('chrome_call', args, session);
      await new Promise(setImmediate);
      assert.equal(entered, 1, 'exactly one call got through the approval');
      if (revoke) registry.revokeAll();
      release();
      if (revoke) await assert.rejects(first, { code: 'OUT_OF_SCOPE' });
      else assert.equal((await first).content.at(-1).text, 'ok');
      // The second call has to ask again (it never shares the approval).
      assert.equal(registry.list().length, 1);
      registry.resolve(registry.list()[0].id, 'deny', 'orch', 'human');
      await assert.rejects(second, /browser-access-deny/);
    } finally { resetMcpExecutionRegistryForTests(); }
  }
});

test('the operator flag set by the real MCP contract reaches chrome_call as an operator, never as a chat', async () => {
  const { createCretliMcpToolHandlers } = await import('../lib/mcp/mcp-builtin-tools.js');
  const config = path.join(temp, 'no-claude');
  const previous = { a: process.env.CRETLI_CLAUDE_CONFIG_DIR, b: process.env.CLAUDE_CONFIG_DIR, c: process.env.CLAUDE_CODE_OAUTH_TOKEN };
  process.env.CRETLI_CLAUDE_CONFIG_DIR = config; process.env.CLAUDE_CONFIG_DIR = config; delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  try {
    const context = { chatId: '', workspaceFolder: temp, workspaceFile: '', harness: '', mode: 'agent', operatorBrowser: true };
    const withFlag = await createCretliMcpToolHandlers({}, context).chrome_tools({});
    const without = await createCretliMcpToolHandlers({}, { ...context, operatorBrowser: false }).chrome_tools({});
    // Operator passes the chat gate (and stops later at the missing Claude login); a plain chat-less client stops at the chat gate.
    assert.equal(withFlag.structuredContent.code, 'HARNESS_UNAVAILABLE');
    assert.equal(without.structuredContent.code, 'OUT_OF_SCOPE');
  } finally {
    for (const [k, v] of [['CRETLI_CLAUDE_CONFIG_DIR', previous.a], ['CLAUDE_CONFIG_DIR', previous.b], ['CLAUDE_CODE_OAUTH_TOKEN', previous.c]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

/** Starts a call whose bridge waits at a gate, so a test can act while the call is in flight. */
async function inFlight({ duration, mutate, signal }) {
  const { registry, advance } = make();
  rememberMcpExecutionContext({ ...session, chatId: 'orch', runId: 'r', attemptId: '', delegationId: '' });
  let acted = false;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { execute } = executor({ orch: { id: 'orch', workspaceFolder: temp } }, { access: registry, resolveOwner: () => '', allowsChrome: () => false,
    ownerActive: (o) => o === 'human',
    bridge: { async execute(context) { await gate; await context.authorize(); acted = true; return { content: [], isError: false }; } } });
  const call = execute('chrome_call', args, session, signal);
  await new Promise(setImmediate);
  registry.resolve(registry.list()[0].id, 'grant', 'orch', 'human', { scope: 'run', duration });
  await new Promise(setImmediate);
  return { registry, advance, call, release: () => { release(); }, acted: () => acted, mutate };
}

test('run and call approvals are listed with stable ids and revocable individually, also in flight', async () => {
  // Waiting run approval (no call has used it yet) is listed and revocable.
  const { registry } = make();
  const req = registry.request('k', 'orch', () => true, {}, { actor: 'chat', actorId: 'orch' });
  registry.resolve(registry.list()[0].id, 'grant', 'orch', 'human', { scope: 'run', duration: 'h1' });
  await req;
  const [row] = registry.listGrants();
  assert.equal(row.scope, 'run');
  assert.equal(row.state, 'approved');
  assert.deepEqual(registry.revokeGrant(row.id), { ok: true });
  assert.equal(registry.get('k', {}), null);
  // A reservation held by a call that is waiting on the bridge is listed and a revoke blocks the action.
  const flight = await inFlight({ duration: 'call' });
  try {
    const grants = flight.registry.listGrants();
    assert.equal(grants.length, 1);
    assert.equal(grants[0].state, 'in-flight');
    assert.deepEqual(flight.registry.revokeGrant(grants[0].id), { ok: true });
    flight.release();
    await assert.rejects(flight.call, { code: 'OUT_OF_SCOPE' });
    assert.equal(flight.acted(), false);
    assert.equal(flight.registry.listGrants().length, 0);
  } finally { resetMcpExecutionRegistryForTests(); }
});

test('a reservation expires during bridge startup and then cannot act', async () => {
  const flight = await inFlight({ duration: 'call' });
  try {
    flight.advance(11 * 60_000); // past the registry's approval lifetime
    flight.release();
    await assert.rejects(flight.call, { code: 'OUT_OF_SCOPE' });
    assert.equal(flight.acted(), false);
  } finally { resetMcpExecutionRegistryForTests(); }
});

test('an aborted call never performs the page action', async () => {
  const controller = new AbortController();
  const flight = await inFlight({ duration: 'call', signal: controller.signal });
  try {
    controller.abort();
    flight.release();
    await assert.rejects(flight.call);
    assert.equal(flight.acted(), false);
  } finally { resetMcpExecutionRegistryForTests(); }
});

test('global scope covers all workspaces, survives restart, never reaches delegations, and is not wiped by detached chat revoke', async () => {
  const file = path.join(temp, 'global-grants.json');
  const identityOf = (sessionId) => (sessionId === 'human-login-1' || sessionId === 'human-login-2' ? 'human-owner-id' : '');
  const { registry } = make({ file, humanIdentity: identityOf });
  const wsA = path.join(temp, 'ws-a');
  const wsB = path.join(temp, 'ws-b');
  const pending = registry.request('run-a', 'chat-a', () => true,
    { chat: JSON.stringify(['chat-a', wsA]), workspace: JSON.stringify(['chrome-workspace', wsA]), global: JSON.stringify(['chrome-global']) },
    { actor: 'chat', actorId: 'chat-a', workspaceLabel: 'ws-a' });
  const [prompt] = registry.list();
  assert.ok(prompt.scopes.includes('global'));
  const direct = registry.grantGlobal('human-login-1', { duration: 'until-revoked', actor: 'chat' });
  assert.equal(direct.ok, true);
  assert.equal((await pending).decision, 'allow');

  // Reopen after restart: the persistent global grant survives and has no single workspace label.
  const reopened = make({ file, humanIdentity: identityOf }).registry;
  const [stored] = reopened.listGrants();
  assert.equal(stored.scope, 'global');
  assert.equal(stored.persistent, true);
  assert.equal(stored.workspaceLabel, '');

  // Works in another workspace even when no UI socket is attached to that chat, as long as any human session is active.
  const chats = {
    chatB: { id: 'chatB', workspaceFolder: wsB },
    kidB: { id: 'kidB', workspaceFolder: wsB, delegationParentChatId: 'chatB' },
  };
  const { execute, calls } = executor(chats, {
    access: reopened,
    allowsChrome: () => false,
    resolveOwner: () => '',
    anyOwner: () => 'human-login-2',
    ownerActive: (o) => o === 'human-login-2',
    identityOf,
  });
  const sessionB = { ...session, chatId: 'chatB', workspaceFolder: wsB };
  rememberMcpExecutionContext({ ...sessionB, runId: 'rb', attemptId: '', delegationId: '' });
  try {
    assert.equal((await execute('chrome_call', args, sessionB)).content.at(-1).text, 'ok');
    assert.equal(calls.length, 1);

    // Delegated child still cannot use the global grant.
    await assert.rejects(execute('chrome_call', args, { ...sessionB, chatId: 'kidB', delegationId: 'd-kid' }), { code: 'OUT_OF_SCOPE' });

    // If no human session is active at all, the call fails closed WITHOUT deleting the persistent grant.
    const noOwnerExec = executor(chats, {
      access: reopened,
      allowsChrome: () => false,
      resolveOwner: () => '',
      anyOwner: () => '',
      ownerActive: () => false,
      identityOf,
    });
    await assert.rejects(noOwnerExec.execute('chrome_call', args, sessionB), { code: 'OUT_OF_SCOPE' });
    assert.equal(reopened.listGrants().length, 1, 'persistent grant must survive a temporary lack of active session');
  } finally { resetMcpExecutionRegistryForTests(); }
});
