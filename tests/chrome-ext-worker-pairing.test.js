// Execute the shipped worker against the real bridge and router using temporary
// stores. No production pairing code, credentials or browser profile is used.
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createFixture, EXT_ID, OWNER } from './helpers/chrome-ext-fixture.js';
import * as domains from '../extensions/cretli-chrome/domains.js';
import * as lifecycle from '../extensions/cretli-chrome/lifecycle.js';
import * as messaging from '../extensions/cretli-chrome/messaging.js';
import * as updates from '../extensions/cretli-chrome/updates.js';
import { fetchDocument } from '../extensions/cretli-chrome/fetch-document.js';
import { createAgentTabRegistry } from '../extensions/cretli-chrome/agent-tabs.js';

const source = fs.readFileSync(new URL('../extensions/cretli-chrome/service-worker.js', import.meta.url), 'utf8')
  .replace(/^import .*;\n/gm, '');

function worker({ hostGranted = false, url, socketClass, slowStorage = false, timers = globalThis } = {}) {
  const data = { serverUrl: url };
  const sockets = [];
  let receive;
  let alarm;
  class Socket extends WebSocket {
    constructor(address) {
      super(address, { origin: `chrome-extension://${EXT_ID}` });
      sockets.push(this);
    }
  }
  const chrome = {
    permissions: {
      contains: async ({ origins }) => hostGranted && origins[0] === 'https://localhost/*',
      getAll: async () => ({ origins: [] }),
    },
    storage: { session: { get: async () => ({}) }, local: {
      get: async () => ({ ...data }),
      set: async (values) => {
        if (slowStorage && values.token) await new Promise((resolve) => setTimeout(resolve, 25));
        Object.assign(data, values);
      },
      remove: async (keys) => { for (const key of keys) delete data[key]; },
    } },
    runtime: {
      id: EXT_ID, getManifest: () => ({ version: '0.2.1' }),
      sendMessage: async () => {},
      onMessage: { addListener(fn) { receive = fn; } },
      onStartup: { addListener() {} }, onInstalled: { addListener() {} },
    },
    alarms: { create() {}, onAlarm: { addListener(fn) { alarm = fn; } } },
  };
  vm.runInNewContext(source, {
    ...domains, ...lifecycle, ...updates, ...messaging, fetchDocument, createAgentTabRegistry, chrome,
    createGlowController: () => ({ touch: async () => {}, clear: async () => {} }), GLOW_COLOR: '', paintGlow() {},
    WebSocket: socketClass || Socket, URL, AbortController, DOMException,
    setTimeout: timers.setTimeout.bind(timers), clearTimeout: timers.clearTimeout.bind(timers),
  });
  const ask = (message) => new Promise((resolve) => receive({ ...message, type: messaging.COMMAND_TYPE, command: message.type }, {}, resolve));
  return {
    data, sockets, ask, alarm: (name) => alarm({ name }),
    async close() { await ask({ type: 'kill' }); for (const socket of sockets) socket.terminate(); },
  };
}

test('Pair waits for acknowledgement and saves the token before reporting connected', async () => {
  const fx = await createFixture();
  const ext = worker({ url: fx.url, slowStorage: true });
  try {
    const code = fx.store.createPairingCode(OWNER).code;
    const status = await ext.ask({ type: 'pair', code, serverUrl: fx.url });
    assert.equal(status.paired, true);
    assert.equal(status.connected, true);
    assert.equal(status.pairing, false);
    assert.equal(status.connectionError, '');
    assert.ok(ext.data.token);
    assert.equal(ext.data.installId, fx.store.getInstallForOwner(OWNER).installId);
    assert.equal(fx.bridge.status(OWNER).connected, true);
  } finally { await ext.close(); await fx.close(); }
});

test('Rejected code returns an actionable error instead of silent Not paired', async () => {
  const fx = await createFixture();
  const ext = worker({ url: fx.url });
  try {
    const status = await ext.ask({ type: 'pair', code: 'WRONG123', serverUrl: fx.url });
    assert.equal(status.paired, false);
    assert.equal(status.connected, false);
    assert.equal(status.pairing, false);
    assert.match(status.connectionError, /generate a new code/);
    assert.equal(ext.sockets.length, 1);
  } finally { await ext.close(); await fx.close(); }
});

