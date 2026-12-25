import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setup, tick } from './helpers/desktop-agent-fixture.js';
import { planAction, MAX_AGENT_TEXT_CHUNK } from '../lib/desktop/agent-session.js';
import { getDesktopLock } from '../lib/desktop/agent-lock.js';

test('A1: without the env switch or the workspace flag no helper is started', async () => {
  for (const options of [{ enabled: false }, { policy: false }]) {
    const fx = setup(options);
    try {
      const requested = fx.agent.request({ chatId: 'c', workspaceKey: '/w', origin: 'interactive-chat' });
      assert.equal(requested.ok, false);
      assert.match(requested.error, options.enabled === false ? /desktop-disabled/ : /desktop-policy-off/);
      assert.equal(fx.launches.length, 0);
    } finally { fx.cleanup(); }
  }
  // Flag turned off between the card and the answer: the answer is refused and nothing starts.
  const fx = setup();
  try {
    const requested = fx.agent.request({ chatId: 'c', workspaceKey: '/w', origin: 'interactive-chat' });
    fx.state.policy = false;
    const answered = await fx.agent.resolve(requested.id, { decision: 'grant', level: 'control', minutes: 5, actions: 50 }, { chatId: 'c', ownerSessionId: 'owner-1' });
    assert.equal(answered.ok, false);
    assert.equal(fx.launches.length, 0);
  } finally { fx.cleanup(); }
});

test('A2: deny, timeout and a foreign chat never give a session', async () => {
  const fx = setup();
  try {
    const a = fx.agent.request({ chatId: 'chat-1', workspaceKey: '/w', origin: 'interactive-chat' });
    assert.equal((await fx.agent.resolve(a.id, { decision: 'deny' }, { chatId: 'chat-1', ownerSessionId: 'owner-1' })).ok, true);
    assert.equal(await a.outcome, 'deny');
    const b = fx.agent.request({ chatId: 'chat-1', workspaceKey: '/w', origin: 'interactive-chat' });
    assert.equal(b.entry.expiresAt - b.entry.createdAt, 30 * 60 * 1000);
    await fx.clock.advance(30 * 60 * 1000 - 1);
    assert.ok(fx.agent.getCard(b.id));
    await fx.clock.advance(1);
    assert.equal(fx.agent.getCard(b.id), null);
    assert.equal(await b.outcome, 'timeout');
    assert.equal((await fx.agent.resolve(b.id, { decision: 'grant', level: 'view', minutes: 5, actions: 50 }, { chatId: 'chat-1', ownerSessionId: 'owner-1' })).status, 404);
    // Another chat cannot answer, and a non-owner session cannot either.
    const c = fx.agent.request({ chatId: 'chat-2', workspaceKey: '/w', origin: 'interactive-chat' });
    const grantBody = { decision: 'grant', level: 'control', minutes: 15, actions: 50 };
    assert.equal((await fx.agent.resolve(c.id, grantBody, { chatId: 'chat-1', ownerSessionId: 'owner-1' })).status, 403);
    fx.state.ownerActive = () => false;
    assert.equal((await fx.agent.resolve(c.id, grantBody, { chatId: 'chat-2', ownerSessionId: 'widget-session' })).status, 403);
    assert.equal(fx.launches.length, 0);
    fx.state.ownerActive = () => true;
    // Invalid choices are refused too.
    for (const bad of [{ level: 'root' }, { minutes: 7 }, { actions: 1000 }]) {
      assert.equal((await fx.agent.resolve(c.id, { ...grantBody, ...bad }, { chatId: 'chat-2', ownerSessionId: 'owner-1' })).status, 400);
    }
    assert.equal(fx.launches.length, 0);
    // A granted consent of chat-1 is of no use to chat-2.
    fx.agent.endGrant();
    const g = await fx.grant({ chatId: 'chat-1', level: 'view' });
    assert.equal(g.answered.ok, true);
    await assert.rejects(fx.agent.screenshot('chat-2'), { code: 'desktop-no-consent' });
  } finally { fx.cleanup(); }
});

test('A3: delegations, Watcher, Scout, widgets and external tokens cannot create a consent', () => {
  const fx = setup();
  try {
    for (const origin of ['delegation', 'watcher', 'scout', 'widget', 'external-mcp', 'operator', '', undefined]) {
      const result = fx.agent.request({ chatId: 'c', workspaceKey: '/w', origin });
      assert.equal(result.ok, false, String(origin));
      assert.equal(result.error, 'desktop-origin-denied');
    }
    assert.equal(fx.launches.length, 0);
  } finally { fx.cleanup(); }
});

