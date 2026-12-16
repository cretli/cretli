// User "Stop agent" in the Cretli Chrome extension: worker stop state in
// chrome.storage.session, E_STOPPED_BY_USER, popup-only resume, stop vs kill switch,
// the agent cursor before actions and its removal during capture_tab, and the
// trusted-only Escape listener of the content script.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import * as domains from '../extensions/cretli-chrome/domains.js';
import * as lifecycle from '../extensions/cretli-chrome/lifecycle.js';
import * as messaging from '../extensions/cretli-chrome/messaging.js';
import * as updates from '../extensions/cretli-chrome/updates.js';
import { fetchDocument } from '../extensions/cretli-chrome/fetch-document.js';
import { AGENT_TABS_STORAGE_KEY, createAgentTabRegistry } from '../extensions/cretli-chrome/agent-tabs.js';
import { AGENT_CURSOR_LABELS, AGENT_CURSOR_MOVE_MS, paintAgentCursor } from '../extensions/cretli-chrome/agent-cursor.js';

const workerSource = fs.readFileSync(new URL('../extensions/cretli-chrome/service-worker.js', import.meta.url), 'utf8')
  .replace(/^import .*;\n/gm, '');
const contentSource = fs.readFileSync(new URL('../extensions/cretli-chrome/content-script.js', import.meta.url), 'utf8');
const tick = () => new Promise((resolve) => setImmediate(resolve));
const EXT_ID = 'a'.repeat(32);
const POPUP_URL = `chrome-extension://${EXT_ID}/popup.html`;
const POPUP = { id: EXT_ID, url: POPUP_URL };
const AGENT_TAB = { id: EXT_ID, tab: { id: 1 }, frameId: 0, url: 'https://shop.example.com/' };

