/**
 * Stage 2 of the desktop agent (B1-B10): the `desktop_*` tools, screenshot files, pixel coordinates, the
 * application list, the 20 s pause wait, the 25 s call budget and cancellation on disconnect, including
 * through the real MCP bridge route. The helper is a mock; time is controlled where it matters.
 */
import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import * as auth from '../lib/auth.js';
import { createDesktopService, failure } from '../lib/desktop/service.js';
import {
  createDesktopAgent, parseAgentAction, MAX_AGENT_TEXT, DESKTOP_LIMIT_GRACE_MS, DESKTOP_PAUSE_WAIT_MS, DESKTOP_CALL_BUDGET_MS, DESKTOP_SHOT_MAX_AGE_MS, DESKTOP_SHOT_MAX_EDGE,
} from '../lib/desktop/agent-session.js';
import { createDesktopAgentAudit } from '../lib/desktop/agent-audit.js';
import { createShotStore, cleanupShotDir, instanceShotDir, jpegSize, SHOT_TTL_MS } from '../lib/desktop/agent-shots.js';
import { desktopLockMiddleware, setDesktopLockProvider } from '../lib/desktop/agent-lock.js';
import { createDesktopToolExecutor, setDesktopToolDeps, toAction, DESKTOP_MCP_TOOLS, DESKTOP_KEY_CODES } from '../lib/mcp/builtin/desktop-tools.js';
import { BUILTIN_TOOLS, createCretliMcpToolHandlers } from '../lib/mcp/builtin/catalog.js';
import { MCP_ALWAYS_LOADED_TOOLS, markDeferredMcpTools } from '../lib/mcp/mcp-deferred-tools.js';
import { registerMcpRoutes } from '../lib/routes/mcp-routes.js';
import { encodeMcpToolName } from '../lib/mcp/mcp-tool-names.js';
import { BUILTIN_CRETILI_SERVER_ID } from '../lib/mcp/mcp-config.js';
import { mintMcpIntegrationToken } from '../lib/mcp/mcp-integration-token.js';
import { buildMcpRuntimeContext } from '../lib/mcp/mcp-session.js';
import { lookupMcpExecutionContext, rememberMcpExecutionContext } from '../lib/mcp/mcp-execution-registry.js';
import { noteChatRowsForOperatorIndex } from '../lib/operator/operator-run-chat-registry.js';
import { normalizeDesktopApps, normalizePolicy } from '../lib/browser/url-policy.js';
import { fakeClock, mockHelper, tick } from './helpers/desktop-agent-fixture.js';
import { budgetMs } from './helpers/time-budget.js';

void ISOLATED_DATA_DIR;
after(() => { setDesktopLockProvider(null); setDesktopToolDeps(null); });