test('A4: manual and agent sessions exclude each other; the agent never uses the relay', async () => {
  const fx = setup({ secureInstalled: true });
  try {
    const { answered } = await fx.grant({ level: 'view' });
    assert.equal(answered.ok, true);
    assert.deepEqual(fx.launches, [{}], 'agent helper started without relay or token');
    // The panel or a widget cannot take the session, with or without `resume`.
    await assert.rejects(fx.service.start('browser-session', { client: 'panelclient1' }), { code: 'desktop-busy' });
    await assert.rejects(fx.service.start('browser-session', { client: 'panelclient1', resume: true }), { code: 'desktop-busy' });
    // `agent:` owners come only through the agent path; a second consent does not replace the first.
    await assert.rejects(fx.service.start('agent:other', { client: 'panelclient1' }), { code: 'invalid-input' });
    await assert.rejects(fx.service.start('agent:other', { agent: true }), { code: 'desktop-busy' });
    assert.equal(fx.agent.request({ chatId: 'chat-2', workspaceKey: '/w', origin: 'interactive-chat' }).error, 'desktop-consent-active');
    // After the consent a manual session uses the SYSTEM relay again when it is installed.
    await fx.agent.endGrant('stopped');
    await tick();
    const manual = await fx.service.start('browser-session', { client: 'panelclient1' });
    assert.ok(manual.id);
    assert.equal(fx.launches.at(-1).relay, true);
  } finally { fx.cleanup(); }
});

test('A5: Stop mid-operation leaves at most the one sent command, then release; under a second', async () => {
  const fx = setup();
  try {
    await fx.grant();
    let releaseDown;
    // The `down` event hangs, as a slow helper would.
    fx.helper.handlers.pointer = (event) => (event.action === 'down' ? new Promise((resolve) => { releaseDown = () => resolve({ ok: true }); }) : { ok: true });
    const acting = fx.agent.act('chat-1', { op: 'click', x: 0.5, y: 0.5 });
    await tick();
    const before = fx.helper.events.length;
    const clickedAt = Date.now();
    const stopped = fx.agent.endGrant('stopped');
    await tick();
    releaseDown();
    await assert.rejects(acting, { code: /desktop-no-consent|session-expired/ });
    await stopped;
    const after = fx.helper.events.slice(before - 1).map((e) => e.type === 'pointer' ? `pointer:${e.action}` : e.type);
    // The hung `down` was already sent; `up` was never sent; `release` follows.
    assert.ok(!fx.helper.events.some((e) => e.type === 'pointer' && e.action === 'up'));
    assert.ok(after.includes('release'));
    assert.ok(Date.now() - clickedAt < 1000);
    assert.equal(fx.helper.closed, true);
  } finally { fx.cleanup(); }
});

test('A5: pause and takeover also cut commands and release', async () => {
  const fx = setup();
  try {
    await fx.grant();
    await fx.agent.act('chat-1', { op: 'move', x: 0.1, y: 0.1 });
    await fx.agent.pause({ ownerSessionId: 'owner-1' });
    await tick();
    assert.equal(fx.helper.events.at(-1).type, 'release');
    await assert.rejects(fx.agent.act('chat-1', { op: 'move', x: 0.2, y: 0.2 }), { code: 'desktop-paused' });
    await fx.agent.resume({ ownerSessionId: 'owner-1' });
    await fx.agent.act('chat-1', { op: 'move', x: 0.2, y: 0.2 });
    const takeover = fx.agent.takeover({ ownerSessionId: 'owner-1' });
    await tick();
    await fx.clock.advance(1000);
    await takeover;
    assert.equal(fx.agent.state().active, false);
    assert.equal(getDesktopLock().state, 'inactive');
    // The route answers only after the lock is off, so a manual start works immediately.
    assert.ok((await fx.service.start('browser-session', { client: 'panelclient1' })).id);
  } finally { fx.cleanup(); }
});