function createWorld({ sessionData = {}, localData = { installId: 'inst-1', token: 'tok-1' } } = {}) {
  const calls = [];
  let gate = null;
  const world = {
    sessionData, localData, calls,
    /** Optional storage fault hooks: (keysOrValues) => void | Promise (may throw). */
    hooks: {},
    /** The next page action (`__cretliExt[method]`) waits until released. */
    holdNextAction() {
      let release;
      let reached;
      const entered = new Promise((resolve) => { reached = resolve; });
      gate = { wait: new Promise((resolve) => { release = resolve; }), reached };
      return { entered, release: () => release() };
    },
  };
  world.spawn = async ({ serverStopped = false } = {}) => {
    const sent = [];
    let socket;
    let onRuntime = [];
    class Socket {
      static OPEN = 1;
      readyState = 1;
      constructor() { socket = this; }
      send(payload) { sent.push(JSON.parse(payload)); }
      close() { this.readyState = 3; }
    }
    const tabs = new Map([[1, { id: 1, windowId: 1, url: 'https://shop.example.com/', title: 'Shop', active: true, status: 'complete' }]]);
    const chrome = {
      storage: {
        local: {
          get: async (keys) => { await world.hooks.localGet?.(keys); return typeof keys === 'string' ? { [keys]: localData[keys] } : { ...localData }; },
          set: async (values) => { await world.hooks.localSet?.(values); Object.assign(localData, values); },
          remove: async (keys) => { await world.hooks.localRemove?.(keys); for (const key of [keys].flat()) delete localData[key]; },
        },
        session: {
          get: async (key) => (typeof key === 'string'
            ? (key in sessionData ? { [key]: structuredClone(sessionData[key]) } : {})
            : structuredClone(sessionData)),
          set: async (values) => { await world.hooks.sessionSet?.(values); for (const [k, v] of Object.entries(values)) sessionData[k] = structuredClone(v); },
          remove: async (keys) => { await world.hooks.sessionRemove?.(keys); for (const key of [keys].flat()) delete sessionData[key]; },
        },
      },
      permissions: { contains: async () => true, getAll: async () => ({ origins: ['https://shop.example.com/*'] }) },
      tabs: {
        get: async (id) => { if (!tabs.has(id)) throw new Error('no tab'); return { ...tabs.get(id) }; },
        query: async () => [...tabs.values()].filter((tab) => tab.active),
        captureVisibleTab: async () => { calls.push('capture'); return 'data:image/jpeg;base64,/9j/AAE='; },
        onCreated: { addListener() {} }, onRemoved: { addListener() {} }, onReplaced: { addListener() {} },
        onUpdated: { addListener() {}, removeListener() {} }, onActivated: { addListener() {} },
      },
      scripting: {
        executeScript: async (details) => {
          if (details.func?.name === 'readDocumentUrl') return [{ result: tabs.get(details.target.tabId).url, documentId: 'doc-1' }];
          assert.deepEqual([...details.target.documentIds], ['doc-1']);
          if (details.files) { calls.push('inject'); return [{ result: undefined, documentId: 'doc-1' }]; }
          if (details.func === paintAgentCursor) {
            calls.push(`cursor:${details.args[0].action}`);
            if (details.args[0].action === 'show') calls.push(`label:${details.args[0].label}`);
            return [{ result: { shown: details.args[0].action === 'show', moveMs: 0 }, documentId: 'doc-1' }];
          }
          const [first, second] = details.args || [];
          if (typeof first === 'string') {
            calls.push(`action:${first}`);
            if (gate) { const current = gate; gate = null; current.reached(); await current.wait; }
            return [{ result: { clicked: true, ...(second?.selector ? { selector: second.selector } : {}) }, documentId: 'doc-1' }];
          }
          calls.push('probe');
          return [{ result: { rect: { x: 10, y: 20, w: 30, h: 40 } }, documentId: 'doc-1' }];
        },
      },
      runtime: {
        id: EXT_ID,
        getURL: (path) => `chrome-extension://${EXT_ID}/${path}`,
        getManifest: () => ({ version: '0.2.13' }),
        sendMessage: async () => {},
        onMessage: { addListener(fn) { onRuntime.push(fn); } },
        onStartup: { addListener() {} }, onInstalled: { addListener() {} }, reload() {},
      },
      commands: { onCommand: { addListener() {} } },
      alarms: { create() {}, onAlarm: { addListener() {} } },
    };
    vm.runInNewContext(workerSource, {
      ...domains, ...lifecycle, ...updates, ...messaging, fetchDocument, createAgentTabRegistry, chrome,
      createGlowController: () => ({ touch: async () => {}, clear: async () => {} }), GLOW_COLOR: '46, 204, 113', paintGlow() {},
      paintAgentCursor, AGENT_CURSOR_LABELS, AGENT_CURSOR_MOVE_MS,
      WebSocket: Socket, URL, AbortController, DOMException, TextEncoder, Uint8Array, Blob,
      fetch: async () => ({ blob: async () => new Blob(['jpeg'], { type: 'image/jpeg' }) }),
      createImageBitmap: async () => ({ width: 100, height: 50, close() {} }),
      OffscreenCanvas: class { constructor(w, h) { this.width = w; this.height = h; } getContext() { return { drawImage() {} }; } async convertToBlob() { return new Blob([new Uint8Array(4)], { type: 'image/jpeg' }); } },
      btoa: (value) => Buffer.from(value, 'binary').toString('base64'),
      // Only the storage timeout (3000 ms) can be fired, and only when a test asks for it.
      setTimeout: (fn, ms) => (world.fastStorageTimeout && ms === 3000 ? setImmediate(fn) : 0),
      clearTimeout: (handle) => { if (handle && typeof handle === 'object') clearImmediate(handle); },
    });
    await tick();
    await socket.onmessage({ data: JSON.stringify({ type: 'authed', allowed: ['shop.example.com'], interact: ['shop.example.com'], stopped: serverStopped }) });
    for (let i = 0; i < 5; i += 1) await tick();
    let seq = 1;
    const result = async (id) => {
      for (let i = 0; i < 60; i += 1) {
        const reply = sent.find((m) => m.type === 'result' && m.id === id);
        if (reply) return reply;
        await tick();
      }
      throw new Error(`no result for ${id}`);
    };
    return {
      sent, socket,
      start(name, args = { tabId: 1, selector: '#buy' }) {
        const id = `cmd-${seq++}`;
        void socket.onmessage({ data: JSON.stringify({ type: 'cmd', id, name, args }) });
        return result(id);
      },
      cmd(name, args) { return this.start(name, args); },
      /** Delivers a runtime message to every worker listener, like Chrome does. */
      runtime(message, sender) {
        return new Promise((resolve) => {
          let answered = false;
          for (const fn of onRuntime) {
            if (fn(message, sender, (value) => { answered = true; resolve(value); }) === true) return;
          }
          if (!answered) resolve(undefined);
        });
      },
      states: () => sent.filter((m) => m.type === 'agent.state').map((m) => m.stopped),
      resumed: () => sent.filter((m) => m.type === 'agent.resumed').length,
      /** Simulates a reconnect: a fresh `authed` frame on the same worker. */
      async reauth({ stopped = false } = {}) {
        socket.readyState = 1;
        await socket.onmessage({ data: JSON.stringify({ type: 'authed', allowed: ['shop.example.com'], interact: ['shop.example.com'], stopped }) });
        for (let i = 0; i < 5; i += 1) await tick();
      },
    };
  };
  return world;
}

