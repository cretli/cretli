import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createChromeExtToolExecutor, CHROME_EXT_MCP_TOOLS } from '../lib/mcp/builtin/chrome-ext-tools.js';
import { CRETILI_MCP_TOOL_DEFS, createCretliMcpToolHandlers } from '../lib/mcp/mcp-builtin-tools.js';
import { createFixture, openShopTab, OWNER } from './helpers/chrome-ext-fixture.js';

const folder = '/work/acme';
const session = { chatId: 'chat-1', sessionId: 'run-1', harness: 'codex', workspaceFolder: folder, mode: 'agent' };
const NAMES = [
  'chrome_ext_emulate', 'chrome_ext_profile',
  'chrome_ext_record',
  'chrome_ext_diag',
  'chrome_ext_console',
  'chrome_ext_network',
  'chrome_ext_perf',
  'chrome_ext_status',
  'chrome_ext_open',
  'chrome_ext_tabs',
  'chrome_ext_focus',
  'chrome_ext_close',
  'chrome_ext_docs',
  'chrome_ext_fetch',
  'chrome_ext_state',
  'chrome_ext_read',
  'chrome_ext_shot',
  'chrome_ext_elems',
  'chrome_ext_fill',
  'chrome_ext_click',
  'chrome_ext_upload',
  'chrome_ext_type',
  'chrome_ext_scroll',
  'chrome_ext_wait',
];

function fixture(overrides = {}) {
  const calls = [];
  const execute = createChromeExtToolExecutor({
    loadChat: async () => ({ id: session.chatId, workspaceFolder: folder }),
    resolveOwner: () => 'user-1', ownerActive: () => true, allowsExtension: () => true, policyConsent: () => null, anyOwner: () => '',
    bridge: {
      status: (owner) => { calls.push({ status: owner }); return { paired: true, connected: true, killed: false, allowedDomains: [], pendingDomains: [] }; },
      async execute(context, name, args) {
        await context.authorize();
        calls.push({ context, name, args });
        return { ok: true, data: { echoed: name } };
      },
    },
    ...overrides,
  });
  return { execute, calls };
}

test('all extension tools are in the shared catalog and blocked in Plan/Ask', async () => {
  assert.deepEqual(CHROME_EXT_MCP_TOOLS.map((t) => t.name), NAMES);
  for (const tool of CHROME_EXT_MCP_TOOLS) {
    assert.ok(CRETILI_MCP_TOOL_DEFS.some((row) => row.name === tool.name));
    assert.equal(tool.inputSchema.type, 'object');
    for (const mode of ['plan', 'ask', '']) {
      const result = await createCretliMcpToolHandlers({}, { ...session, mode })[tool.name]({});
      assert.equal(result.structuredContent.code, 'PLAN_MODE_DENIED', `${tool.name}/${mode}`);
    }
  }
});

test('every gate applies to every tool, including status', async () => {
  for (const name of NAMES) {
    for (const overrides of [
      { allowsExtension: () => false }, { resolveOwner: () => '' }, { ownerActive: () => false },
      { loadChat: async () => null }, { loadChat: async () => ({ workspaceFolder: '/another' }) },
    ]) {
      const { execute, calls } = fixture(overrides);
      await assert.rejects(execute(name, { confirm: true, url: 'https://a.example.com', tabId: 1, items: [] }, session), { code: 'OUT_OF_SCOPE' }, name);
      assert.equal(calls.length, 0);
    }
    await assert.rejects(fixture().execute(name, {}, { ...session, getMode: () => 'plan' }), { code: 'PLAN_MODE_DENIED' });
    for (const fields of [{ delegationId: 'd' }, { delegationAssignment: 'review' }, { pickPurpose: 'scout' }, { pickPurpose: 'watcher-orchestrator' }]) {
      const { execute, calls } = fixture({ loadChat: async () => ({ workspaceFolder: folder, ...fields }) });
      await assert.rejects(execute(name, {}, session), { code: 'OUT_OF_SCOPE' });
      assert.equal(calls.length, 0);
    }
    await assert.rejects(fixture().execute(name, {}, { ...session, delegationId: 'd' }), { code: 'OUT_OF_SCOPE' });
  }
});