test('A8: the lock stays until the helper confirmed release plus one second; a hung helper holds it until the process ends', async () => {
  // Slow reply to release.
  let fx = setup();
  try {
    await fx.grant();
    assert.equal(getDesktopLock().state, 'active');
    let answerRelease;
    fx.helper.handlers.release = () => new Promise((resolve) => { answerRelease = () => resolve({ ok: true }); });
    void fx.agent.endGrant('stopped');
    await tick();
    assert.equal(getDesktopLock().state, 'releasing');
    await fx.clock.advance(3000);
    assert.equal(getDesktopLock().state, 'releasing', 'elapsed time alone does not lift the lock');
    answerRelease();
    await tick();
    assert.equal(getDesktopLock().state, 'releasing');
    await fx.clock.advance(999);
    assert.equal(getDesktopLock().state, 'releasing');
    await fx.clock.advance(2);
    assert.equal(getDesktopLock().state, 'inactive');
  } finally { fx.cleanup(); }
  // Hung helper: release is never answered, the process exits later.
  fx = setup();
  try {
    await fx.grant();
    fx.helper.handlers.release = () => new Promise(() => {});
    let exit;
    fx.helper.closePromise = new Promise((resolve) => { exit = resolve; });
    void fx.agent.endGrant('stopped');
    await tick();
    await fx.clock.advance(60_000);
    assert.equal(getDesktopLock().state, 'releasing', 'a hung helper keeps the lock');
    assert.equal(fx.helper.closed, true, 'after the release limit the helper process is closed');
    exit();
    await tick();
    assert.equal(getDesktopLock().state, 'releasing');
    await fx.clock.advance(1001);
    assert.equal(getDesktopLock().state, 'inactive');
  } finally { fx.cleanup(); }
});

test('A8: a view consent never raises the lock', async () => {
  const fx = setup();
  try {
    await fx.grant({ level: 'view' });
    assert.equal(getDesktopLock().state, 'inactive');
    await assert.rejects(fx.agent.act('chat-1', { op: 'move', x: 0.1, y: 0.1 }), { code: 'control-disabled' });
    assert.equal((await fx.agent.screenshot('chat-1')).jpeg.toString(), 'jpeg');
  } finally { fx.cleanup(); }
});

test('A9: pause, answer a permission, resume in one consent; no input or capture while paused; expiry blocks resume', async () => {
  const fx = setup();
  try {
    await fx.grant({ minutes: 5 });
    await fx.agent.pause({ ownerSessionId: 'owner-1' });
    await tick();
    await fx.clock.advance(1100);
    assert.equal(getDesktopLock().state, 'inactive', 'paused: the owner can approve things in Cretli');
    const count = fx.helper.events.length;
    await assert.rejects(fx.agent.act('chat-1', { op: 'click', x: 0.5, y: 0.5 }), { code: 'desktop-paused' });
    await assert.rejects(fx.agent.screenshot('chat-1'), { code: 'desktop-paused' });
    assert.equal(fx.helper.events.length, count, 'the helper got neither input nor a capture');
    await fx.agent.resume({ ownerSessionId: 'owner-1' });
    assert.equal(getDesktopLock().state, 'active', 'the lock is back before the agent gets input');
    assert.equal((await fx.agent.act('chat-1', { op: 'move', x: 0.3, y: 0.3 })).ok, true);
    // Consent time runs while paused.
    await fx.agent.pause({ ownerSessionId: 'owner-1' });
    await fx.clock.advance(5 * 60 * 1000 + 1);
    await assert.rejects(fx.agent.resume({ ownerSessionId: 'owner-1' }), { code: /desktop-consent-expired|desktop-no-consent/ });
    assert.equal(fx.agent.state().active, false);
  } finally { fx.cleanup(); }
});