test('Default server URL is ws://localhost:3012/ws-chrome-ext and ws:// transport failure omits certificate wording', async () => {
  class BrokenSocket {
    static OPEN = 1;
    readyState = 0;
    constructor(address) {
      this.address = address;
      setImmediate(() => { this.readyState = 3; this.onerror?.({}); this.onclose?.({ code: 1006, reason: '' }); });
    }
    close() { this.readyState = 3; }
  }
  const ext = worker({ socketClass: BrokenSocket });
  try {
    const initial = await ext.ask({ type: 'status' });
    assert.equal(initial.serverUrl, 'ws://localhost:3012/ws-chrome-ext');
    const status = await ext.ask({ type: 'pair', code: 'ABCDEFGH' });
    assert.doesNotMatch(status.connectionError, /certificate/i);
    assert.match(status.connectionError, /running locally/);
    assert.ok(!status.connectionError.includes('ABCDEFGH'));
  } finally { await ext.close(); }
});

test('Transport failure for wss:// returns certificate/network guidance without exposing the pairing code', async () => {
  class BrokenSocket {
    static OPEN = 1;
    readyState = 0;
    constructor() {
      setImmediate(() => { this.readyState = 3; this.onerror?.({}); this.onclose?.({ code: 1006, reason: '' }); });
    }
    close() { this.readyState = 3; }
  }
  const ext = worker({ url: 'wss://127.0.0.1:3011/ws-chrome-ext', socketClass: BrokenSocket });
  try {
    const status = await ext.ask({ type: 'pair', code: 'ABCDEFGH', serverUrl: 'wss://127.0.0.1:3011/ws-chrome-ext' });
    assert.match(status.connectionError, /certificate/);
    assert.match(status.connectionError, /local network/);
    assert.ok(!status.connectionError.includes('ABCDEFGH'));
  } finally { await ext.close(); }
});

test('Pairing timeout closes the socket and returns a timeout message', async () => {
  let timeout;
  class HangingSocket {
    static OPEN = 1;
    readyState = 0;
    close() { this.readyState = 3; }
  }
  const ext = worker({ url: 'wss://127.0.0.1:3011/ws-chrome-ext', socketClass: HangingSocket,
    timers: { setTimeout(fn, delay) { if (delay === 15000) timeout = fn; return 1; }, clearTimeout() {} } });
  try {
    const result = ext.ask({ type: 'pair', code: 'ABCDEFGH' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await ext.ask({ type: 'status' })).pairing, true);
    timeout();
    const status = await result;
    assert.equal(status.pairing, false);
    assert.match(status.connectionError, /timed out/);
  } finally { await ext.close(); }
});

test('Concurrent keepalive alarms cannot create duplicate sockets', async () => {
  const fx = await createFixture();
  const ext = worker({ url: fx.url });
  try {
    await ext.ask({ type: 'pair', code: fx.store.createPairingCode(OWNER).code, serverUrl: fx.url });
    ext.sockets[0].terminate();
    await new Promise((resolve) => setTimeout(resolve, 20));
    ext.alarm('cretli-keepalive');
    ext.alarm('cretli-keepalive');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(ext.sockets.length, 2);
    assert.equal((await ext.ask({ type: 'status' })).connected, true);
  } finally { await ext.close(); await fx.close(); }
});

for (const hostGranted of [true, false]) {
  test(`chat self access respects Chrome permission (granted=${hostGranted}) and ends on disconnect`, async () => {
    const fx = await createFixture();
    const ext = worker({ url: fx.url, hostGranted });
    const origin = 'https://localhost:3011';
    const waitFor = async (state) => {
      for (let i = 0; i < 100 && fx.bridge.selfAccess(OWNER, origin) !== state; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(fx.bridge.selfAccess(OWNER, origin), state);
    };
    try {
      await ext.ask({ type: 'pair', code: fx.store.createPairingCode(OWNER).code, serverUrl: fx.url });
      await waitFor('available');
      assert.equal(fx.bridge.requestSelfAccess(OWNER, origin), true);
      await waitFor(hostGranted ? 'ready' : 'confirm');
      assert.equal(domains.getSelfOrigin(), hostGranted ? origin : '');
      assert.equal(ext.data.selfOrigin, undefined);
    } finally { await ext.close(); await fx.close(); }
    assert.equal(domains.getSelfOrigin(), '');
  });
}