test('the policy key is checked for the workspace scope', async () => {
  let key;
  const { execute } = fixture({ allowsExtension: (value) => { key = value; return true; } });
  await execute('chrome_ext_status', {}, { ...session, workspaceFile: 'cretli:ws:example' });
  assert.equal(key, 'cretli:ws:example');
});

test('delegation-parent-only chats are denied and both status and dispatch use INSTANCE_OWNER_ID', async () => {
  const { execute, calls } = fixture({
    resolveOwner: () => 'active-login-session',
    ownerActive: (owner) => owner === 'active-login-session',
  });
  for (const name of NAMES) {
    const denied = fixture({ loadChat: async () => ({ workspaceFolder: folder, delegationParentChatId: 'parent-chat' }) });
    await assert.rejects(denied.execute(name, { confirm: true }, session), { code: 'OUT_OF_SCOPE' }, name);
    assert.equal(denied.calls.length, 0);
  }
  const status = await execute('chrome_ext_status', {}, session);
  assert.equal(status.isError, false);
  assert.equal(calls[0].status, OWNER);
  const dispatched = await execute('chrome_ext_docs', { tabId: 1 }, session);
  assert.equal(dispatched.isError, false);
  assert.equal(calls[1].context.ownerSessionId, OWNER);
  assert.equal(calls[1].context.authorize instanceof Function, true);
});

test('consent, mode and owner are rechecked right before dispatch', async () => {
  for (const invalidate of ['mode', 'consent', 'owner']) {
    let started = false;
    const { execute } = fixture({
      allowsExtension: () => !(started && invalidate === 'consent'),
      resolveOwner: () => (started && invalidate === 'owner' ? 'user-2' : 'user-1'),
      bridge: { async execute(context) { started = true; await context.authorize(); assert.fail('must stay blocked'); } },
    });
    const current = { ...session, getMode: () => (started && invalidate === 'mode' ? 'plan' : 'agent') };
    await assert.rejects(execute('chrome_ext_docs', { tabId: 1 }, current), { code: invalidate === 'mode' ? 'PLAN_MODE_DENIED' : 'OUT_OF_SCOPE' });
  }
});

test('confirm:true is required for mutating tools including chrome_ext_close, not for tabs/focus/read/docs/status', async () => {
  for (const [name, args] of [
    ['chrome_ext_open', { url: 'https://a.example.com' }],
    ['chrome_ext_close', { tabId: 1 }],
    ['chrome_ext_fetch', { tabId: 1, items: [{ href: 'https://a.example.com/x.pdf' }] }],
  ]) {
    for (const confirm of [undefined, false, 'true']) {
      const { execute, calls } = fixture();
      await assert.rejects(execute(name, { ...args, confirm }, session), { code: 'VALIDATION_ERROR' });
      assert.equal(calls.length, 0);
    }
    const { execute, calls } = fixture();
    await execute(name, { ...args, confirm: true }, session);
    assert.equal(calls[0].args.confirm, undefined, 'confirm is not forwarded to the bridge');
  }
  const { execute, calls } = fixture();
  assert.equal((await execute('chrome_ext_docs', { tabId: 1 }, session)).isError, false);
  assert.equal((await execute('chrome_ext_status', {}, session)).structuredContent.paired, true);
  // AC5: chrome_ext_tabs and chrome_ext_focus map to list_tabs / focus_tab without confirm:true;
  // chrome_ext_close maps to close_tab and requires confirm:true (schema + runtime).
  assert.equal((await execute('chrome_ext_tabs', {}, session)).isError, false);
  assert.equal((await execute('chrome_ext_focus', { tabId: 42 }, session)).isError, false);
  assert.equal((await execute('chrome_ext_close', { tabId: 42, confirm: true }, session)).isError, false);
  assert.deepEqual(
    calls.filter((c) => ['list_tabs', 'focus_tab', 'close_tab'].includes(c.name)).map((c) => [c.name, c.args]),
    [
      ['list_tabs', {}],
      ['focus_tab', { tabId: 42 }],
      ['close_tab', { tabId: 42 }],
    ],
  );
  const closeDef = CHROME_EXT_MCP_TOOLS.find((t) => t.name === 'chrome_ext_close');
  assert.deepEqual(closeDef.inputSchema.required, ['tabId', 'confirm']);
  const focusDef = CHROME_EXT_MCP_TOOLS.find((t) => t.name === 'chrome_ext_focus');
  assert.deepEqual(focusDef.inputSchema.required, ['tabId']);
  const tabsDef = CHROME_EXT_MCP_TOOLS.find((t) => t.name === 'chrome_ext_tabs');
  assert.deepEqual(tabsDef.inputSchema.properties, {});
  // AC5: chrome_ext_read maps to page_read and does not require confirm:true.
  const readOut = await execute('chrome_ext_read', { tabId: 1, mode: 'wireframe', viewport_only: true }, session);
  assert.equal(readOut.isError, false);
  const readCall = calls.find((c) => c.name === 'page_read');
  assert.ok(readCall, 'chrome_ext_read must map to page_read');
  assert.deepEqual(readCall.args, { tabId: 1, mode: 'wireframe', viewport_only: true });
  const shot = CHROME_EXT_MCP_TOOLS.find((item) => item.name === 'chrome_ext_shot');
  assert.match(shot.description, /chrome_ext_read.*explicitly asked/i);
  assert.ok(!shot.inputSchema.properties.confirm);
  assert.equal((await execute('chrome_ext_shot', { tabId: 1 }, session)).isError, false);
  assert.deepEqual(calls.find((c) => c.name === 'capture_tab').args, { tabId: 1 });
});