const registry = () => ({ [AGENT_TABS_STORAGE_KEY]: { version: 1, entries: [{ tabId: 1, openerTabId: null, createdAt: 1 }] } });
const stopMsg = (source) => ({ type: messaging.COMMAND_TYPE, command: 'stop-agent', ...(source ? { source } : {}) });
const resumeMsg = { type: messaging.COMMAND_TYPE, command: 'resume-agent' };

test('AC1/AC2: cursor glides to the target before the click; stop during the click returns E_STOPPED_BY_USER and blocks later commands until the popup resumes', async () => {
  const world = createWorld({ sessionData: registry() });
  const w = await world.spawn();
  assert.deepEqual(w.states(), [false]);

  const held = world.holdNextAction();
  const running = w.start('click');
  await held.entered;
  // The cursor and its label came before the page action.
  assert.deepEqual(world.calls, ['inject', 'probe', 'cursor:show', 'label:Klik', 'action:click']);

  const status = await w.runtime(stopMsg(), POPUP);
  assert.equal(status.stopped, true);
  held.release();
  const stopped = await running;
  assert.equal(stopped.ok, false);
  assert.equal(stopped.error.code, 'E_STOPPED_BY_USER');
  assert.ok(world.sessionData.cretliAgentStopped, 'stop is kept in chrome.storage.session');

  world.calls.length = 0;
  const next = await w.cmd('fill', { tabId: 1, selector: '#q', value: 'x' });
  assert.equal(next.error.code, 'E_STOPPED_BY_USER');
  assert.deepEqual(world.calls, [], 'a rejected command never touches the page');

  // Stop is not the kill switch: pairing, token and connection stay.
  assert.equal(world.localData.token, 'tok-1');
  assert.equal(world.localData.installId, 'inst-1');
  assert.equal(w.socket.readyState, 1);
  assert.deepEqual(w.states(), [false, true]);
  const shown = await w.runtime({ type: messaging.COMMAND_TYPE, command: 'status' }, POPUP);
  assert.deepEqual([shown.stopped, shown.killed, shown.paired], [true, false, true]);

  // Only the popup resumes: a tab (content script, page) cannot.
  await w.runtime(resumeMsg, AGENT_TAB);
  assert.equal(w.resumed(), 0);
  assert.equal((await w.cmd('page_state', { tabId: 1 })).error.code, 'E_STOPPED_BY_USER');
  await w.runtime(resumeMsg, { id: EXT_ID, url: `chrome-extension://${EXT_ID}/options.html` });
  assert.equal((await w.cmd('page_state', { tabId: 1 })).error.code, 'E_STOPPED_BY_USER');
  assert.equal(w.resumed(), 0, 'no resume notice from a tab or the options page');

  const resumed = await w.runtime(resumeMsg, POPUP);
  assert.equal(resumed.stopped, false);
  assert.equal(world.sessionData.cretliAgentStopped, undefined);
  const ok = await w.cmd('click');
  assert.equal(ok.ok, true);
  // The popup resume is the single `agent.resumed`; no `stopped: false` is needed for it.
  assert.deepEqual(w.states(), [false, true]);
  assert.equal(w.resumed(), 1);
  await w.reauth();
  assert.equal(w.resumed(), 1, 'a reconnect never repeats or fakes a resume notice');
});