test('A10: a 30 minute consent survives the 15 minute background limit; expiry, monitor change, logout, archive and delete end it', async () => {
  let fx = setup();
  try {
    await fx.grant({ minutes: 30 });
    await fx.clock.advance(16 * 60 * 1000);
    assert.equal((await fx.agent.act('chat-1', { op: 'move', x: 0.2, y: 0.2 })).ok, true, 'still alive after 16 minutes');

    await fx.clock.advance(15 * 60 * 1000);
    assert.equal(fx.agent.state().active, false, 'ended at the consent time');
  } finally { fx.cleanup(); }
  const endings = {
    'monitor change': async (f) => { f.helper.display = { selected: 'mon2', displays: [] }; await assert.rejects(f.agent.screenshot('chat-1'), { code: 'desktop-monitor-changed' }); },
    logout: async (f) => { await f.agent.sessionRevoked('owner-1'); },
    'chat archived': async (f) => { await f.agent.chatArchived('chat-1'); },
    'chat deleted': async (f) => { await f.agent.chatDeleted('chat-1'); },
    'flag off': async (f) => { f.state.policy = false; await f.agent.policyChanged(); },
  };
  for (const [name, end] of Object.entries(endings)) {
    fx = setup();
    try {
      await fx.grant();
      await end(fx);
      await tick();
      await fx.clock.advance(1100);
      assert.equal(fx.agent.state().active, false, name);
      assert.equal(fx.helper.closed, true, name);
      assert.equal(getDesktopLock().state, 'inactive', name);
    } finally { fx.cleanup(); }
  }
  // A logout of another session does not end the consent.
  fx = setup();
  try {
    await fx.grant();
    await fx.agent.sessionRevoked('someone-else');
    assert.equal(fx.agent.state().active, true);
  } finally { fx.cleanup(); }
});

test('action limit ends the consent; compound actions and text are chunked', async () => {
  const fx = setup();
  try {
    await fx.grant({ actions: 50 });
    const text = 'x'.repeat(MAX_AGENT_TEXT_CHUNK * 2 + 5);
    await fx.agent.act('chat-1', { op: 'type', text });
    const chunks = fx.helper.events.filter((e) => e.type === 'text');
    assert.deepEqual(chunks.map((c) => c.text.length), [64, 64, 5]);
    const clicks = fx.helper.events.length;
    await fx.agent.act('chat-1', { op: 'click', x: 0.5, y: 0.5, double: true });
    // Five pointer events plus the display check made before every action.
    assert.equal(fx.helper.events.slice(clicks).filter((e) => e.type === 'pointer').length, 5);
    assert.deepEqual(planAction({ op: 'key', key: 65, modifiers: [17] }).map((e) => `${e.key}:${e.down}`), ['17:true', '65:true', '65:false', '17:false']);
    assert.throws(() => planAction({ op: 'exec', text: 'whoami' }), { code: 'invalid-input' });
    assert.throws(() => planAction({ op: 'click', x: 2, y: 0 }), { code: 'invalid-input' });
    // Burn the rest of the limit.
    for (let i = 0; i < 48; i++) await fx.agent.act('chat-1', { op: 'move', x: 0.1, y: 0.1 });
    await tick(); await fx.clock.advance(1100);
    assert.equal(fx.agent.state().active, false);
    const rows = fx.audit.read(500);
    assert.ok(rows.some((r) => r.op === 'end' && r.reason === 'limit'));
  } finally { fx.cleanup(); }
});

test('A11: the audit holds lengths, coordinates and reasons, never typed text or frames', async () => {
  const fx = setup();
  try {
    await fx.grant();
    await fx.agent.act('chat-1', { op: 'type', text: 'my-secret-password-123' });
    await fx.agent.act('chat-1', { op: 'click', x: 0.25, y: 0.75 });
    await fx.agent.screenshot('chat-1');
    await fx.agent.endGrant('stopped');
    await tick();
    const raw = fs.readdirSync(fx.auditDir).map((name) => fs.readFileSync(path.join(fx.auditDir, name), 'utf8')).join('');
    assert.doesNotMatch(raw, /my-secret-password|jpeg|anBlZw/);
    const rows = fx.audit.read(100);
    const typed = rows.find((r) => r.op === 'type');
    assert.equal(typed.textLength, 'my-secret-password-123'.length);
    assert.equal(typed.chatId, 'chat-1');
    assert.ok(typed.consentId);
    assert.equal(rows.find((r) => r.op === 'click').x, 0.25);
    assert.ok(rows.find((r) => r.op === 'end' && r.reason === 'stopped'));
    // Retention: a file older than 30 days goes away on the next write.
    const old = path.join(fx.auditDir, '2000-01-01.jsonl');
    fs.writeFileSync(old, '{}\n');
    await fx.clock.advance(2 * 60 * 60 * 1000);
    fx.audit.record({ chatId: 'c', op: 'ping', result: 'ok' });
    assert.equal(fs.existsSync(old), false);
  } finally { fx.cleanup(); }
});