test('chrome_ext_fill, chrome_ext_click, chrome_ext_elems, and chrome_ext_read validate ref/selector and mode', async () => {
  for (const [name, args] of [
    ['chrome_ext_fill', { tabId: 1, selector: '#a', ref: 'e12345678-1', value: 'x', confirm: true }],
    ['chrome_ext_fill', { tabId: 1, value: 'x', confirm: true }],
    ['chrome_ext_click', { tabId: 1, selector: '#a', ref: 'e12345678-1', confirm: true }],
    ['chrome_ext_click', { tabId: 1, confirm: true }],
    ['chrome_ext_elems', { tabId: 1, selector: '#a', ref: 'e12345678-1' }],
    ['chrome_ext_read', { tabId: 1, mode: 'html' }],
  ]) {
    const { execute, calls } = fixture();
    await assert.rejects(execute(name, args, session), { code: 'VALIDATION_ERROR' }, name);
    assert.equal(calls.length, 0);
  }

  const { execute, calls } = fixture();
  assert.equal((await execute('chrome_ext_fill', { tabId: 1, ref: 'e12345678-2', value: 'hello', confirm: true }, session)).isError, false);
  assert.equal((await execute('chrome_ext_click', { tabId: 1, ref: 'e12345678-3', confirm: true }, session)).isError, false);
  assert.equal((await execute('chrome_ext_elems', { tabId: 1, ref: 'e12345678-4' }, session)).isError, false);
  assert.deepEqual(calls.map((c) => [c.name, c.args]), [
    ['fill', { tabId: 1, ref: 'e12345678-2', value: 'hello' }],
    ['click', { tabId: 1, ref: 'e12345678-3' }],
    ['list_elements', { tabId: 1, ref: 'e12345678-4' }],
  ]);
});

test('no Claude subscription check exists or runs', async () => {
  const source = readFileSync(new URL('../lib/mcp/builtin/chrome-ext-tools.js', import.meta.url), 'utf8');
  assert.ok(!/subscription/i.test(source.replace(/no Claude subscription[^\n]*/i, '')));
  const prev = process.env.CRETLI_CLAUDE_CONFIG_DIR;
  process.env.CRETLI_CLAUDE_CONFIG_DIR = '/nonexistent-claude-config';
  try {
    assert.equal((await fixture().execute('chrome_ext_status', {}, session)).isError, false);
  } finally {
    if (prev === undefined) delete process.env.CRETLI_CLAUDE_CONFIG_DIR; else process.env.CRETLI_CLAUDE_CONFIG_DIR = prev;
  }
});

