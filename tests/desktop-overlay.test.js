import './helpers/isolated-data-dir.js';
/** Agent markers on the real screen: what they are told, how actions wait for them, and that they are optional. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createDesktopService } from '../lib/desktop/service.js';
import { launchDesktopOverlay, overlayCommand, OVERLAY_TRAVEL_MS } from '../lib/desktop/overlay.js';
import { createDesktopAgent } from '../lib/desktop/agent-session.js';
import { mockHelper, tick } from './helpers/desktop-agent-fixture.js';

const quiet = { warn() {}, info() {} };

function fakeChild() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
  let raw = '';
  child.stdin.on('data', (chunk) => { raw += chunk; });
  return { child, sent: () => raw.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) };
}

test('commands carry positions and names but never typed text or keys', () => {
  const texts = { click: 'Click', double: 'Double', type: 'Typing', key: 'Key', drag: 'Drag' };
  assert.deepEqual(overlayCommand({ op: 'click', x: 0.5, y: 0.25, name: 'Save', box: [0.4, 0.2, 0.2, 0.1] }, texts),
    { t: 'act', x: 0.5, y: 0.25, label: 'Click: Save', ms: OVERLAY_TRAVEL_MS, press: true, box: [0.4, 0.2, 0.2, 0.1] });
  assert.equal(overlayCommand({ op: 'click', x: 0, y: 0, double: true }, texts).label, 'Double');
  assert.deepEqual(overlayCommand({ op: 'type', text: 'secret' }, texts), { t: 'note', label: 'Typing' });
  assert.deepEqual(overlayCommand({ op: 'key', key: 65 }, texts), { t: 'note', label: 'Key' });
  assert.equal(overlayCommand({ op: 'drag', x: 0, y: 0, x2: 1, y2: 0.5 }, texts).x2, 1);
});

test('actions wait only for a confirmed overlay, Stop is passed on, a dead process is ignored', async () => {
  const { child, sent } = fakeChild();
  let stops = 0;
  const overlay = launchDesktopOverlay({ area: [0, 0, 100, 100], onStop: () => { stops += 1; }, log: quiet, spawnImpl: () => child, language: 'pl' });
  assert.equal(overlay.act({ op: 'click', x: 0, y: 0 }), 0);
  child.stdout.write('{"ev":"re');
  child.stdout.write('ady"}\nnot json\n');
  await tick();
  assert.equal(overlay.act({ op: 'click', x: 0, y: 0 }), OVERLAY_TRAVEL_MS);
  assert.equal(overlay.act({ op: 'type', text: 'x' }), 0);
  overlay.paused(true);
  child.stdout.write('{"ev":"stop"}\n');
  await tick();
  assert.equal(stops, 1);
  assert.deepEqual(sent().map((row) => row.t || row.title), ['Agent Cretli steruje', 'act', 'note', 'state']);
  child.emit('exit', 1);
  assert.equal(overlay.act({ op: 'click', x: 0, y: 0 }), 0);
  overlay.close();
});

async function session(t, { area = [0, 0, 1920, 1080], lead = 40, start } = {}) {
  const helper = mockHelper();
  helper.handlers['wireframe-area'] = async () => ({ ok: true, area });
  const calls = [];
  let options;
  const overlay = start || ((value) => {
    options = value;
    return { act: (action) => { calls.push(action); return lead; }, paused: (value) => calls.push(value), close: () => calls.push('close') };
  });
  const service = createDesktopService({ enabled: true, supported: true, platform: 'linux', launch: () => helper, linux: { overlay }, helperPingMs: 1e9, log: quiet });
  const agent = createDesktopAgent({ service, policy: () => true, isOwnerActive: () => true, lockGraceMs: 1,
    shots: { put: () => ({ id: 's1', path: '/x' }), get: () => ({}), purgeConsent() {}, purgeAll() {} } });
  // The session only uses unref'd timers; without this the process may end while a test still waits for one.
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => { agent.dispose(); service.dispose(); clearInterval(keepAlive); });
  const card = agent.request({ chatId: 'chat-1', workspaceKey: '/w', origin: 'interactive-chat' });
  const answered = await agent.resolve(card.id, { decision: 'grant', level: 'control', minutes: 5, actions: 50 }, { chatId: 'chat-1', ownerSessionId: 'o' });
  assert.equal(answered.ok, true);
  await tick();
  return { helper, service, agent, calls, options: () => options };
}

test('the marker comes before the input, and a stop during its travel cancels the input', async (t) => {
  const s = await session(t);
  assert.deepEqual(s.options().area, [0, 0, 1920, 1080]);
  assert.equal(s.options().view, false);
  const before = s.helper.events.filter((e) => e.type === 'key').length;
  s.agent.state();
  await s.agent.screenshot('chat-1');
  await s.agent.perform('chat-1', { op: 'key', key: 65, modifiers: [] });
  assert.equal(s.calls[0].op, 'key');
  assert.equal('key' in s.calls[0], false);
  const sent = s.helper.events.filter((e) => e.type === 'key').length;
  assert.ok(sent > before);
  const late = s.agent.perform('chat-1', { op: 'key', key: 66, modifiers: [] });
  await tick();
  s.options().onStop();
  await assert.rejects(late);
  assert.equal(s.helper.events.filter((e) => e.type === 'key').length, sent);
  assert.equal(s.agent.state().active, false);
  assert.ok(s.calls.includes('close'));
});

test('a pause turns the markers yellow and a resume green again', async (t) => {
  const s = await session(t);
  await s.agent.pause({ ownerSessionId: 'o' });
  await tick();
  await s.agent.resume({ ownerSessionId: 'o' });
  assert.deepEqual(s.calls.filter((call) => typeof call === 'boolean'), [true, false]);
});

test('no known position or a failing overlay leaves the session working', async (t) => {
  for (const options of [{ area: null }, { start: () => { throw new Error('no display'); } }]) {
    const s = await session(t, options);
    assert.equal(s.agent.state().active, true);
    assert.deepEqual(s.calls, []);
    await s.agent.endGrant('stopped');
    await s.agent.whenUnlocked();
  }
});