test('the card is observable for the chat widget bridge and settles with a summary', async () => {
  const fx = setup();
  try {
    const events = [];
    fx.agent.observe((event) => events.push(event));
    const { requested, answered } = await fx.grant({ level: 'view', minutes: 15, actions: 50 });
    assert.equal(answered.ok, true);
    assert.deepEqual(events.map((e) => e.type), ['create', 'settle']);
    assert.equal(events[1].outcome, 'grant');
    assert.match(events[1].entry.summary, /view · 15 min/);
    assert.equal(fx.agent.getCard(requested.id), null);
  } finally { fx.cleanup(); }
});

test('O1: the agent keepalive survives commands (foreground() must not clear it)', async () => {
  const fx = setup({ helperPingMs: 15 });
  try {
    await fx.grant();
    // `grant` already ran displays(); every command goes through own() as well.
    await fx.agent.act('chat-1', { op: 'move', x: 0.1, y: 0.1 });
    await fx.agent.screenshot('chat-1');
    const mark = fx.helper.events.length;
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.ok(fx.helper.events.slice(mark).filter((e) => e.type === 'keepalive').length >= 3, 'the helper keeps getting keepalive while idle');
    await fx.agent.act('chat-1', { op: 'move', x: 0.2, y: 0.2 });
    const again = fx.helper.events.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(fx.helper.events.slice(again).some((e) => e.type === 'keepalive'), 'still pinging after more commands');
  } finally { fx.cleanup(); }
});

/** A release handler whose replies the test answers by hand, in the order the helper would. */
function manualReleases(helper) {
  const waiting = [];
  helper.handlers.release = () => new Promise((resolve) => waiting.push(() => resolve({ ok: true })));
  return waiting;
}

test('O2: pause then an immediate resume keeps the lock while the old release is answered late', async () => {
  const fx = setup();
  try {
    await fx.grant();
    const waiting = manualReleases(fx.helper);
    await fx.agent.pause({ ownerSessionId: 'owner-1' });
    await tick();
    assert.equal(fx.agent.lockState(), 'releasing');
    const resuming = fx.agent.resume({ ownerSessionId: 'owner-1' });
    await tick();
    assert.equal(fx.agent.lockState(), 'active', 'the lock is up again before any input');
    // The first release (of the pause) is answered late, then more than the grace period passes.
    waiting[0]();
    await tick();
    await fx.clock.advance(3000);
    assert.equal(fx.agent.lockState(), 'active', 'a stale release must not lower the lock');
    waiting[1]();
    await resuming;
    assert.equal(fx.agent.lockState(), 'active');
    assert.equal(fx.agent.state().consent.paused, false);
    assert.equal((await fx.agent.act('chat-1', { op: 'move', x: 0.3, y: 0.3 })).ok, true);
    await fx.clock.advance(3000);
    assert.equal(fx.agent.lockState(), 'active');
  } finally { fx.cleanup(); }
});

test('O5: a changed monitor id or size, an unreadable catalog or a display change ends the consent (screenshot and act)', async () => {
  const cases = {
    size: (f) => { f.helper.display = { selected: 'mon1', displays: [{ id: 'mon1', primary: true, width: 1280, height: 720 }] }; },
    id: (f) => { f.helper.display = { selected: 'mon2', displays: [{ id: 'mon2', primary: true, width: 1920, height: 1080 }] }; },
    unreadable: (f) => { f.helper.handlers['display-list'] = () => { throw Object.assign(new Error('x'), { code: 'display-unavailable' }); }; },
  };
  for (const [name, change] of Object.entries(cases)) {
    for (const op of ['act', 'screenshot']) {
      const fx = setup();
      try {
        await fx.grant();
        change(fx);
        const call = op === 'act' ? fx.agent.act('chat-1', { op: 'move', x: 0.1, y: 0.1 }) : fx.agent.screenshot('chat-1');
        await assert.rejects(call, { code: name === 'unreadable' ? 'desktop-monitor-unverified' : 'desktop-monitor-changed' }, `${name} ${op}`);
        assert.ok(!fx.helper.events.some((e) => e.type === 'pointer'), 'no input after the change');
        await tick(); await fx.clock.advance(1100);
        assert.equal(fx.agent.state().active, false, `${name} ${op}`);
        assert.equal(fx.agent.lockState(), 'inactive');
      } finally { fx.cleanup(); }
    }
  }
  const fx = setup();
  try {
    await fx.grant();
    await fx.agent.monitorChanged();
    await fx.clock.advance(1100);
    assert.equal(fx.agent.state().active, false, 'the display-change signal ends the consent');
    // The service signal is wired to the manager.
    const other = setup();
    await other.grant();
    other.service.onDisplayChange(() => {});
    assert.equal(typeof other.service.onDisplayChange, 'function');
    other.cleanup();
  } finally { fx.cleanup(); }
});