test('bridge failures become structured tool errors; domain gating end to end', async () => {
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient();
    const execute = createChromeExtToolExecutor({
      bridge: fx.bridge, loadChat: async () => ({ workspaceFolder: folder }),
      resolveOwner: () => OWNER, ownerActive: () => true, allowsExtension: () => true,
    });
    const denied = await execute('chrome_ext_open', { url: 'https://billing.acme.test/', confirm: true }, session);
    assert.equal(denied.isError, true);
    assert.equal(denied.structuredContent.code, 'E_DOMAIN_NOT_ALLOWED');
    const status = await execute('chrome_ext_status', {}, session);
    assert.deepEqual(status.structuredContent.pendingDomains, ['billing.acme.test']);
    assert.ok(!JSON.stringify(status).match(/token/i));
    await openShopTab(fx, client);
    client.respondWith(() => ({ ok: true, data: { items: [{ selector: 'a', href: 'https://shop.example.com/1.pdf', text: 'Invoice', mimeHint: 'application/pdf' }] } }));
    const listed = await execute('chrome_ext_docs', { tabId: 7 }, session);
    assert.equal(listed.structuredContent.items[0].href, 'https://shop.example.com/1.pdf');
    fx.bridge.setKilled(OWNER, true);
    assert.equal((await execute('chrome_ext_docs', { tabId: 7 }, session)).structuredContent.code, 'E_KILLED');
  } finally { await fx.close(); }
});

test('without a live chat viewer any signed-in human login vouches for the interactive chat', async () => {
  const { execute, calls } = fixture({ resolveOwner: () => '', anyOwner: () => 'user-9' });
  await execute('chrome_ext_docs', { tabId: 1 }, session);
  assert.equal(calls.length, 1);
  const inactive = fixture({ resolveOwner: () => '', anyOwner: () => 'user-9', ownerActive: () => false });
  await assert.rejects(inactive.execute('chrome_ext_docs', { tabId: 1 }, session), { code: 'OUT_OF_SCOPE' });
  const delegated = fixture({ resolveOwner: () => '', anyOwner: () => 'user-9' });
  await assert.rejects(delegated.execute('chrome_ext_docs', { tabId: 1 }, { ...session, delegationId: 'd' }), { code: 'OUT_OF_SCOPE' });
});

test('chrome_ext_click expect_download: schema, validation and forwarded arguments', async () => {
  const tool = CHROME_EXT_MCP_TOOLS.find((item) => item.name === 'chrome_ext_click');
  assert.equal(tool.inputSchema.properties.expect_download.type, 'boolean');
  assert.deepEqual([tool.inputSchema.properties.download_timeout_ms.minimum, tool.inputSchema.properties.download_timeout_ms.maximum], [1000, 60000]);
  assert.match(tool.description, /expect_download/);
  assert.match(tool.description, /E_DOWNLOAD_AMBIGUOUS/);
  for (const args of [
    { tabId: 1, selector: '#a', confirm: true, expect_download: 'true' },
    { tabId: 1, selector: '#a', confirm: true, download_timeout_ms: 5000 },
    { tabId: 1, selector: '#a', confirm: true, expect_download: true, download_timeout_ms: 999 },
    { tabId: 1, selector: '#a', confirm: true, expect_download: true, download_timeout_ms: 60001 },
    { tabId: 1, selector: '#a', expect_download: true },
  ]) {
    const { execute, calls } = fixture();
    await assert.rejects(execute('chrome_ext_click', args, session), { code: 'VALIDATION_ERROR' }, JSON.stringify(args));
    assert.equal(calls.length, 0);
  }
  const { execute, calls } = fixture();
  assert.equal((await execute('chrome_ext_click', { tabId: 1, selector: '#inv', confirm: true, expect_download: true, download_timeout_ms: 5000 }, session)).isError, false);
  assert.deepEqual(calls.at(-1).args, { tabId: 1, selector: '#inv', expect_download: true, download_timeout_ms: 5000 });
  assert.equal(calls.at(-1).name, 'click');
});

test('chrome_ext_click expect_download end to end: file path returned, E_DOWNLOAD_AMBIGUOUS surfaced', async () => {
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient();
    const tabId = await openShopTab(fx, client);
    fx.store.approveDomain(OWNER, 'shop.example.com', { interact: true });
    const bytes = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(100, 0x61)]);
    let mode = 'ok';
    client.respondWith((cmd) => {
      if (cmd.name !== 'click') return null;
      if (mode === 'ambiguous') return { ok: false, error: { code: 'E_DOWNLOAD_AMBIGUOUS', clicked: true } };
      client.sendFile(cmd.id, { name: 'Invoice.pdf', mime: 'application/pdf', bytes });
      return { ok: true, data: { clicked: true, selector: '#inv' } };
    });
    const { execute } = fixture({ bridge: fx.bridge });
    const ok = await execute('chrome_ext_click', { tabId, selector: '#inv', confirm: true, expect_download: true }, session);
    assert.equal(ok.isError, false);
    assert.equal(ok.structuredContent.clicked, true);
    assert.equal(ok.structuredContent.files[0].name, 'Invoice.pdf');
    mode = 'ambiguous';
    const ambiguous = await execute('chrome_ext_click', { tabId, selector: '#inv', confirm: true, expect_download: true }, session);
    assert.equal(ambiguous.isError, true);
    assert.equal(ambiguous.structuredContent.code, 'E_DOWNLOAD_AMBIGUOUS');
  } finally { await fx.close(); }
});