test('AC2: stop survives a worker restart; the kill switch, unlike stop, forgets the token', async () => {
  const world = createWorld({ sessionData: registry() });
  const first = await world.spawn();
  await first.runtime(stopMsg(), POPUP);
  const second = await world.spawn();
  assert.deepEqual(second.states(), [true], 'a restarted worker reports the stop to Cretli');
  assert.equal((await second.cmd('page_state', { tabId: 1 })).error.code, 'E_STOPPED_BY_USER');

  await second.runtime({ type: messaging.COMMAND_TYPE, command: 'kill' }, POPUP);
  assert.equal(world.localData.token, undefined);
  assert.equal(world.localData.killed, true);
});

test('AC2: a stop from a tab counts only from the main frame of an agent tab; cancel still works while stopped', async () => {
  const world = createWorld({ sessionData: registry() });
  const w = await world.spawn();
  await w.runtime(stopMsg('esc'), { ...AGENT_TAB, tab: { id: 99 } });
  await w.runtime(stopMsg('esc'), { ...AGENT_TAB, frameId: 3 });
  await w.runtime(stopMsg('esc'), { ...AGENT_TAB, id: 'b'.repeat(32) });
  assert.equal((await w.cmd('page_state', { tabId: 1 })).ok, true);
  await w.runtime(stopMsg('esc'), AGENT_TAB);
  assert.deepEqual(world.sessionData.cretliAgentStopped.source, 'esc');
  assert.equal((await w.cmd('page_state', { tabId: 1 })).error.code, 'E_STOPPED_BY_USER');
  assert.equal((await w.cmd('cancel', { targetId: 'nothing' })).ok, true);
});

test('AC1: fill and upload show their own labels before the action', async () => {
  const world = createWorld({ sessionData: registry() });
  const w = await world.spawn();
  await w.cmd('fill', { tabId: 1, selector: '#q', value: 'x' });
  await w.cmd('upload_files', { tabId: 1, selector: 'input[type=file]', files: [] });
  const labels = world.calls.filter((call) => call.startsWith('label:') || call.startsWith('action:'));
  assert.deepEqual(labels, ['label:Wpisuję', 'action:fill', 'label:Wysyłam plik', 'action:uploadFiles']);
});

test('AC5: capture_tab removes the cursor and label before the screenshot', async () => {
  const world = createWorld({ sessionData: { ...registry(), 'cretliCaptureGesture:1': { at: 1, epoch: 0 } } });
  const w = await world.spawn();
  await w.cmd('click');
  world.calls.length = 0;
  const shot = await w.cmd('capture_tab', { tabId: 1 });
  assert.equal(shot.ok, true, JSON.stringify(shot.error));
  assert.deepEqual(world.calls, ['cursor:hide', 'capture']);
});

function contentScriptWorld() {
  const listeners = [];
  const sent = [];
  const context = {
    chrome: { runtime: { sendMessage: async (message) => { sent.push(JSON.parse(JSON.stringify(message))); } } },
    addEventListener: (type, fn, capture) => listeners.push({ type, fn, capture }),
    document: { querySelectorAll: () => [] },
    location: { href: 'https://shop.example.com/' },
  };
  context.globalThis = context;
  vm.runInNewContext(contentSource, context);
  const keydown = listeners.filter((entry) => entry.type === 'keydown');
  return { sent, keydown, press: (event) => keydown.forEach((entry) => entry.fn(event)) };
}

test('AC3: only a trusted Escape in the content script stops the agent', () => {
  const page = contentScriptWorld();
  assert.equal(page.keydown.length, 1);
  assert.equal(page.keydown[0].capture, true, 'capture phase on window');
  page.press({ key: 'Escape', isTrusted: false });
  page.press({ key: 'Escape' });
  page.press({ key: 'Enter', isTrusted: true });
  page.press({ key: 'Escape', isTrusted: true, repeat: true });
  assert.deepEqual(page.sent, [], 'synthetic (page or type_text) Escape never stops the agent');
  page.press({ key: 'Escape', isTrusted: true });
  assert.deepEqual(page.sent, [{ type: 'cretli-worker-command', command: 'stop-agent', source: 'esc' }]);
  assert.doesNotMatch(contentSource, /resume-agent/, 'the content script can never resume the agent');
});

test('AC3 end to end: the Escape message from the content script stops the worker', async () => {
  const page = contentScriptWorld();
  page.press({ key: 'Escape', isTrusted: true });
  const world = createWorld({ sessionData: registry() });
  const w = await world.spawn();
  await w.runtime(page.sent[0], AGENT_TAB);
  assert.equal((await w.cmd('click')).error.code, 'E_STOPPED_BY_USER');
});