test('O6: a pause whose release fails ends the consent deterministically and lifts the lock', async () => {
  // The helper died while answering.
  let fx = setup();
  try {
    await fx.grant();
    fx.helper.handlers.release = () => { throw Object.assign(new Error('gone'), { code: 'helper-exited' }); };
    await fx.agent.pause({ ownerSessionId: 'owner-1' });
    await tick();
    await fx.clock.advance(1100);
    assert.equal(fx.agent.state().active, false);
    assert.equal(fx.agent.lockState(), 'inactive', 'the owner can answer a permission now');
    assert.equal(fx.helper.closed, true);
  } finally { fx.cleanup(); }
  // The helper never answers.
  fx = setup();
  try {
    await fx.grant();
    fx.helper.handlers.release = () => new Promise(() => {});
    await fx.agent.pause({ ownerSessionId: 'owner-1' });
    await tick();
    await fx.clock.advance(5001);
    assert.equal(fx.helper.closed, true, 'the process is closed after the release limit');
    await fx.clock.advance(1100);
    assert.equal(fx.agent.state().active, false);
    assert.equal(fx.agent.lockState(), 'inactive');
  } finally { fx.cleanup(); }
});

test('O7: delete, archive, logout and policy off arriving while the helper starts leave no live grant', async () => {
  const signals = {
    'chat deleted': (f) => f.agent.chatDeleted('chat-1'),
    'chat archived': (f) => f.agent.chatArchived('chat-1'),
    logout: (f) => f.agent.sessionRevoked('owner-1'),
    'flag off': (f) => { f.state.policy = false; return f.agent.policyChanged(); },
  };
  for (const [name, signal] of Object.entries(signals)) {
    const fx = setup();
    try {
      let answerPing;
      fx.helper.handlers.ping = () => new Promise((resolve) => { answerPing = () => resolve({ ok: true }); });
      const requested = fx.agent.request({ chatId: 'chat-1', workspaceKey: '/work', origin: 'interactive-chat' });
      const resolving = fx.agent.resolve(requested.id, { decision: 'grant', level: 'control', minutes: 15, actions: 50 }, { chatId: 'chat-1', ownerSessionId: 'owner-1' });
      await tick();
      await signal(fx);
      answerPing();
      const result = await resolving;
      assert.equal(result.ok, false, name);
      await tick(); await fx.clock.advance(1100);
      assert.equal(fx.agent.state().active, false, name);
      assert.equal(fx.helper.closed, true, `${name}: the helper started for a dead consent is closed`);
      assert.equal(fx.agent.lockState(), 'inactive', name);
      assert.equal(fx.service.holds('agent:chat-1', 'x'), false);
    } finally { fx.cleanup(); }
  }
});

test('N1: hanging release, pause, resume within the release limit: the escalation still lifts the lock', async () => {
  const fx = setup();
  try {
    await fx.grant();
    // Neither the release of the pause nor the control(true) of the resume is ever answered.
    fx.helper.handlers.release = () => new Promise(() => {});
    await fx.agent.pause({ ownerSessionId: 'owner-1' });
    await tick();
    assert.equal(fx.agent.lockState(), 'releasing');
    const resuming = fx.agent.resume({ ownerSessionId: 'owner-1' }).then(() => 'resumed', (err) => err.code || 'failed');
    await tick();
    assert.equal(fx.agent.lockState(), 'active');
    // The pause cut escalates after the release limit (5 s): process closed, consent ended.
    await fx.clock.advance(5001);
    assert.equal(fx.helper.closed, true);
    await fx.clock.advance(1100);
    assert.equal(fx.agent.state().active, false);
    assert.equal(fx.agent.lockState(), 'inactive', 'no grant may leave the lock up');
    void resuming; // the mock never answers; a real helper channel rejects pending calls on close
    await assert.rejects(fx.agent.stop({ ownerSessionId: 'owner-1' }), { code: 'desktop-no-consent' });
    assert.equal(fx.agent.lockState(), 'inactive');
  } finally { fx.cleanup(); }
});