test('E_STOPPED_BY_USER: safe message, user stop reported by the extension, MCP tool returns the code', async () => {
  const { ERROR_CODES, SAFE_MESSAGES, sanitizeError } = await import('../lib/browser/cretli-extension-bridge.js');
  assert.ok(ERROR_CODES.includes('E_STOPPED_BY_USER'));
  assert.match(SAFE_MESSAGES.E_STOPPED_BY_USER, /user stopped the agent/i);
  assert.match(SAFE_MESSAGES.E_STOPPED_BY_USER, /Do not retry without the user's consent/);
  // The extension's own message never reaches the agent, only the static text.
  assert.deepEqual(sanitizeError({ code: 'E_STOPPED_BY_USER', message: 'cookie=secret' }),
    { code: 'E_STOPPED_BY_USER', message: SAFE_MESSAGES.E_STOPPED_BY_USER });
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient();
    const tabId = await openShopTab(fx, client);
    const { execute } = fixture({ bridge: fx.bridge });
    // In-flight command stopped in Chrome: the extension's result carries the code.
    client.respondWith((cmd) => (cmd.name === 'page_state' ? { ok: false, error: { code: 'E_STOPPED_BY_USER', message: 'x' } } : null));
    const inFlight = await execute('chrome_ext_state', { tabId }, session);
    assert.equal(inFlight.isError, true);
    assert.equal(inFlight.structuredContent.code, 'E_STOPPED_BY_USER');
    assert.equal(inFlight.structuredContent.error, SAFE_MESSAGES.E_STOPPED_BY_USER);
    // Reported stop state: status shows it and commands are refused before they are sent.
    let dispatched = 0;
    client.respondWith(() => { dispatched += 1; return { ok: true, data: {} }; });
    client.json({ type: 'agent.state', stopped: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const status = await execute('chrome_ext_status', {}, session);
    assert.equal(status.structuredContent.stopped, true);
    assert.equal(status.structuredContent.killed, false);
    assert.equal(status.structuredContent.connected, true);
    const refused = await execute('chrome_ext_state', { tabId }, session);
    assert.equal(refused.structuredContent.code, 'E_STOPPED_BY_USER');
    assert.equal(dispatched, 0);
    // A plain `stopped: false` (for example after an extension restart that lost the stop) never clears it.
    client.json({ type: 'agent.state', stopped: false });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await execute('chrome_ext_status', {}, session)).structuredContent.stopped, true);
    assert.equal((await execute('chrome_ext_state', { tabId }, session)).structuredContent.code, 'E_STOPPED_BY_USER');
    // Only the extension's popup resume (`agent.resumed`) unblocks commands.
    client.json({ type: 'agent.resumed' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await execute('chrome_ext_status', {}, session)).structuredContent.stopped, false);
    assert.equal((await execute('chrome_ext_state', { tabId }, session)).isError, false);
    assert.equal(dispatched, 1);
    // There is no agent tool to resume a stopped agent.
    assert.ok(!CHROME_EXT_MCP_TOOLS.some((tool) => /resume/i.test(tool.name)));
    assert.match(CHROME_EXT_MCP_TOOLS[0].description, /E_STOPPED_BY_USER/);
  } finally { await fx.close(); }
});