test('L4-F1: a slower resume that started before a newer stop never overrides it', async () => {
  const world = createWorld({ sessionData: registry() });
  const w = await world.spawn();
  await w.runtime(stopMsg(), POPUP);
  // Hold the resume inside storage.session.remove.
  let releaseRemove;
  let removeEntered;
  const entered = new Promise((resolve) => { removeEntered = resolve; });
  world.hooks.sessionRemove = () => { world.hooks.sessionRemove = null; removeEntered(); return new Promise((resolve) => { releaseRemove = resolve; }); };
  const resuming = w.runtime(resumeMsg, POPUP);
  await entered;
  const stopping = w.runtime(stopMsg(), POPUP);
  releaseRemove();
  const [afterResume, afterStop] = await Promise.all([resuming, stopping]);
  assert.equal(afterResume.stopped, true, 'the resume did not take effect');
  assert.equal(afterStop.stopped, true);
  assert.ok(world.sessionData.cretliAgentStopped, 'storage ends with the last action (stop)');
  assert.equal((await w.cmd('page_state', { tabId: 1 })).error.code, 'E_STOPPED_BY_USER');
  const shown = await w.runtime({ type: messaging.COMMAND_TYPE, command: 'status' }, POPUP);
  assert.equal(shown.stopped, true);
  await w.reauth();
  assert.equal(w.states().at(-1), true, 'after a reconnect the worker still reports the stop');
  assert.ok(!w.states().slice(1).includes(false), 'no stopped:false was ever reported');
  // A later resume (no stop after it) works.
  assert.equal((await w.runtime(resumeMsg, POPUP)).stopped, false);
  assert.equal((await w.cmd('page_state', { tabId: 1 })).ok, true);
});

test('L4-F2: a failed stop write is retried, falls back to local storage and never auto-resumes after a restart', async () => {
  const world = createWorld({ sessionData: registry() });
  let sessionWrites = 0;
  world.hooks.sessionSet = (values) => {
    if ('cretliAgentStopped' in values) { sessionWrites += 1; throw new Error('QUOTA_BYTES quota exceeded'); }
  };
  const first = await world.spawn();
  const status = await first.runtime(stopMsg(), POPUP);
  assert.equal(sessionWrites, 2, 'one retry');
  assert.equal(status.stopped, true);
  assert.match(status.stopWarning, /zapasowym miejscu/, 'the popup shows the failure');
  assert.equal(world.sessionData.cretliAgentStopped, undefined);
  assert.ok(world.localData.cretliAgentStoppedFallback, 'stop persisted in the local fallback');

  // MV3 worker restart with the unchanged storage: still stopped.
  const second = await world.spawn();
  assert.deepEqual(second.states(), [true]);
  assert.equal((await second.cmd('page_state', { tabId: 1 })).error.code, 'E_STOPPED_BY_USER');

  // Resume clears both areas; a failing removal keeps the agent stopped and warns.
  world.hooks.localRemove = () => { throw new Error('io'); };
  const failed = await second.runtime(resumeMsg, POPUP);
  assert.equal(failed.stopped, true);
  assert.match(failed.stopWarning, /Nie udało się wznowić/);
  assert.equal((await second.cmd('page_state', { tabId: 1 })).error.code, 'E_STOPPED_BY_USER');
  world.hooks.localRemove = null;
  const resumed = await second.runtime(resumeMsg, POPUP);
  assert.deepEqual([resumed.stopped, resumed.stopWarning], [false, '']);
  assert.equal(world.localData.cretliAgentStoppedFallback, undefined);
  const third = await world.spawn();
  assert.equal((await third.cmd('page_state', { tabId: 1 })).ok, true);
});

test('L4-F2: an unreadable stop flag at worker start counts as stopped', async () => {
  const world = createWorld({ sessionData: registry() });
  const w = await world.spawn();
  // Make the local fallback unreadable for the next worker only.
  world.hooks.localGet = (keys) => { if (keys === 'cretliAgentStoppedFallback') throw new Error('unreadable'); };
  const second = await world.spawn();
  world.hooks.localGet = null;
  assert.equal((await w.cmd('page_state', { tabId: 1 })).ok, true);
  assert.equal((await second.cmd('page_state', { tabId: 1 })).error.code, 'E_STOPPED_BY_USER');
});

