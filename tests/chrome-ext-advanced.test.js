import assert from 'node:assert/strict';
import test from 'node:test';
import { createAdvancedController } from '../extensions/cretli-chrome/advanced.js';

const event = () => ({ listeners: [], addListener(fn) { this.listeners.push(fn); }, fire(...args) { for (const fn of this.listeners) fn(...args); } });
const tick = () => new Promise((resolve) => setImmediate(resolve));
function fixture({ granted = true, enabled = true } = {}) {
  const calls = [];
  let domain = 'example.com';
  let stopped = 0;
  const chrome = {
    storage: { session: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
    permissions: { contains: async () => granted, onRemoved: event() },
    tabs: { onRemoved: event(), onUpdated: event() },
    debugger: { attach: async (target) => calls.push(['attach', target.tabId]), detach: async (target) => calls.push(['detach', target.tabId]),
      sendCommand: async (target, method, params) => { calls.push([method, target.tabId, params]); return {}; }, onEvent: event(), onDetach: event() },
  };
  const controller = createAdvancedController({ chromeApi: chrome, advancedAllowed: async () => enabled, validate: async (tabId, interact) => {
    calls.push(['validate', tabId, interact]);
    return tabId === 7 ? { tabId, domain, documentId: 'doc-1' } : { error: { ok: false, error: { code: 'E_NO_TAB' } } };
  }, inDocument: async () => [{ result: { entries: [{ level: 'log', text: 'observed' }] } }], onUserDetach: () => { stopped++; } });
  return { calls, chrome, controller, moveDomain: (value) => { domain = value; }, stopped: () => stopped };
}

test('mobile needs an agent tab and debugger permission, never requests permissions', async () => {
  const f = fixture({ granted: false });
  assert.equal((await f.controller.emulate({ tabId: 7, preset: 'phone' })).error, 'E_OPTIONAL_PERMISSION');
  assert.equal((await f.controller.emulate({ tabId: 8, preset: 'phone' })).error, 'E_NO_TAB');
  assert.ok(!f.calls.some(([name]) => name === 'attach'));
});

test('emulation applies viewport, touch and user agent; reset detaches; cross-host navigation tears down', async () => {
  const f = fixture();
  assert.equal((await f.controller.emulate({ tabId: 7, preset: 'phone' })).width, 390);
  assert.equal(f.controller.busy(), true);
  assert.ok(f.calls.some(([name, , args]) => name === 'Emulation.setTouchEmulationEnabled' && args.enabled === true));
  assert.equal((await f.controller.emulate({ tabId: 7, preset: 'desktop' })).enabled, false);
  assert.equal(f.controller.busy(), false);
  await f.controller.emulate({ tabId: 7, preset: 'tablet' });
  f.moveDomain('other.example.com');
  f.chrome.tabs.onUpdated.fire(7, { url: 'https://other.example.com' });
  await tick();
  assert.equal(f.controller.busy(), false);
  assert.equal(f.calls.filter(([name]) => name === 'detach').length, 2);
});

test('diagnostic session leaves command channel free and belongs to its chat', async () => {
  const f = fixture();
  const started = await f.controller.session({ action: 'start', kind: 'diagnostics', channels: ['console'], duration_ms: 10000, tabId: 7, chatId: 'chat-a' });
  assert.equal(started.state, 'recording');
  assert.equal((await f.controller.session({ action: 'stop', kind: 'diagnostics', session_id: started.session_id, tabId: 7, chatId: 'chat-b' })).error, 'E_NO_SESSION');
  const done = await f.controller.session({ action: 'stop', kind: 'diagnostics', session_id: started.session_id, tabId: 7, chatId: 'chat-a' });
  assert.equal(done.console.entries[0].text, 'observed');
  assert.equal(done.state, 'ready');
  await f.controller.cancelAll();
});

test('user debugger cancellation stops the agent; revoked permissions cancel all sessions', async () => {
  const f = fixture();
  await f.controller.emulate({ tabId: 7, preset: 'phone' });
  f.chrome.debugger.onDetach.fire({ tabId: 7 }, 'canceled_by_user');
  await tick();
  assert.equal(f.stopped(), 1);
  const started = await f.controller.session({ action: 'start', kind: 'diagnostics', channels: ['console'], duration_ms: 10000, tabId: 7, chatId: 'chat-a' });
  f.chrome.permissions.onRemoved.fire({ permissions: ['webRequest'] });
  await tick();
  assert.equal((await f.controller.session({ action: 'status', kind: 'diagnostics', session_id: started.session_id, tabId: 7, chatId: 'chat-a' })).error, 'E_NO_SESSION');
  assert.equal(f.controller.busy(), false);
});


test('advanced features remain disabled until the human opts in', async () => {
  const f = fixture({ enabled: false });
  assert.equal((await f.controller.emulate({ tabId: 7, preset: 'phone' })).error, 'E_ADVANCED_DISABLED');
  assert.ok(!f.calls.some(([name]) => name === 'attach'));
});

test('background diagnostics are cancelled when their tab leaves the approved host', async () => {
  const f = fixture();
  const started = await f.controller.session({ action: 'start', kind: 'diagnostics', channels: ['console'], duration_ms: 10000, tabId: 7, chatId: 'chat-a' });
  f.moveDomain('other.example.com');
  f.chrome.tabs.onUpdated.fire(7, { url: 'https://other.example.com' });
  await tick();
  const result = await f.controller.session({ action: 'status', kind: 'diagnostics', session_id: started.session_id, tabId: 7, chatId: 'chat-a' });
  assert.equal(result.error, 'E_DOMAIN_NOT_ALLOWED');
  await f.controller.cancelAll();
});

function traceFixture() {
  const f = fixture();
  f.chrome.debugger.sendCommand = async (target, method, params) => {
    f.calls.push([method, target.tabId, params]);
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } };
    if (method === 'Tracing.end') f.chrome.debugger.onEvent.fire({ tabId: 7 }, 'Tracing.tracingComplete', {});
    return {};
  };
  f.start = () => f.controller.session({ action: 'start', kind: 'performance', tabId: 7, chatId: 'chat-a', duration_ms: 10000 });
  f.act = (id, action, chatId = 'chat-a') => f.controller.session({ action, kind: 'performance', tabId: 7, chatId, session_id: id });
  f.emit = (events) => f.chrome.debugger.onEvent.fire({ tabId: 7 }, 'Tracing.dataCollected', { value: events });
  return f;
}