test('sticky user stop survives an extension reconnect, is handed back in authed, and is cleared by agent.resumed, kill or unpair', async () => {
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient();
    const tabId = await openShopTab(fx, client);
    const { execute } = fixture({ bridge: fx.bridge });
    client.json({ type: 'agent.state', stopped: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The extension worker restarts and lost the unsaved stop: it reconnects with the same installation.
    await client.close();
    const again = fx.client();
    await again.open();
    again.json({ type: 'auth', installId: client.paired.installId, token: client.paired.token });
    const authed = await again.next('authed');
    assert.equal(authed.stopped, true, 'authed hands the remembered stop back to the extension');
    const status = await execute('chrome_ext_status', {}, session);
    assert.equal(status.structuredContent.stopped, true);
    assert.equal((await execute('chrome_ext_state', { tabId }, session)).structuredContent.code, 'E_STOPPED_BY_USER');
    again.json({ type: 'agent.state', stopped: false });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await execute('chrome_ext_status', {}, session)).structuredContent.stopped, true);
    again.json({ type: 'agent.resumed' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await execute('chrome_ext_status', {}, session)).structuredContent.stopped, false);
    // The kill switch drops a remembered stop together with the installation.
    again.json({ type: 'agent.state', stopped: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    fx.bridge.setKilled(OWNER, true);
    assert.equal(fx.bridge.status(OWNER).stopped, false);
  } finally { await fx.close(); }
});


test('O-F1: console description warns that MAIN-world output is untrusted and unauthenticated', () => {
  const description = CHROME_EXT_MCP_TOOLS.find((tool) => tool.name === 'chrome_ext_console').description;
  assert.match(description, /page-controlled, untrusted/);
  assert.match(description, /tampered with/);
  assert.match(description, /not authenticated/);
});

test('chrome_ext_upload: schema, validation, forwarded dropSelector/verify options, and E_UPLOAD_NOT_OBSERVED', async () => {
  const tool = CHROME_EXT_MCP_TOOLS.find((item) => item.name === 'chrome_ext_upload');
  assert.equal(tool.inputSchema.properties.dropSelector.type, 'string');
  assert.equal(tool.inputSchema.properties.verify.type, 'boolean');
  assert.deepEqual(
    [tool.inputSchema.properties.verify_timeout_ms.minimum, tool.inputSchema.properties.verify_timeout_ms.maximum],
    [200, 15000],
  );
  assert.match(tool.description, /E_UPLOAD_NOT_OBSERVED/);

  for (const args of [
    { tabId: 1, selector: 'input[type=file]', files: [{ path: '/tmp/a.aab' }], confirm: true, dropSelector: '   ' },
    { tabId: 1, selector: 'input[type=file]', files: [{ path: '/tmp/a.aab' }], confirm: true, dropSelector: 123 },
    { tabId: 1, selector: 'input[type=file]', files: [{ path: '/tmp/a.aab' }], confirm: true, verify: 'yes' },
    { tabId: 1, selector: 'input[type=file]', files: [{ path: '/tmp/a.aab' }], confirm: true, verify_timeout_ms: 199 },
    { tabId: 1, selector: 'input[type=file]', files: [{ path: '/tmp/a.aab' }], confirm: true, verify_timeout_ms: 15001 },
    { tabId: 1, selector: 'input[type=file]', files: [{ path: '/tmp/a.aab' }], confirm: false },
  ]) {
    const { execute, calls } = fixture();
    await assert.rejects(execute('chrome_ext_upload', args, session), { code: 'VALIDATION_ERROR' }, JSON.stringify(args));
    assert.equal(calls.length, 0);
  }

  const { execute, calls } = fixture();
  const ok = await execute('chrome_ext_upload', {
    tabId: 1,
    selector: 'input[type=file]',
    dropSelector: '.play-dropzone',
    files: [{ path: '/tmp/app.aab' }],
    verify: true,
    verify_timeout_ms: 2500,
    confirm: true,
  }, session);
  assert.equal(ok.isError, false);
  assert.equal(calls.at(-1).name, 'upload_files');
  assert.deepEqual(calls.at(-1).args, {
    tabId: 1,
    selector: 'input[type=file]',
    dropSelector: '.play-dropzone',
    files: [{ path: '/tmp/app.aab' }],
    verify: true,
    verify_timeout_ms: 2500,
  });

  const { ERROR_CODES, SAFE_MESSAGES, sanitizeError } = await import('../lib/browser/cretli-extension-bridge.js');
  assert.ok(ERROR_CODES.includes('E_UPLOAD_NOT_OBSERVED'));
  assert.deepEqual(
    sanitizeError({ code: 'E_UPLOAD_NOT_OBSERVED', message: 'secret detail' }),
    { code: 'E_UPLOAD_NOT_OBSERVED', message: SAFE_MESSAGES.E_UPLOAD_NOT_OBSERVED },
  );
});