test('L4-F2: when both storage areas refuse the stop, the popup says so and a restarted worker adopts the stop Cretli kept', async () => {
  const world = createWorld({ sessionData: registry() });
  const refuse = (values) => { if ('cretliAgentStopped' in values || 'cretliAgentStoppedFallback' in values) throw new Error('quota'); };
  world.hooks.sessionSet = refuse;
  world.hooks.localSet = refuse;
  const first = await world.spawn();
  const status = await first.runtime(stopMsg(), POPUP);
  assert.equal(status.stopped, true);
  assert.match(status.stopWarning, /tylko, dopóki działa worker/);
  assert.match(status.stopWarning, /Cretli nadal odrzuca polecenia agenta, dopóki nie klikniesz „Wznów”/);
  assert.equal(world.sessionData.cretliAgentStopped, undefined);
  assert.equal(world.localData.cretliAgentStoppedFallback, undefined);
  world.hooks.sessionSet = null;
  world.hooks.localSet = null;

  // MV3 restart: nothing in storage, but the bridge kept the stop and says so in `authed`.
  const second = await world.spawn({ serverStopped: true });
  assert.deepEqual(second.states(), [true], 'the worker adopts the server stop and never reports stopped:false');
  assert.equal(second.resumed(), 0);
  assert.equal((await second.cmd('page_state', { tabId: 1 })).error.code, 'E_STOPPED_BY_USER');
  const shown = await second.runtime({ type: messaging.COMMAND_TYPE, command: 'status' }, POPUP);
  assert.equal(shown.stopped, true, 'the popup offers "Wznów" again');
  assert.ok(world.sessionData.cretliAgentStopped, 'the adopted stop is saved again');
  // Only the popup resume clears it, on both sides.
  await second.runtime(resumeMsg, AGENT_TAB);
  assert.equal(second.resumed(), 0);
  await second.runtime(resumeMsg, POPUP);
  assert.equal(second.resumed(), 1);
  assert.equal((await second.cmd('page_state', { tabId: 1 })).ok, true);
});

test('L4-F2: a popup resume made while Cretli is unreachable is delivered on the next authed frame', async () => {
  const world = createWorld({ sessionData: registry() });
  const w = await world.spawn();
  await w.runtime(stopMsg(), POPUP);
  w.socket.readyState = 3;
  await w.runtime(resumeMsg, POPUP);
  assert.equal(w.resumed(), 0);
  await w.reauth({ stopped: true });
  assert.equal(w.resumed(), 1, 'the pending resume notice is sent instead of re-adopting the stop');
  assert.equal((await w.cmd('page_state', { tabId: 1 })).ok, true);
});

test('L4-F2: resume counts a stop key that reads as absent as cleared, so the popup matches a restart', async () => {
  const world = createWorld({ sessionData: registry() });
  const w = await world.spawn();
  await w.runtime(stopMsg(), POPUP);
  assert.equal(world.localData.cretliAgentStoppedFallback, undefined);
  // Removing the (absent) fallback key errors, but a read shows it is not there.
  world.hooks.localRemove = () => { throw new Error('io'); };
  const resumed = await w.runtime(resumeMsg, POPUP);
  assert.deepEqual([resumed.stopped, resumed.stopWarning], [false, '']);
  world.hooks.localRemove = null;
  const restarted = await world.spawn();
  assert.equal((await restarted.cmd('page_state', { tabId: 1 })).ok, true, 'a restart yields the same state the popup showed');
});