test('CPU trace selects its main renderer and linked profiler chunks, rejecting other threads and processes', async () => {
  const f = traceFixture();
  try {
    const started = await f.start();
    assert.equal(started.state, 'recording');
    assert.equal((await f.start()).error, 'E_BUSY');
    assert.equal((await f.act(started.session_id, 'stop', 'other-chat')).error, 'E_NO_SESSION');
    const main = { pid: 10, tid: 11, ts: 100 };
    f.emit([
      { ...main, name: 'thread_name', args: { name: 'CrRendererMain' } },
      { ...main, name: 'FunctionCall', args: { data: { frame: 'main-frame' } } },
      { ...main, name: 'Profile', id: 'profile-1', args: { data: { startTime: 100 } } },
      { ...main, tid: 12, name: 'ProfileChunk', id: 'profile-1', args: { data: { cpuProfile: { samples: [1, 2] } } } },
      { ...main, tid: 12, name: 'ProfileChunk', id: 'other-worker', args: { secret: 'excluded worker' } },
      { ...main, name: 'FunctionCall', args: { data: { frame: 'other-frame' }, secret: 'excluded frame' } },
      { ...main, pid: 99, name: 'FunctionCall', args: { secret: 'excluded process' } },
    ]);
    const stopped = await f.act(started.session_id, 'stop');
    assert.equal(stopped.state, 'ready');
    assert.equal(stopped.cpu_samples, 2);
    const json = new TextDecoder().decode(stopped.file.bytes);
    assert.equal(stopped.file.mime, 'application/json');
    assert.ok(!json.includes('excluded'));
    assert.equal(JSON.parse(json).traceEvents.filter((e) => e.name === 'ProfileChunk').length, 1);
    assert.equal((await f.act(started.session_id, 'stop')).error, 'E_NO_SESSION');
    assert.equal(f.controller.busy(), false);
  } finally { await f.controller.cancelAll(); }
});

test('cancelled CPU trace ends Chrome tracing and discards all output', async () => {
  const f = traceFixture();
  const started = await f.start();
  assert.equal((await f.act(started.session_id, 'cancel')).state, 'cancelled');
  assert.equal(f.calls.filter(([method]) => method === 'Tracing.end').length, 1);
  assert.equal((await f.act(started.session_id, 'stop')).error, 'E_NO_SESSION');
  assert.equal(f.controller.busy(), false);
});

test('CPU capture rejects a trace beyond its event bound and ends tracing', async () => {
  const f = traceFixture();
  const started = await f.start();
  f.emit(Array.from({ length: 200001 }, () => ({ name: 'x' })));
  await tick();
  assert.equal((await f.act(started.session_id, 'status')).error, 'E_LIMIT');
  assert.equal(f.calls.filter(([method]) => method === 'Tracing.end').length, 1);
  assert.equal(f.controller.busy(), false);
});