/** Smallest valid JPEG header with a real SOF0 size. */
function jpeg(width, height) {
  const sof = Buffer.alloc(17);
  sof.writeUInt16BE(17, 0); sof[2] = 8; sof.writeUInt16BE(height, 3); sof.writeUInt16BE(width, 5); sof[7] = 3;
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0]), sof, Buffer.from([0xff, 0xd9])]);
}
const deferred = () => { let resolve; let reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const outcome = (promise) => promise.then((value) => ({ ok: value }), (err) => ({ code: err?.code, err }));
const count = (helper, type, filter = () => true) => helper.events.filter((e) => e.type === type && filter(e)).length;
const OWNER = 'owner-1';

/**
 * A manager wired to a mock helper. `realtime` uses the real clock (for sockets); otherwise a fake clock drives
 * the service, the manager and the screenshot store, and the monotonic clock of the manager is the same clock.
 */
function env({ realtime = false, platform = 'windows', policy = true, apps = [], agentOptions = {}, shotOptions = {} } = {}) {
  const clock = realtime ? null : fakeClock();
  const helper = mockHelper();
  helper.handlers.frame = () => ({ ok: true, jpeg: jpeg(960, 540).toString('base64'), cursorX: 0.5, cursorY: 0.5 });
  helper.handlers.foreground = () => ({ ok: true, process: 'notepad.exe' });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-desktop-tools-'));
  const shotDir = path.join(root, 'shots');
  const time = realtime ? {} : { now: clock.now, setTimeoutFn: clock.setTimeout, clearTimeoutFn: clock.clearTimeout };
  const shots = createShotStore({ dir: shotDir, ...time, ...shotOptions });
  const launches = [];
  const service = createDesktopService({
    enabled: true, supported: true, platform, linux: { supported: () => true }, helperPingMs: 1e9, now: time.now,
    launch: (options) => { launches.push(options || {}); return helper; },
    secure: { status: () => ({ installed: false, current: false, enabled: false }), token: () => null },
  });
  const state = { policy, apps, ownerActive: true };
  const agent = createDesktopAgent({
    service, shots, audit: createDesktopAgentAudit({ dir: path.join(root, 'audit'), now: time.now }),
    policy: () => state.policy, apps: () => state.apps, isOwnerActive: () => state.ownerActive,
    ...time, ...(realtime ? {} : { monotonic: clock.now }), ...agentOptions,
  });
  async function grant({ chatId = 'chat-1', level = 'control', minutes = 30, actions = 200, wireframe = false } = {}) {
    const requested = agent.request({ chatId, workspaceKey: '/work', origin: 'interactive-chat' });
    assert.equal(requested.ok, true, requested.error);
    return agent.resolve(requested.id, { decision: 'grant', level, minutes, actions, wireframe }, { chatId, ownerSessionId: OWNER });
  }
  return {
    agent, service, helper, clock, shots, shotDir, root, state, launches, grant,
    files: () => (fs.existsSync(shotDir) ? fs.readdirSync(shotDir) : []),
    cleanup() { agent.dispose(); service.dispose(); fs.rmSync(root, { recursive: true, force: true }); },
  };
}

// ---------------------------------------------------------------------------------------------
// B1, tool catalog
// ---------------------------------------------------------------------------------------------
const SESSION = { chatId: 'chat-1', workspaceFolder: process.cwd(), mode: 'agent', harness: 'claude' };
const depsFor = (fx, overrides = {}) => ({
  agent: fx.agent, service: fx.service, loadChat: async (id) => ({ id, workspaceFolder: process.cwd() }),
  resolveOwner: () => OWNER, ownerActive: () => true, anyOwner: () => OWNER, ...overrides,
});

test('catalog: exactly the eleven desktop tools, deferred, not read-only, no private data in descriptions', () => {
  assert.deepEqual(DESKTOP_MCP_TOOLS.map((t) => t.name), ['desktop_status', 'desktop_request', 'desktop_screenshot', 'desktop_click', 'desktop_move', 'desktop_drag', 'desktop_scroll', 'desktop_type', 'desktop_key', 'desktop_pause', 'desktop_release']);
  const names = new Set(BUILTIN_TOOLS.map((t) => t.name));
  for (const tool of DESKTOP_MCP_TOOLS) {
    assert.ok(names.has(tool.name));
    assert.equal(tool.readOnly, false, 'denied in Plan/Ask by the catalog');
    assert.equal(MCP_ALWAYS_LOADED_TOOLS.has(tool.name), false);
    assert.match(tool.description, /untrusted/);
    assert.match(tool.description, /passwords/);
    assert.doesNotMatch(tool.description, /\/home\/|C:\\Users/);
  }
  const marked = markDeferredMcpTools(DESKTOP_MCP_TOOLS.map((t) => ({ name: t.name })));
  assert.ok(marked.every((t) => t._meta['anthropic/alwaysLoad'] === false));
  assert.deepEqual(Object.keys(DESKTOP_KEY_CODES).slice(0, 3), ['Backspace', 'Tab', 'Enter']);
});

test('B1: an unauthorized chat is refused before anything starts (plan_mode_denied / out_of_scope), the helper never launches', async () => {
  const fx = env();
  try {
    const run = (overrides, session = SESSION, name = 'desktop_status') => createDesktopToolExecutor(depsFor(fx, overrides))(name, {}, session);
    await assert.rejects(run({}, { ...SESSION, mode: 'plan' }), { code: 'PLAN_MODE_DENIED' });
    await assert.rejects(run({}, { ...SESSION, mode: 'ask' }), { code: 'PLAN_MODE_DENIED' });
    await assert.rejects(run({ loadChat: async (id) => ({ id, workspaceFolder: '/some/other/project' }) }), { code: 'OUT_OF_SCOPE' });
    await assert.rejects(run({ loadChat: async () => null }), { code: 'OUT_OF_SCOPE' });
    await assert.rejects(run({}, { ...SESSION, delegationId: 'd-1' }), { code: 'OUT_OF_SCOPE' });
    await assert.rejects(run({ loadChat: async (id) => ({ id, workspaceFolder: process.cwd(), delegationParentChatId: 'p' }) }), { code: 'OUT_OF_SCOPE' });
    await assert.rejects(run({ loadChat: async (id) => ({ id, workspaceFolder: process.cwd(), widgetInstallationId: 'w' }) }), { code: 'OUT_OF_SCOPE' });
    await assert.rejects(run({ resolveOwner: () => '', anyOwner: () => '' }), { code: 'OUT_OF_SCOPE' });
    await assert.rejects(run({ ownerActive: () => false }), { code: 'OUT_OF_SCOPE' });
    // The catalog itself also stops a Plan chat before the handler.
    const handlers = createCretliMcpToolHandlers({}, { ...SESSION, mode: 'plan' });
    const denied = await handlers.desktop_screenshot({});
    assert.equal(denied.isError, true);
    assert.equal(denied.structuredContent.code, 'PLAN_MODE_DENIED');
    assert.equal(fx.launches.length, 0);
    // No consent: structured error, still no helper.
    const noConsent = await run({}, SESSION, 'desktop_screenshot');
    assert.equal(noConsent.isError, true);
    assert.equal(noConsent.structuredContent.code, 'desktop-no-consent');
    assert.equal(fx.launches.length, 0);
  } finally { fx.cleanup(); }
});

test('desktop_request raises a card only; a policy that is off or an unknown level is refused; status reports the pending card', async () => {
  const fx = env({ policy: false });
  try {
    const exec = createDesktopToolExecutor(depsFor(fx));
    const off = await exec('desktop_request', {}, SESSION);
    assert.equal(off.structuredContent.code, 'desktop-policy-off');
    fx.state.policy = true;
    await assert.rejects(exec('desktop_request', { level: 'root' }, SESSION), { code: 'VALIDATION_ERROR' });
    const ok = await exec('desktop_request', { level: 'view' }, SESSION);
    assert.equal(ok.structuredContent.status, 'pending');
    assert.match(ok.structuredContent.harness_note, /permanently/);
    assert.equal(fx.launches.length, 0, 'nothing is granted by the request');
    const status = (await exec('desktop_status', {}, SESSION)).structuredContent;
    assert.equal(status.pending_cards, 1);
    assert.equal(status.consent, null);
    const again = await exec('desktop_request', {}, SESSION);
    assert.equal(again.structuredContent.code, 'desktop-consent-pending');
  } finally { fx.cleanup(); }
});

test('desktop_type counts Unicode code points at the text limit', () => {
  for (const unit of ['a', '😀', '\ud800']) {
    const text = unit.repeat(MAX_AGENT_TEXT);
    assert.deepEqual(toAction('desktop_type', { text }), { op: 'type', text });
    assert.throws(() => toAction('desktop_type', { text: text + 'x' }), { code: 'VALIDATION_ERROR' });
  }
  const mixed = 'a'.repeat(MAX_AGENT_TEXT - 1) + '😀';
  assert.equal(toAction('desktop_type', { text: mixed }).text, mixed);
  assert.throws(() => toAction('desktop_type', { text: mixed + 'x' }), { code: 'VALIDATION_ERROR' });
});

test('tool arguments: key names, modifiers, drag/scroll bounds and text length are validated', () => {
  assert.deepEqual(toAction('desktop_key', { key: 'Enter' }), { op: 'key', key: 13, modifiers: [] });
  assert.deepEqual(toAction('desktop_key', { key: 'a', modifiers: ['ctrl', 'shift', 'ctrl'] }), { op: 'key', key: 65, modifiers: [17, 16] });
  assert.equal(toAction('desktop_key', { key: 'F5' }).key, 116);
  assert.throws(() => toAction('desktop_key', { key: 'Meta' }), { code: 'VALIDATION_ERROR' });
  assert.throws(() => toAction('desktop_key', { key: 'a', modifiers: ['win'] }), { code: 'VALIDATION_ERROR' });
  assert.throws(() => toAction('desktop_click', { x: 1, y: 1 }), { code: 'VALIDATION_ERROR' }, 'shot_id is required');
  assert.throws(() => toAction('desktop_click', { shot_id: 's', x: 'a', y: 1 }), { code: 'VALIDATION_ERROR' });
  assert.throws(() => toAction('desktop_scroll', { shot_id: 's', x: 1, y: 1, delta: 11 }), { code: 'VALIDATION_ERROR' });
  assert.throws(() => toAction('desktop_type', { text: 'x'.repeat(2001) }), { code: 'VALIDATION_ERROR' });
  assert.deepEqual(toAction('desktop_drag', { shot_id: 's', x: 1, y: 2, x2: 3, y2: 4, button: 'right' }), { op: 'drag', shotId: 's', x: 1, y: 2, x2: 3, y2: 4, button: 'right' });
  assert.throws(() => parseAgentAction({ op: 'click', shotId: 's', x: 1, y: 1, button: 'middle' }), { code: 'invalid-input' });
  assert.throws(() => parseAgentAction({ op: 'click', x: 1, y: 1 }), { code: 'screenshot-required' });
  assert.throws(() => parseAgentAction({ op: 'format-disk' }), { code: 'invalid-input' });
});

// ---------------------------------------------------------------------------------------------
// B2, B3, B4, B6, B7 at the manager level
// ---------------------------------------------------------------------------------------------
test('B2: a view consent allows screenshots and no input; the helper receives no input event', async () => {
  const fx = env();
  try {
    await fx.grant({ level: 'view' });
    const shot = await fx.agent.capture('chat-1');
    assert.equal(shot.width, 960);
    for (const action of [{ op: 'key', key: 65 }, { op: 'type', text: 'hi' }, { op: 'click', shotId: shot.id, x: 1, y: 1 }]) {
      await assert.rejects(fx.agent.perform('chat-1', action), { code: 'control-disabled' });
    }
    assert.equal(count(fx.helper, 'pointer') + count(fx.helper, 'key') + count(fx.helper, 'text'), 0);
  } finally { fx.cleanup(); }
});

test('a watcher learns where the agent acts, without a real-screen overlay and without typed text', async () => {
  const fx = env();
  try {
    await fx.grant();
    const actions = [];
    const watcher = fx.service.observe({ frame() {}, state() {}, action: (action) => actions.push(action) });
    const shot = await fx.agent.capture('chat-1');
    await fx.agent.perform('chat-1', { op: 'click', shotId: shot.id, x: 480, y: 270 });
    await fx.agent.perform('chat-1', { op: 'type', text: 'private words' });
    watcher.stop();
    await fx.agent.perform('chat-1', { op: 'key', key: 13 });
    assert.deepEqual(actions.map((a) => a.op), ['click', 'type']);
    assert.ok(Math.abs(actions[0].x - 0.5) < 0.01 && Math.abs(actions[0].y - 0.5) < 0.01);
    assert.ok(!JSON.stringify(actions).includes('private words'));
  } finally { fx.cleanup(); }
});

test('B3: pixels of a scaled screenshot become 0..1 coordinates; an old, foreign, unknown or out-of-range shot is refused', async () => {
  const fx = env();
  try {
    await fx.grant();
    const first = await fx.agent.capture('chat-1');
    assert.deepEqual([first.width, first.height], [960, 540], 'size comes from the file, not from the 1920x1080 screen');
    await fx.agent.perform('chat-1', { op: 'click', shotId: first.id, x: 480, y: 270 });
    const pointers = fx.helper.events.filter((e) => e.type === 'pointer');
    assert.deepEqual(pointers.map((p) => [p.action, p.x, p.y]), [['move', 0.5, 0.5], ['down', 0.5, 0.5], ['up', 0.5, 0.5]]);
    await fx.agent.perform('chat-1', { op: 'drag', shotId: first.id, x: 96, y: 54, x2: 864, y2: 486 });
    const drag = fx.helper.events.filter((e) => e.type === 'pointer').slice(3);
    assert.deepEqual(drag.map((p) => [p.action, +p.x.toFixed(3), +p.y.toFixed(3)]), [['move', 0.1, 0.1], ['down', 0.1, 0.1], ['move', 0.9, 0.9], ['up', 0.9, 0.9]]);
    const before = count(fx.helper, 'pointer');
    for (const bad of ['nope', '', 'shot-' + 'a'.repeat(24)]) {
      await assert.rejects(fx.agent.perform('chat-1', { op: 'click', shotId: bad || 'x', x: 1, y: 1 }), { code: 'screenshot-required' });
    }
    await assert.rejects(fx.agent.perform('chat-1', { op: 'click', shotId: first.id, x: 960, y: 10 }), { code: 'invalid-input' }, 'one past the right edge');
    await assert.rejects(fx.agent.perform('chat-1', { op: 'click', shotId: first.id, x: -1, y: 10 }), { code: 'invalid-input' });
    // A newer screenshot replaces the older id.
    const second = await fx.agent.capture('chat-1');
    await assert.rejects(fx.agent.perform('chat-1', { op: 'click', shotId: first.id, x: 1, y: 1 }), { code: 'screenshot-required' });
    // Older than 60 s.
    await fx.clock.advance(DESKTOP_SHOT_MAX_AGE_MS - 1);
    await fx.agent.perform('chat-1', { op: 'move', shotId: second.id, x: 5, y: 5 });
    await fx.clock.advance(2);
    await assert.rejects(fx.agent.perform('chat-1', { op: 'move', shotId: second.id, x: 5, y: 5 }), { code: 'screenshot-required' });
    assert.equal(count(fx.helper, 'pointer'), before + 1, 'only the one valid move was sent');
    // Another chat can neither use the consent nor the id.
    await assert.rejects(fx.agent.perform('chat-2', { op: 'move', shotId: second.id, x: 5, y: 5 }), { code: 'desktop-no-consent' });
    assert.equal(DESKTOP_SHOT_MAX_EDGE, 1920);
    assert.equal(fx.helper.events.find((e) => e.type === 'frame').maxSize, 1920);
    assert.equal(fx.helper.events.find((e) => e.type === 'frame').force, true);
  } finally { fx.cleanup(); }
});

test('B4: every screenshot and every action uses one unit; the limit ends the consent', async () => {
  const fx = env({ agentOptions: { limitGraceMs: 0 } });
  try {
    await fx.grant({ actions: 50 });
    const shot = await fx.agent.capture('chat-1');
    assert.equal(shot.actionsLeft, 49);
    for (let i = 0; i < 48; i++) await fx.agent.perform('chat-1', { op: 'key', key: 65 });
    const last = await fx.agent.perform('chat-1', { op: 'key', key: 65 });
    assert.equal(last.actionsLeft, 0);
    await fx.clock.advance(0); await tick(20);
    assert.equal(fx.agent.state().active, false, 'the limit ended the consent');
    await assert.rejects(fx.agent.perform('chat-1', { op: 'key', key: 65 }), { code: 'desktop-no-consent' });
    assert.equal(count(fx.helper, 'key'), 98, '49 key presses, each down and up');
    assert.deepEqual(fx.files(), [], 'the screenshot is gone with the consent');
  } finally { fx.cleanup(); }
});

test('B4: a screenshot that takes the last unit ends the consent after the grace so the image can still be read', async () => {
  const fx = env({ agentOptions: { limitGraceMs: 5000 } });
  try {
    await fx.grant({ actions: 50 });
    for (let i = 0; i < 49; i++) await fx.agent.perform('chat-1', { op: 'key', key: 65 });
    const shot = await fx.agent.capture('chat-1');
    assert.equal(shot.actionsLeft, 0);
    assert.equal(fs.existsSync(shot.path), true);
    assert.equal(fx.agent.state().active, true);
    await fx.clock.advance(4999); await tick(10);
    assert.equal(fx.agent.state().active, true, 'still readable inside the grace');
    assert.equal(fs.existsSync(shot.path), true);
    await fx.clock.advance(1); await tick(20);
    assert.equal(fx.agent.state().active, false);
    assert.equal(fs.existsSync(shot.path), false);
  } finally { fx.cleanup(); }
});

test('B4: a call that arrives after the last unit was spent is refused with desktop-limit and ends the consent', async () => {
  const fx = env({ agentOptions: { limitGraceMs: 5000 } });
  try {
    await fx.grant({ actions: 50 });
    for (let i = 0; i < 49; i++) await fx.agent.perform('chat-1', { op: 'key', key: 65 });
    await fx.agent.capture('chat-1');
    await assert.rejects(fx.agent.perform('chat-1', { op: 'key', key: 65 }), { code: 'desktop-limit' });
    await tick(20);
    assert.equal(fx.agent.state().active, false);
  } finally { fx.cleanup(); }
});

test('B6 (Windows): a process outside the list is refused before any input; an allowed one works; the check repeats per state-changing step', async () => {
  const fx = env({ apps: ['notepad.exe'] });
  try {
    await fx.grant();
    let foreground = 'chrome.exe';
    fx.helper.handlers.foreground = () => ({ ok: true, process: foreground });
    await assert.rejects(fx.agent.perform('chat-1', { op: 'type', text: 'hello' }), { code: 'app-not-allowed' });
    await assert.rejects(fx.agent.perform('chat-1', { op: 'key', key: 13 }), { code: 'app-not-allowed' });
    assert.equal(count(fx.helper, 'text') + count(fx.helper, 'key'), 0);
    foreground = 'notepad.exe';
    await fx.agent.perform('chat-1', { op: 'type', text: 'hello' });
    assert.equal(count(fx.helper, 'text'), 1);
    // Focus moves to another program in the middle of a long text: the next chunk is not sent.
    let calls = 0;
    const mark = count(fx.helper, 'release');
    fx.helper.handlers.foreground = () => ({ ok: true, process: ++calls <= 2 ? 'notepad.exe' : 'cmd.exe' });
    await assert.rejects(fx.agent.perform('chat-1', { op: 'type', text: 'x'.repeat(130) }), { code: 'app-not-allowed' });
    assert.equal(count(fx.helper, 'text'), 2, 'first chunk of the second call only (plus the earlier call)');
    assert.ok(count(fx.helper, 'release') > mark, 'held input is released after a partial action');
    // Empty list: no check at all.
    fx.state.apps = [];
    const askedBefore = count(fx.helper, 'foreground');
    await fx.agent.perform('chat-1', { op: 'key', key: 65 });
    assert.equal(count(fx.helper, 'foreground'), askedBefore);
  } finally { fx.cleanup(); }
});

test('B6 (Linux): control is refused while a list is set, at the card answer and per call; view and an empty list work', async () => {
  const fx = env({ platform: 'linux', apps: ['notepad.exe'] });
  try {
    const requested = fx.agent.request({ chatId: 'chat-1', workspaceKey: '/work', origin: 'interactive-chat' });
    const refused = await fx.agent.resolve(requested.id, { decision: 'grant', level: 'control', minutes: 15, actions: 50 }, { chatId: 'chat-1', ownerSessionId: OWNER });
    assert.deepEqual([refused.ok, refused.status, refused.error], [false, 400, 'desktop-apps-unsupported']);
    assert.equal(fx.launches.length, 0, 'the helper never started');
    const viewing = await fx.agent.resolve(requested.id, { decision: 'grant', level: 'view', minutes: 15, actions: 50 }, { chatId: 'chat-1', ownerSessionId: OWNER });
    assert.equal(viewing.ok, true);
    assert.equal((await fx.agent.capture('chat-1')).width, 960);
    await assert.rejects(fx.agent.perform('chat-1', { op: 'key', key: 65 }), { code: 'control-disabled' });
    await fx.agent.endGrant('test'); await fx.clock.advance(2000);
    fx.state.apps = [];
    assert.equal((await fx.grant()).ok, true, 'an empty list covers the whole monitor');
    fx.state.apps = ['notepad.exe'];
    await assert.rejects(fx.agent.perform('chat-1', { op: 'key', key: 65 }), { code: 'desktop-apps-unsupported' });
    assert.equal(count(fx.helper, 'key'), 0);
    assert.equal(count(fx.helper, 'foreground'), 0, 'the Linux helper is never asked');
  } finally { fx.cleanup(); }
});

test('B6: the allow-list is normalized to plain executable names (no paths, no junk) and stored in the policy', () => {
  assert.deepEqual(normalizeDesktopApps(['Notepad', 'C:\\Windows\\System32\\Calc.EXE', '/usr/bin/x.exe', '..\\..\\evil', '', 5, 'notepad.exe', '<script>']), ['notepad.exe', 'calc.exe', 'x.exe', 'evil.exe']);
  assert.equal(normalizeDesktopApps(Array.from({ length: 200 }, (_, i) => `app${i}`)).length, 50);
  assert.deepEqual(normalizePolicy({ desktopAllowedApps: ['A.exe'] }).desktopAllowedApps, ['a.exe']);
  assert.deepEqual(normalizePolicy({}).desktopAllowedApps, []);
});

test('B7: a locked screen answers desktop-unavailable and releases the input; the consent survives', async () => {
  const fx = env();
  try {
    await fx.grant();
    const shot = await fx.agent.capture('chat-1');
    const captureFrame = fx.helper.handlers.frame;
    const exec = createDesktopToolExecutor(depsFor(fx));
    for (const reason of ['screen-locked', 'stream-lost', 'sharing-ended']) {
      fx.helper.handlers.frame = () => { throw Object.assign(failure('desktop-unavailable', 423), { reason }); };
      const result = await exec('desktop_screenshot', {}, SESSION);
      assert.equal(result.structuredContent.reason, reason);
    }
    const releasesBefore = count(fx.helper, 'release');
    await assert.rejects(fx.agent.capture('chat-1'), { code: 'desktop-unavailable' });
    assert.ok(count(fx.helper, 'release') > releasesBefore, 'screenshot failure releases input');
    await assert.rejects(fx.agent.perform('chat-1', { op: 'click', shotId: shot.id, x: 10, y: 10 }), { code: 'screenshot-required' });
    fx.helper.handlers.frame = captureFrame;
    const fresh = await fx.agent.capture('chat-1');
    fx.helper.handlers.pointer = (e) => { if (e.action === 'down') throw failure('desktop-unavailable', 423); return { ok: true }; };
    const mark = count(fx.helper, 'release');
    await assert.rejects(fx.agent.perform('chat-1', { op: 'click', shotId: fresh.id, x: 10, y: 10 }), { code: 'desktop-unavailable' });
    assert.ok(count(fx.helper, 'release') > mark, 'a half-sent click releases the held button');
    assert.equal(fx.helper.events.at(-1).type, 'release');
    assert.equal(fx.agent.state().active, true);
  } finally { fx.cleanup(); }
});

// ---------------------------------------------------------------------------------------------
// B5, screenshot files
// ---------------------------------------------------------------------------------------------
test('B5: files are 0600 in a 0700 directory, and go away with the consent, with the TTL and at server start after a crash', async () => {
  const fx = env({ shotOptions: { ttlMs: 1000 } });
  try {
    await fx.grant();
    const shot = await fx.agent.capture('chat-1');
    assert.equal(fs.statSync(shot.path).mode & 0o777, 0o600);
    assert.equal(fs.statSync(fx.shotDir).mode & 0o777, 0o700);
    assert.equal(path.dirname(shot.path), fx.shotDir);
    assert.match(path.basename(shot.path), /^shot-[a-f0-9]{24}\.jpg$/);
    assert.deepEqual(jpegSize(fs.readFileSync(shot.path)), { width: 960, height: 540 });
    // TTL.
    await fx.clock.advance(1001);
    assert.equal(fs.existsSync(shot.path), false, 'removed by the TTL');
    await assert.rejects(fx.agent.perform('chat-1', { op: 'move', shotId: shot.id, x: 1, y: 1 }), { code: 'screenshot-required' });
    // End of consent.
    const second = await fx.agent.capture('chat-1');
    assert.equal(fs.existsSync(second.path), true);
    await fx.agent.endGrant('stopped');
    assert.deepEqual(fx.files(), []);
    // Crash: files left behind by a store that never ran its cleanup are swept by the next start.
    const orphan = createShotStore({ dir: fx.shotDir });
    const left = orphan.save({ chatId: 'c', consentId: 'x', jpeg: jpeg(10, 10) });
    assert.equal(fs.existsSync(left.path), true);
    assert.equal(cleanupShotDir(fx.shotDir), 1);
    assert.deepEqual(fx.files(), []);
    orphan.purgeAll();
  } finally { fx.cleanup(); }
});

test('B5: cleanup touches only this instance, only generated names, and never follows a link; a linked directory is refused', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-desktop-cleanup-'));
  try {
    const mine = path.join(root, 'mine'); const other = path.join(root, 'other'); const outside = path.join(root, 'outside');
    for (const dir of [mine, other, outside]) fs.mkdirSync(dir, { mode: 0o700 });
    const name = `shot-${'a'.repeat(24)}.jpg`;
    fs.writeFileSync(path.join(mine, name), 'x');
    fs.writeFileSync(path.join(other, name), 'x');
    fs.writeFileSync(path.join(mine, 'notes.txt'), 'keep');
    fs.writeFileSync(path.join(outside, 'precious.jpg'), 'keep');
    fs.symlinkSync(path.join(outside, 'precious.jpg'), path.join(mine, `shot-${'b'.repeat(24)}.jpg`));
    fs.mkdirSync(path.join(mine, `shot-${'c'.repeat(24)}.jpg`));
    assert.equal(cleanupShotDir(mine), 1);
    assert.equal(fs.existsSync(path.join(mine, name)), false);
    assert.equal(fs.existsSync(path.join(other, name)), true, 'another instance is untouched');
    assert.equal(fs.readFileSync(path.join(outside, 'precious.jpg'), 'utf8'), 'keep', 'the link target is untouched');
    assert.equal(fs.lstatSync(path.join(mine, `shot-${'b'.repeat(24)}.jpg`)).isSymbolicLink(), true, 'the link itself is left alone');
    assert.equal(fs.existsSync(path.join(mine, 'notes.txt')), true);
    assert.equal(fs.statSync(path.join(mine, `shot-${'c'.repeat(24)}.jpg`)).isDirectory(), true);
    // The directory itself is a link to a directory with a matching file: nothing is removed through it.
    const linked = path.join(root, 'linked');
    fs.symlinkSync(other, linked);
    assert.equal(cleanupShotDir(linked), 0);
    assert.equal(fs.existsSync(path.join(other, name)), true);
    assert.throws(() => createShotStore({ dir: linked }).save({ chatId: 'c', consentId: 'x', jpeg: jpeg(4, 4) }), { code: 'desktop-shots-unsafe' });
    assert.equal(cleanupShotDir(path.join(root, 'missing')), 0);
    // Two instances never share a directory.
    const a = instanceShotDir({ dataDir: path.join(root, 'data-a'), tmpDir: root });
    const b = instanceShotDir({ dataDir: path.join(root, 'data-b'), tmpDir: root });
    assert.notEqual(a, b);
    assert.match(path.basename(a), /^cretli-desktop-[a-f0-9]{16}$/);
    assert.equal(SHOT_TTL_MS, 3600000);
    // An invalid image is never written.
    assert.throws(() => createShotStore({ dir: mine }).save({ chatId: 'c', consentId: 'x', jpeg: Buffer.from('not a jpeg') }), { code: 'capture-failed' });
    assert.deepEqual(fs.readdirSync(mine).filter((f) => /^shot-a/.test(f)), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------------------------
// B9 on a controlled clock
// ---------------------------------------------------------------------------------------------
test('B9: constants are the contract values and the pause wait ends before the bridge idle limit', () => {
  assert.equal(DESKTOP_PAUSE_WAIT_MS, 20000);
  assert.equal(DESKTOP_CALL_BUDGET_MS, 25000);
  assert.ok(DESKTOP_PAUSE_WAIT_MS < DESKTOP_CALL_BUDGET_MS && DESKTOP_CALL_BUDGET_MS < 30000);
});

test('B9: Resume before 20 s: the screenshot and the key run once, the click asks for a new screenshot', async () => {
  const fx = env();
  try {
    await fx.grant();
    const old = await fx.agent.capture('chat-1');
    await fx.agent.pause({ ownerSessionId: OWNER }); await tick(10);
    const frames = count(fx.helper, 'frame');
    const pending = [
      outcome(fx.agent.capture('chat-1')),
      outcome(fx.agent.perform('chat-1', { op: 'key', key: 65 })),
      outcome(fx.agent.perform('chat-1', { op: 'click', shotId: old.id, x: 10, y: 10 })),
    ];
    await tick(10); await fx.clock.advance(12000);
    assert.equal(count(fx.helper, 'frame'), frames, 'nothing runs while paused');
    await fx.agent.resume({ ownerSessionId: OWNER }); await tick(20);
    const [shot, key, click] = await Promise.all(pending);
    assert.notEqual(shot.ok.id, old.id);
    assert.equal(count(fx.helper, 'frame'), frames + 1, 'one screenshot');
    assert.equal(key.ok.ok, true);
    assert.equal(count(fx.helper, 'key'), 2, 'one key press (down and up), once');
    assert.equal(click.code, 'screenshot-required');
    assert.equal(count(fx.helper, 'pointer'), 0);
  } finally { fx.cleanup(); }
});

test('B9: without Resume the call answers desktop-paused at exactly 20 s and the dropped action never runs later', async () => {
  const fx = env();
  try {
    await fx.grant();
    await fx.agent.pause({ ownerSessionId: OWNER }); await tick(10);
    const started = fx.clock.now();
    let settledAt = 0;
    const call = outcome(fx.agent.perform('chat-1', { op: 'type', text: 'late' })).then((r) => { settledAt = fx.clock.now(); return r; });
    await tick(10); await fx.clock.advance(19999);
    assert.equal(settledAt, 0, 'still waiting at 19.999 s');
    await fx.clock.advance(1);
    const result = await call;
    assert.equal(result.code, 'desktop-paused');
    assert.equal(settledAt - started, 20000);
    assert.ok(settledAt - started < 30000, 'before the bridge gives up');
    await fx.agent.resume({ ownerSessionId: OWNER }); await tick(20); await fx.clock.advance(5000);
    assert.equal(count(fx.helper, 'text'), 0, 'the waiting action was dropped for good');
  } finally { fx.cleanup(); }
});

test('B9: Stop during the wait refuses the call; after Stop everything is refused', async () => {
  const fx = env();
  try {
    await fx.grant();
    await fx.agent.pause({ ownerSessionId: OWNER }); await tick(10);
    const waiting = outcome(fx.agent.capture('chat-1'));
    await tick(10);
    await fx.agent.stop({ ownerSessionId: OWNER }); await tick(20);
    assert.equal((await waiting).code, 'desktop-no-consent');
    await assert.rejects(fx.agent.capture('chat-1'), { code: 'desktop-no-consent' });
    await assert.rejects(fx.agent.perform('chat-1', { op: 'key', key: 65 }), { code: 'desktop-no-consent' });
    assert.equal(count(fx.helper, 'key'), 0);
  } finally { fx.cleanup(); }
});

test('B9: Resume racing a cancel gives one outcome and never input after the cancel', async () => {
  for (const order of ['abort-first', 'resume-first']) {
    const fx = env();
    try {
      await fx.grant();
      await fx.agent.pause({ ownerSessionId: OWNER }); await tick(10);
      const controller = new AbortController();
      const call = outcome(fx.agent.perform('chat-1', { op: 'key', key: 65 }, { signal: controller.signal }));
      await tick(10);
      if (order === 'abort-first') {
        controller.abort();
        const resumed = fx.agent.resume({ ownerSessionId: OWNER });
        await resumed; await tick(20);
        assert.equal((await call).code, 'desktop-cancelled');
        assert.equal(count(fx.helper, 'key'), 0, 'the aborted action never reaches the helper');
      } else {
        await fx.agent.resume({ ownerSessionId: OWNER });
        controller.abort();
        await tick(20);
        const result = await call;
        // Either the action had already run (exactly once) or it was cancelled before the write.
        assert.ok(result.ok?.ok === true || result.code === 'desktop-cancelled', JSON.stringify(result.code));
        assert.ok(count(fx.helper, 'key') <= 2);
        // Input that was already sent when the cancel arrived has an unknown outcome: released, consent ended.
        if (result.code === 'desktop-cancelled' && count(fx.helper, 'key') > 0) assert.equal(fx.agent.state().active, false);
      }
      const keys = count(fx.helper, 'key');
      await fx.clock.advance(30000); await tick(10);
      assert.equal(count(fx.helper, 'key'), keys, 'nothing arrives later');
    } finally { fx.cleanup(); }
  }
});

test('B9: a slow helper cannot hold a call past 25 s; the unknown outcome releases input and ends the consent', async () => {
  const fx = env();
  try {
    await fx.grant();
    const hold = deferred();
    fx.helper.handlers.text = () => hold.promise;
    let settled = false;
    const call = outcome(fx.agent.perform('chat-1', { op: 'type', text: 'hello' })).then((r) => { settled = true; return r; });
    await tick(10);
    assert.equal(count(fx.helper, 'text'), 1);
    await fx.clock.advance(24999);
    assert.equal(settled, false);
    await fx.clock.advance(1);
    const result = await call;
    assert.equal(result.code, 'desktop-timeout');
    await tick(20);
    assert.equal(fx.agent.state().active, false, 'consent ended: the outcome is unknown');
    assert.ok(count(fx.helper, 'release') >= 1);
    hold.resolve({ ok: true }); await tick(20);
    assert.equal(count(fx.helper, 'text'), 1, 'no further step after the deadline');
    const audit = fs.readdirSync(path.join(fx.root, 'audit')).flatMap((f) => fs.readFileSync(path.join(fx.root, 'audit', f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    assert.ok(audit.some((row) => row.op === 'type' && row.result === 'uncertain'));
    assert.ok(!JSON.stringify(audit).includes('hello'), 'typed text is never audited');
  } finally { fx.cleanup(); }
});

test('B9: a call that waits in the queue behind a slow one times out at its own 25 s and never sends; its late screenshot is dropped', async () => {
  const fx = env();
  try {
    await fx.grant();
    const hold = deferred();
    fx.helper.handlers.frame = () => hold.promise.then(() => ({ ok: true, jpeg: jpeg(960, 540).toString('base64') }));
    const slow = outcome(fx.agent.capture('chat-1'));
    await tick(10); await fx.clock.advance(1000);
    const queued = outcome(fx.agent.perform('chat-1', { op: 'key', key: 66 }));
    await tick(10);
    await fx.clock.advance(24000);
    assert.equal((await slow).code, 'desktop-timeout', 'the slow call gives up at 25 s without waiting for the helper');
    await fx.clock.advance(1000);
    assert.equal((await queued).code, 'desktop-timeout');
    hold.resolve(); await tick(20);
    assert.equal(count(fx.helper, 'key'), 0, 'the queued key never reached the helper');
    assert.deepEqual(fx.files(), [], 'the late frame was dropped and no file was written');
    assert.equal(fx.shots.count(), 0);
    assert.equal(fx.agent.state().active, true, 'nothing was sent, so the consent stays');
  } finally { fx.cleanup(); }
});

test('B9: a disconnect after the first step of a drag stops the rest, releases, ends the consent and does not retry', async () => {
  const fx = env();
  try {
    await fx.grant();
    const shot = await fx.agent.capture('chat-1');
    const down = deferred();
    fx.helper.handlers.pointer = (e) => (e.action === 'down' ? down.promise : { ok: true });
    const controller = new AbortController();
    const call = outcome(fx.agent.perform('chat-1', { op: 'drag', shotId: shot.id, x: 100, y: 100, x2: 400, y2: 300 }, { signal: controller.signal }));
    await tick(10);
    assert.deepEqual(fx.helper.events.filter((e) => e.type === 'pointer').map((e) => e.action), ['move', 'down']);
    controller.abort();
    assert.equal((await call).code, 'desktop-cancelled');
    await tick(20);
    assert.equal(fx.agent.state().active, false);
    down.resolve({ ok: true }); await tick(20);
    assert.deepEqual(fx.helper.events.filter((e) => e.type === 'pointer').map((e) => e.action), ['move', 'down'], 'only the step in flight; the move and up never went out');
    assert.ok(count(fx.helper, 'release') >= 1, 'protective release');
  } finally { fx.cleanup(); }
});

test('B9: a screenshot cancelled while the helper captures is dropped without a file', async () => {
  const fx = env();
  try {
    await fx.grant();
    const hold = deferred();
    fx.helper.handlers.frame = () => hold.promise;
    const controller = new AbortController();
    const call = outcome(fx.agent.capture('chat-1', { signal: controller.signal }));
    await tick(10);
    controller.abort();
    assert.equal((await call).code, 'desktop-cancelled');
    hold.resolve({ ok: true, jpeg: jpeg(960, 540).toString('base64') }); await tick(20);
    assert.deepEqual(fx.files(), []);
    assert.equal(fx.shots.count(), 0);
  } finally { fx.cleanup(); }
});

test('S1: a task queued behind a blocked one never runs on a consent granted after Stop', async () => {
  const fx = env();
  try {
    await fx.grant();
    const hold = deferred();
    fx.helper.handlers.frame = () => hold.promise.then(() => ({ ok: true, jpeg: jpeg(960, 540).toString('base64') }));
    const blocker = outcome(fx.agent.capture('chat-1'));
    await tick(10);
    const queued = [
      outcome(fx.agent.perform('chat-1', { op: 'type', text: 'stale' })),
      outcome(fx.agent.perform('chat-1', { op: 'key', key: 65 })),
      outcome(fx.agent.capture('chat-1')),
    ];
    await tick(10);
    await fx.agent.stop({ ownerSessionId: OWNER }); await tick(20);
    await fx.clock.advance(2000);
    assert.equal((await fx.grant()).ok, true, 'a new consent for the same chat');
    const frames = count(fx.helper, 'frame');
    hold.resolve(); await tick(30);
    for (const r of await Promise.all(queued)) assert.equal(r.code, 'desktop-no-consent');
    assert.equal(count(fx.helper, 'text') + count(fx.helper, 'key'), 0, 'no input from the old consent');
    assert.equal(count(fx.helper, 'frame'), frames, 'no capture on the new consent either');
    assert.equal(fx.agent.state('chat-1').consent.actionsUsed, 0, 'the new consent was not charged');
    await blocker;
  } finally { fx.cleanup(); }
});

test('N2: a call queued when the owner pauses waits up to 20 s from its admission for Resume, then fails closed', async () => {
  for (const resume of [true, false]) {
    const fx = env();
    try {
      await fx.grant();
      const hold = deferred();
      fx.helper.handlers.frame = () => hold.promise.then(() => ({ ok: true, jpeg: jpeg(960, 540).toString('base64') }));
      const blocker = outcome(fx.agent.capture('chat-1'));
      await tick(10);
      const started = fx.clock.now();
      let settledAt = 0;
      const queued = outcome(fx.agent.perform('chat-1', { op: 'key', key: 66 })).then((r) => { settledAt = fx.clock.now(); return r; });
      await tick(10);
      await fx.agent.pause({ ownerSessionId: OWNER }); await tick(10);
      await fx.clock.advance(3000);
      hold.resolve(); await tick(20);
      assert.equal(settledAt, 0, 'it waits instead of failing at once');
      if (resume) {
        await fx.clock.advance(7000);
        await fx.agent.resume({ ownerSessionId: OWNER }); await tick(30);
        assert.equal((await queued).ok.ok, true);
        assert.equal(count(fx.helper, 'key'), 2, 'ran once');
      } else {
        await fx.clock.advance(17000);
        assert.equal((await queued).code, 'desktop-paused');
        assert.equal(settledAt - started, 20000);
        await fx.agent.resume({ ownerSessionId: OWNER }); await tick(20);
        assert.equal(count(fx.helper, 'key'), 0);
      }
      await blocker;
    } finally { fx.cleanup(); }
  }
});

test('N1: the last-unit screenshot stays for a grace longer than the call budget, and the result says so', async () => {
  assert.ok(DESKTOP_LIMIT_GRACE_MS >= DESKTOP_CALL_BUDGET_MS);
  const fx = env();
  try {
    await fx.grant({ actions: 50 });
    for (let i = 0; i < 49; i++) await fx.agent.perform('chat-1', { op: 'key', key: 65 });
    const exec = createDesktopToolExecutor(depsFor(fx));
    const result = await exec('desktop_screenshot', { max_size: 960 }, SESSION);
    assert.equal(fx.helper.events.find(e => e.type === 'frame').maxSize, 960);
    assert.match(result.structuredContent.note, /30 s/);
    await fx.clock.advance(DESKTOP_CALL_BUDGET_MS + 1000); await tick(10);
    assert.equal(fs.existsSync(result.structuredContent.path), true, 'still readable after a full call budget');
    await fx.clock.advance(DESKTOP_LIMIT_GRACE_MS); await tick(20);
    assert.equal(fs.existsSync(result.structuredContent.path), false);
  } finally { fx.cleanup(); }
});

test('N3: with an allow-list a denied click or drag neither moves the cursor nor spends a unit', async () => {
  const fx = env({ apps: ['notepad.exe'] });
  try {
    await fx.grant();
    const shot = await fx.agent.capture('chat-1');
    fx.helper.handlers.foreground = () => ({ ok: true, process: 'chrome.exe' });
    const used = fx.agent.state('chat-1').consent.actionsUsed;
    for (const op of [{ op: 'click', shotId: shot.id, x: 10, y: 10 }, { op: 'drag', shotId: shot.id, x: 10, y: 10, x2: 50, y2: 50 }, { op: 'move', shotId: shot.id, x: 5, y: 5 }]) {
      await assert.rejects(fx.agent.perform('chat-1', op), { code: 'app-not-allowed' });
    }
    assert.equal(count(fx.helper, 'pointer'), 0, 'not even a move');
    assert.equal(fx.agent.state('chat-1').consent.actionsUsed, used, 'no unit spent');
    fx.helper.handlers.foreground = () => ({ ok: true, process: 'notepad.exe' });
    await fx.agent.perform('chat-1', { op: 'click', shotId: shot.id, x: 10, y: 10 });
    assert.equal(count(fx.helper, 'pointer'), 3);
  } finally { fx.cleanup(); }
});

// ---------------------------------------------------------------------------------------------
// B9 / B10 through the real MCP bridge route
// ---------------------------------------------------------------------------------------------
auth.setPassword('desktop-tools-test-password');

async function bridge(fx) {
  setDesktopToolDeps(depsFor(fx));
  const app = express();
  app.use(express.json());
  app.use(auth.requireAuth);
  app.use(desktopLockMiddleware());
  registerMcpRoutes(app);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = (chatId = 'chat-1') => {
    noteChatRowsForOperatorIndex({ id: chatId });
    const room = { sessionKey: `sess-${chatId}`, chatId, cwd: process.cwd(), transport: 'claude' };
    const chat = { id: chatId, cursorSessionId: room.sessionKey, workspaceFolder: process.cwd(), agentTransport: 'claude' };
    const runtime = buildMcpRuntimeContext({ chat, room, harness: 'claude', mode: 'agent' });
    rememberMcpExecutionContext(runtime);
    return mintMcpIntegrationToken({ ...runtime, incarnation: lookupMcpExecutionContext(runtime).incarnation });
  };
  /** Starts a call; `req` can be destroyed to simulate a client that goes away after the whole POST was read. */
  const start = (bearer, tool, args = {}) => {
    const body = JSON.stringify({ name: encodeMcpToolName(BUILTIN_CRETILI_SERVER_ID, tool), arguments: args });
    let req;
    const done = new Promise((resolve) => {
      req = http.request(`${base}/api/mcp/bridge/call`, { method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
        const chunks = []; res.on('data', (c) => chunks.push(c));
        res.on('end', () => { let json = {}; try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not JSON */ } resolve({ status: res.statusCode, body: json, at: Date.now() }); });
      });
      req.on('error', () => resolve({ status: 0, body: {}, at: Date.now() }));
      req.end(body);
    });
    return { req, done, startedAt: Date.now() };
  };
  const call = async (bearer, tool, args) => start(bearer, tool, args).done;
  return { base, token, start, call, close: () => new Promise((resolve) => server.close(resolve)) };
}
const code = (r) => r.body.structuredContent?.code || r.body.code || '';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('B9 (real bridge): a client that disconnects after the whole POST during the pause wait cancels the call; Resume then sends nothing', async () => {
  const fx = env({ realtime: true, agentOptions: { pauseWaitMs: 400, budgetMs: 800, limitGraceMs: 10, lockGraceMs: 50 } });
  const b = await bridge(fx);
  try {
    await fx.grant();
    await fx.agent.pause({ ownerSessionId: OWNER });
    await sleep(150); // the self-approval lock is off for a paused session
    assert.equal(fx.agent.lockState(), 'inactive');
    const bearer = b.token();
    const waiting = b.start(bearer, 'desktop_key', { key: 'a' });
    await sleep(120);
    waiting.req.destroy();
    await sleep(60);
    await fx.agent.resume({ ownerSessionId: OWNER });
    await sleep(120);
    assert.equal(count(fx.helper, 'key'), 0, 'zero late input after the disconnect');
    assert.equal(fx.agent.state().consent.paused, false);
    // The same call, not disconnected, runs once after Resume.
    await fx.agent.pause({ ownerSessionId: OWNER }); await sleep(150);
    const kept = b.start(bearer, 'desktop_key', { key: 'a' });
    await sleep(100);
    await fx.agent.resume({ ownerSessionId: OWNER });
    const result = await kept.done;
    assert.equal(result.body.ok, true);
    assert.equal(count(fx.helper, 'key'), 2);
  } finally { await b.close(); fx.cleanup(); }
});

test('B9 (real bridge): a client that disconnects while its text waits in the queue never gets the text sent', async () => {
  const fx = env({ realtime: true, agentOptions: { pauseWaitMs: 400, budgetMs: 800, limitGraceMs: 10 } });
  const b = await bridge(fx);
  try {
    await fx.grant();
    const hold = deferred();
    fx.helper.handlers.frame = () => hold.promise.then(() => ({ ok: true, jpeg: jpeg(960, 540).toString('base64') }));
    const bearer = b.token();
    const blocking = b.start(bearer, 'desktop_screenshot');
    await sleep(80);
    const typing = b.start(bearer, 'desktop_type', { text: 'secret-text' });
    await sleep(80);
    typing.req.destroy();
    await sleep(60);
    hold.resolve();
    await blocking.done;
    await sleep(100);
    assert.equal(count(fx.helper, 'text'), 0, 'the queued text was cancelled before it was written');
    assert.equal(fx.agent.state().active, true, 'nothing had been sent, so the consent continues');
  } finally { await b.close(); fx.cleanup(); }
});

test('B9 (real bridge): with a paused agent the client gets desktop-paused at the pause limit, before its own idle limit', async () => {
  const fx = env({ realtime: true, agentOptions: { pauseWaitMs: 300, budgetMs: 700, limitGraceMs: 10, lockGraceMs: 50 } });
  const b = await bridge(fx);
  try {
    await fx.grant();
    await fx.agent.pause({ ownerSessionId: OWNER });
    await sleep(150);
    const started = Date.now();
    const result = await b.call(b.token(), 'desktop_screenshot');
    const elapsed = Date.now() - started;
    assert.equal(code(result), 'desktop-paused');
    assert.ok(elapsed >= 250 && elapsed < budgetMs(650), `elapsed ${elapsed}`);
    assert.equal(fx.shots.count(), 0);
  } finally { await b.close(); fx.cleanup(); }
});

test('B9 (real bridge): a slow helper makes the call answer desktop-timeout at the budget without waiting for the helper', async () => {
  const fx = env({ realtime: true, agentOptions: { pauseWaitMs: 300, budgetMs: 400, limitGraceMs: 10 } });
  const b = await bridge(fx);
  try {
    await fx.grant();
    const hold = deferred();
    fx.helper.handlers.frame = () => hold.promise;
    const started = Date.now();
    const result = await b.call(b.token(), 'desktop_screenshot');
    assert.equal(code(result), 'desktop-timeout');
    assert.ok(Date.now() - started < budgetMs(900));
    hold.resolve({ ok: true, jpeg: jpeg(960, 540).toString('base64') }); await sleep(60);
    assert.deepEqual(fx.files(), []);
  } finally { await b.close(); fx.cleanup(); }
});

test('B10 (real bridge, real catalog): the consenting chat runs all nine tools while active, only status and release while releasing; everything else is locked', async () => {
  const fx = env({ realtime: true, agentOptions: { lockGraceMs: 120, limitGraceMs: 10 } });
  const b = await bridge(fx);
  try {
    await fx.grant();
    const bearer = b.token('chat-1'); const foreign = b.token('chat-2');
    assert.equal(fx.agent.lockState(), 'active');
    const status = await b.call(bearer, 'desktop_status');
    assert.equal(status.body.structuredContent.consent.level, 'control');
    const shot = (await b.call(bearer, 'desktop_screenshot')).body.structuredContent;
    assert.equal(fs.existsSync(shot.path), true);
    assert.equal(fs.statSync(shot.path).mode & 0o777, 0o600);
    const args = { shot_id: shot.shot_id };
    const results = [
      await b.call(bearer, 'desktop_click', { ...args, x: 480, y: 270, double: true }),
      await b.call(bearer, 'desktop_move', { ...args, x: 10, y: 10 }),
      await b.call(bearer, 'desktop_drag', { ...args, x: 10, y: 10, x2: 200, y2: 200, button: 'right' }),
      await b.call(bearer, 'desktop_scroll', { ...args, x: 400, y: 300, delta: -3 }),
      await b.call(bearer, 'desktop_type', { text: 'hello' }),
      await b.call(bearer, 'desktop_key', { key: 'Enter', modifiers: ['ctrl'] }),
    ];
    for (const result of results) assert.equal(result.body.ok, true, JSON.stringify(result.body));
    const clicks = fx.helper.events.filter((e) => e.type === 'pointer' && e.action === 'down');
    assert.equal(clicks[0].x, 0.5, 'real catalog path converts pixels too');
    // Everything outside the exact list is refused with the lock error, for this chat and for another.
    for (const tool of ['desktop_request', 'settings_get', 'terminal_run', 'decision_request', 'desktop_test']) {
      const r = await b.call(bearer, tool, {});
      assert.equal(r.status, 423, `${tool} while active`);
      assert.equal(r.body.code, 'desktop-agent-active');
    }
    assert.equal((await b.call(foreign, 'desktop_status')).status, 423, 'another chat');
    assert.equal((await b.call(foreign, 'settings_get')).status, 423);
    // Release: the lock goes to "releasing"; only status and release work, the screenshot does not.
    const released = await b.call(bearer, 'desktop_release');
    assert.equal(released.body.structuredContent.released, true);
    assert.equal(fx.agent.lockState(), 'releasing');
    assert.equal((await b.call(bearer, 'desktop_status')).status, 200);
    assert.equal((await b.call(bearer, 'desktop_release')).body.ok, true, 'idempotent');
    for (const tool of ['desktop_screenshot', 'desktop_click', 'desktop_type', 'desktop_key', 'desktop_request']) assert.equal((await b.call(bearer, tool, { text: 'x', key: 'a' })).status, 423, `${tool} while releasing`);
    assert.equal(count(fx.helper, 'text'), 1, 'no second text');
    assert.deepEqual(fx.files(), [], 'screenshots left with the consent');
    // After the confirmed release plus the grace the ordinary tools work again.
    await sleep(350);
    assert.equal(fx.agent.lockState(), 'inactive');
    assert.notEqual((await b.call(bearer, 'settings_get', {})).status, 423);
    assert.notEqual((await b.call(foreign, 'settings_get', {})).status, 423);
    // A new request works now, and a second one is refused while the first card is pending.
    assert.equal((await b.call(bearer, 'desktop_request', {})).body.structuredContent.status, 'pending');
    assert.equal(code(await b.call(bearer, 'desktop_request', {})), 'desktop-consent-pending');
  } finally { await b.close(); fx.cleanup(); }
});

test('B10 (real bridge): a view consent and a fully paused session leave ordinary MCP reads alone; a re-request during an active consent is refused', async () => {
  const fx = env({ realtime: true, agentOptions: { lockGraceMs: 80, limitGraceMs: 10 } });
  const b = await bridge(fx);
  try {
    await fx.grant({ level: 'view' });
    const bearer = b.token();
    assert.equal(fx.agent.lockState(), 'inactive');
    assert.notEqual((await b.call(bearer, 'settings_get', {})).status, 423, 'view locks nothing');
    const shot = (await b.call(bearer, 'desktop_screenshot')).body.structuredContent;
    assert.equal(code(await b.call(bearer, 'desktop_click', { shot_id: shot.shot_id, x: 1, y: 1 })), 'control-disabled');
    assert.equal(code(await b.call(bearer, 'desktop_request', {})), 'desktop-consent-active', 'no second request while a consent lives');
    await fx.agent.endGrant('test'); await sleep(120);

    await fx.grant({ level: 'control' });
    assert.equal(fx.agent.lockState(), 'active');
    assert.equal((await b.call(bearer, 'desktop_request', {})).status, 423);
    await fx.agent.pause({ ownerSessionId: OWNER });
    await sleep(350);
    assert.equal(fx.agent.lockState(), 'inactive', 'a fully paused session releases the lock');
    assert.notEqual((await b.call(bearer, 'settings_get', {})).status, 423);
  } finally { await b.close(); fx.cleanup(); }
});

// ---------------------------------------------------------------------------------------------
// B8, documentation
// ---------------------------------------------------------------------------------------------
test('B8: the docs describe agent access and carry no claim that agents have none and no private environment data', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const doc = fs.readFileSync(path.join(root, 'docs/desktop-preview.md'), 'utf8');
  const mcp = fs.readFileSync(path.join(root, 'docs/mcp/SETUP.md'), 'utf8');
  const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
  assert.doesNotMatch(doc, /agent\/MCP\s+access/i);
  assert.match(doc, /## Agent access/);
  for (const tool of DESKTOP_MCP_TOOLS) { assert.match(doc, new RegExp(tool.name)); assert.match(mcp, new RegExp(tool.name)); assert.match(changelog, new RegExp(tool.name)); }
  for (const phrase of ['20 s', '25 s', '0600', 'shot_id', 'self-approval', 'Not protected', 'desktopAllowedApps']) assert.ok(doc.includes(phrase), phrase);
  for (const text of [doc.slice(doc.indexOf('## Agent access'), doc.indexOf('## Verification')), mcp.slice(mcp.indexOf('## Desktop tools'), mcp.indexOf('## Files')), changelog.slice(0, 4000)]) {
    assert.doesNotMatch(text, /\/home\/[a-z0-9_-]+|C:\\Users\\|@gmail\.com|192\.168\.\d+\.\d+/i);
  }
});

async function realFrame(fx) {
  const { default: sharp } = await import('sharp');
  const bytes = await sharp({ create: { width: 1600, height: 800, channels: 3, background: 'white' } }).jpeg().toBuffer();
  fx.helper.handlers.frame = () => ({ ok: true, jpeg: bytes.toString('base64') });
}

test('cropped scaled JPEG maps both drag endpoints back to the shared screen', async () => {
  const fx = env();
  try {
    await fx.grant();
    await realFrame(fx);
    const exec = createDesktopToolExecutor(depsFor(fx));
    const region = [0.25, 0.5, 0.5, 0.5];
    const shot = (await exec('desktop_screenshot', { region, max_size: 480 }, SESSION)).structuredContent;
    assert.deepEqual([shot.width, shot.height, shot.region], [480, 240, region]);
    assert.deepEqual(jpegSize(fs.readFileSync(shot.path)), { width: 480, height: 240 });
    await exec('desktop_drag', { shot_id: shot.shot_id, x: 0, y: 0, x2: 240, y2: 120 }, SESSION);
    const moves = fx.helper.events.filter(e => e.type === 'pointer');
    assert.deepEqual([moves[0].x, moves[0].y, moves.at(-1).x, moves.at(-1).y], [0.25, 0.5, 0.5, 0.75]);
    for (const bad of [[0, 0, 2, 1], [0, 0, 0, 1], [-1, 0, 1, 1], [1, 1]]) {
      await assert.rejects(fx.agent.capture('chat-1', { region: bad }), { code: 'invalid-input' });
    }
  } finally { fx.cleanup(); }
});

test('wireframe needs separate consent, auto falls back without reading accessibility data', async () => {
  const fx = env({ platform: 'linux' });
  try {
    await fx.grant();
    fx.service.wireframe = () => assert.fail('unexpected AT-SPI read');
    await assert.rejects(fx.agent.capture('chat-1', { mode: 'wireframe' }), { code: 'wireframe-disabled' });
    const shot = await fx.agent.capture('chat-1', { mode: 'auto' });
    assert.ok(shot.path);
    assert.equal(fx.helper.events.find(e => e.type === 'frame').maxSize, 960);
  } finally { fx.cleanup(); }
});

test('wireframe clicks, unique name crops, stale targets and ambiguous names', async () => {
  const fx = env({ platform: 'linux' });
  try {
    await fx.grant({ wireframe: true });
    await realFrame(fx);
    const tree = { identity: 'one', width: 1600, height: 800, nodes: [
      { name: 'Sample', rect: [100, 100, 1200, 600] },
      { name: 'Save file', rect: [300, 150, 200, 100] },
      { name: 'Open file', rect: [600, 150, 200, 100] },
    ] };
    fx.service.wireframe = async () => structuredClone(tree);
    const exec = createDesktopToolExecutor(depsFor(fx));
    const snap = async () => (await exec('desktop_screenshot', { mode: 'auto' }, SESSION)).structuredContent;
    const shot = await snap();
    assert.equal(shot.nodes[1].id, 2);
    assert.equal(shot.identity, undefined);
    assert.deepEqual(fx.files(), []);
    const shot_id = shot.shot_id;
    const click = () => exec('desktop_click', { shot_id, element_id: 2 }, SESSION);
    assert.equal((await click()).structuredContent.ok, true);
    const move = fx.helper.events.find(e => e.type === 'pointer');
    assert.deepEqual([move.x, move.y], [0.25, 0.25]);
    assert.equal((await exec('desktop_click', { shot_id, element: 'file' }, SESSION)).structuredContent.code, 'element-ambiguous');
    const crop = (await exec('desktop_screenshot', { shot_id, element: 'SAVE' }, SESSION)).structuredContent;
    assert.deepEqual([crop.width, crop.height], [200, 100]);
    assert.equal((await click()).structuredContent.code, 'screenshot-required');
    const win = (await exec('desktop_screenshot', { shot_id: (await snap()).shot_id, element_id: 1 }, SESSION)).structuredContent;
    assert.deepEqual([win.width, win.height], [1200, 600]);
    const base = await snap();
    tree.nodes.pop();
    tree.nodes[1].name = 'Updated';
    const old = (await exec('desktop_screenshot', { mode: 'wireframe', since_shot_id: base.shot_id }, SESSION)).structuredContent;
    assert.deepEqual(old.delta, { base: base.shot_id, count: 2 });
    assert.deepEqual(old.nodes.map(n => n.id), [2]);
    assert.notEqual(old.shot_id, base.shot_id);
    tree.identity = 'two';
    assert.equal((await exec('desktop_click', { shot_id: old.shot_id, element_id: 2 }, SESSION)).structuredContent.code, 'element-changed');
    assert.equal(fx.helper.events.filter(e => e.type === 'pointer').length, 3);
  } finally { fx.cleanup(); }
});

test('a wireframe that spans pause and resume is discarded, unavailable geometry falls back only in auto', async () => {
  const fx = env({ platform: 'linux' });
  try {
    await fx.grant({ wireframe: true });
    fx.service.wireframe = async () => null;
    await assert.rejects(fx.agent.capture('chat-1', { mode: 'wireframe' }), { code: 'wireframe-unavailable' });
    assert.equal(fx.files().length, 0);
    assert.ok((await fx.agent.capture('chat-1', { mode: 'auto' })).path);
    const started = Promise.withResolvers();
    const result = Promise.withResolvers();
    fx.service.wireframe = () => { started.resolve(); return result.promise; };
    const pending = fx.agent.capture('chat-1', { mode: 'wireframe' });
    await started.promise;
    await fx.agent.pause({ ownerSessionId: OWNER });
    await fx.agent.resume({ ownerSessionId: OWNER });
    result.resolve({ nodes: [{ name: 'Sample' }] });
    await assert.rejects(pending, { code: 'screenshot-required' });
  } finally { fx.cleanup(); }
});

test('image delta chains crops, preserves pixel mapping and rejects stale or partial bases', async () => {
  const fx = env();
  try {
    await fx.grant();
    const { default: sharp } = await import('sharp');
    const blank = () => sharp({ create: { width: 800, height: 480, channels: 3, background: 'white' } });
    const first = await blank().jpeg().toBuffer();
    let jpeg = first;
    fx.helper.handlers.frame = () => ({ ok: true, jpeg: jpeg.toString('base64') });
    const exec = createDesktopToolExecutor(depsFor(fx));
    const capture = async args => (await exec('desktop_screenshot', args, SESSION)).structuredContent;
    const base = await capture({});
    const same = await capture({ since_shot_id: base.shot_id });
    assert.equal(same.unchanged, true);
    assert.equal(same.shot_id, base.shot_id);
    assert.equal(same.path, undefined);
    jpeg = await blank().composite([{ input: { create: { width: 32, height: 32, channels: 3, background: 'black' } },
      left: 400, top: 240 }]).jpeg().toBuffer();
    const diff = await capture({ since_shot_id: same.shot_id });
    assert.ok(diff.width < 120 && diff.height < 120);
    assert.ok(diff.region[0] < 0.5 && diff.region[1] < 0.5);
    await exec('desktop_click', { shot_id: diff.shot_id, x: 0, y: 0 }, SESSION);
    const point = fx.helper.events.find(e => e.type === 'pointer');
    assert.deepEqual([point.x, point.y], diff.region.slice(0, 2));
    await assert.rejects(fx.agent.capture('chat-1', { since: base.shot_id }), { code: 'screenshot-required' });
    assert.equal((await capture({ since_shot_id: diff.shot_id })).unchanged, true);
    jpeg = first;
    assert.deepEqual((await capture({ since_shot_id: diff.shot_id })).region, diff.region);
    const part = await capture({ region: [0, 0, 0.5, 1] });
    await assert.rejects(fx.agent.capture('chat-1', { since: part.shot_id }), { code: 'screenshot-required' });
    await assert.rejects(fx.agent.capture('chat-1', { ocr: true }), { code: 'wireframe-disabled' });
  } finally { fx.cleanup(); }
});

test('local OCR only sees the returned crop and degrades when Tesseract is absent', async () => {
  const fx = env({ platform: 'linux' });
  try {
    await fx.grant({ wireframe: true });
    const { default: sharp } = await import('sharp');
    const jpeg = await sharp(Buffer.from('<svg width="960" height="120"><rect width="100%" height="100%" fill="white"/><text x="20" y="82" font-size="54">HIDDEN</text><text x="500" y="82" font-size="54">SAVE FILE</text></svg>')).jpeg().toBuffer();
    fx.helper.handlers.frame = () => ({ ok: true, jpeg: jpeg.toString('base64') });
    const exec = createDesktopToolExecutor(depsFor(fx));
    const shot = (await exec('desktop_screenshot', { region: [0.5, 0, 0.5, 1], ocr: true }, SESSION)).structuredContent;
    assert.ok(shot.path);
    if (!shot.ocr.unavailable) {
      assert.ok(shot.ocr.words.some(word => word.text === 'SAVE'));
      assert.ok(shot.ocr.words.every(word => word.text !== 'HIDDEN' && word.rect[0] < shot.width));
    }
  } finally { fx.cleanup(); }
});

test('desktop status warns only on unconfirmed relock', async () => {
  const fx = env();
  try {
    const exec = createDesktopToolExecutor(depsFor(fx));
    const state = fx.agent.state;
    for (const locked of [false, true, undefined]) {
      fx.agent.state = chatId => ({ ...state(chatId), lastRequest: { outcome: 'error', locked } });
      const { structuredContent } = await exec('desktop_status', {}, SESSION);
      assert.equal(structuredContent.warning, locked === false ? 'desktop-relock-unconfirmed' : undefined);
      assert.equal(structuredContent.last_request.locked, locked);
    }
  } finally { fx.cleanup(); }
});