test('L4-F3: a storage call that never settles times out instead of blocking stop and resume', async () => {
  const world = createWorld({ sessionData: registry() });
  world.fastStorageTimeout = true;
  const never = () => new Promise(() => {});
  world.hooks.sessionSet = (values) => ('cretliAgentStopped' in values ? never() : undefined);
  const w = await world.spawn();
  const stopped = await w.runtime(stopMsg(), POPUP);
  assert.equal(stopped.stopped, true, 'the popup gets an answer');
  assert.match(stopped.stopWarning, /zapasowym miejscu/);
  assert.ok(world.localData.cretliAgentStoppedFallback, 'the timeout falls back to local storage');
  world.hooks.sessionSet = null;

  // A hanging removal of a present key keeps the agent stopped with a warning ...
  world.hooks.localRemove = () => never();
  const stuck = await w.runtime(resumeMsg, POPUP);
  assert.deepEqual([stuck.stopped, stuck.stopWarning.startsWith('Nie udało się wznowić')], [true, true]);
  assert.equal((await w.cmd('page_state', { tabId: 1 })).error.code, 'E_STOPPED_BY_USER');
  assert.equal(w.resumed(), 0);
  // ... and the queue is free for the next transition.
  world.hooks.localRemove = null;
  const resumed = await w.runtime(resumeMsg, POPUP);
  assert.equal(resumed.stopped, false);
  assert.equal(w.resumed(), 1);

  // A start-up read that never settles counts as stopped.
  world.hooks.localGet = (keys) => (keys === 'cretliAgentStoppedFallback' ? never() : undefined);
  const restarted = await world.spawn();
  assert.equal((await restarted.cmd('page_state', { tabId: 1 })).error.code, 'E_STOPPED_BY_USER');
});

test('L4-F3: popup stop and resume replies arrive even when every chrome.storage.local.get hangs', async () => {
  const world = createWorld({ sessionData: registry() });
  const w = await world.spawn();
  world.fastStorageTimeout = true;
  const never = () => new Promise(() => {});
  // Generic: every local read hangs, whatever the keys.
  world.hooks.localGet = () => never();
  const within = (promise) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('no reply')), 2000)),
  ]);
  const stopped = await within(w.runtime(stopMsg(), POPUP));
  assert.equal(stopped.stopped, true);
  assert.match(stopped.stateWarning, /Nie udało się odczytać stanu rozszerzenia/);
  assert.equal(stopped.paired, true, 'the last good read stands in for the hung one');
  assert.equal((await w.cmd('page_state', { tabId: 1 })).error.code, 'E_STOPPED_BY_USER');
  const resumed = await within(w.runtime(resumeMsg, POPUP));
  assert.equal(resumed.stopped, false);
  assert.match(resumed.stateWarning, /Nie udało się odczytać/);
  assert.equal(w.resumed(), 1);
  const plain = await within(w.runtime({ type: messaging.COMMAND_TYPE, command: 'status' }, POPUP));
  assert.equal(typeof plain.stateWarning, 'string');
  world.hooks.localGet = null;
  const healthy = await within(w.runtime({ type: messaging.COMMAND_TYPE, command: 'status' }, POPUP));
  assert.equal(healthy.stateWarning, '');
});

test('L4-F3: an unknown stop flag is never reported as running when status reads hang', async () => {
  const world = createWorld({ sessionData: registry() });
  world.fastStorageTimeout = true;
  const first = await world.spawn();
  await first.runtime(stopMsg(), POPUP);
  // Restarted worker: the session key is gone and the fallback read hangs (unknown).
  delete world.sessionData.cretliAgentStopped;
  world.hooks.localGet = (keys) => (keys === 'cretliAgentStoppedFallback' ? new Promise(() => {}) : undefined);
  const second = await world.spawn();
  // From now on every local read hangs, including the status read.
  world.hooks.localGet = () => new Promise(() => {});
  assert.equal((await second.cmd('page_state', { tabId: 1 })).error.code, 'E_STOPPED_BY_USER');
  const shown = await second.runtime({ type: messaging.COMMAND_TYPE, command: 'status' }, POPUP);
  assert.equal(shown.stopped, true);
  assert.match(shown.stateWarning, /Nie udało się odczytać/);
});

test('only the real extension popup can enable advanced features', async () => {
  const world = createWorld({ sessionData: registry() });
  const w = await world.spawn();
  const message = { type: messaging.COMMAND_TYPE, command: 'advanced-enable' };
  for (const sender of [AGENT_TAB, { ...POPUP, tab: { id: 8 } }, { id: EXT_ID, url: `chrome-extension://${EXT_ID}/options.html` }]) {
    assert.equal(await w.runtime(message, sender), null);
    assert.notEqual(world.localData.advancedEnabled, true);
  }
  assert.equal((await w.runtime(message, POPUP)).advancedEnabled, true);
  assert.equal(world.localData.advancedEnabled, true);
  assert.equal((await w.runtime({ ...message, command: 'advanced-disable' }, POPUP)).advancedEnabled, false);
});
