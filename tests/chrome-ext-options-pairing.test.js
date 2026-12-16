import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import * as updates from '../extensions/cretli-chrome/updates.js';
import * as messaging from '../extensions/cretli-chrome/messaging.js';

const source = fs.readFileSync(new URL('../extensions/cretli-chrome/options.js', import.meta.url), 'utf8')
  .replace(/^import .*;\n/gm, '');

async function options({ grant = true, serverUrl = '', fetchImpl = async () => ({ ok: true }), pairStatus = { paired: true, connected: true } } = {}) {
  const elements = Object.fromEntries(['url', 'code', 'pair', 'state', 'server-link'].map((id) => [id, {
    value: '', textContent: '', disabled: false, removeAttribute(key) { delete this[key]; },
  }]));
  const calls = [];
  let incoming;
  const chrome = {
    permissions: { request: async (permissions) => { calls.push(['permission', permissions]); return grant; } },
    runtime: {
      sendMessage: async (message) => {
        calls.push([message.command]);
        return { serverUrl: serverUrl || messaging.DEFAULT_URL, allowed: [], pending: [], paired: false, connected: false,
          ...(message.command === 'status' ? {} : pairStatus) };
      },
      onMessage: { addListener(fn) { incoming = fn; } },
    },
  };
  await vm.runInNewContext(`(async () => { ${source} })()`, {
    ...updates, ...messaging, askWorker: (message) => messaging.askWorker(message, chrome.runtime), document: { getElementById: (id) => elements[id] }, chrome, URL, TypeError,
    AbortSignal, fetch: async (...args) => { calls.push(['health', args]); return fetchImpl(...args); },
  });
  elements.code.value = 'ABCDEFGH';
  return { elements, calls, incoming };
}

test('Pair uses default ws://localhost:3012 URL, checks http://localhost:3012/api/health and waits for the worker result', async () => {
  const fx = await options();
  assert.equal(fx.elements.url.value, 'ws://localhost:3012/ws-chrome-ext');
  await fx.elements.pair.onclick();
  assert.deepEqual(fx.calls.map(([type]) => type), ['status', 'permission', 'health', 'pair']);
  assert.equal(fx.calls[1][1].origins[0], 'http://localhost:3012/*');
  assert.equal(fx.calls[2][1][0], 'http://localhost:3012/api/health');
  assert.equal(fx.calls[2][1][1].credentials, 'omit');
  assert.equal(fx.elements.state.textContent, 'Paired and connected.');
  assert.equal(fx.elements.pair.disabled, false);
});

test('Saved wss:// URL takes precedence, checks HTTPS health and keeps certificate guidance on error', async () => {
  const fx = await options({ serverUrl: 'wss://127.0.0.1:3011/ws-chrome-ext' });
  await fx.elements.pair.onclick();
  assert.equal(fx.calls[1][1].origins[0], 'https://127.0.0.1:3011/*');
  assert.equal(fx.calls[2][1][0], 'https://127.0.0.1:3011/api/health');
  assert.equal(fx.elements.state.textContent, 'Paired and connected.');
});

test('Permission denial stops before any health request or pairing message', async () => {
  const fx = await options({ grant: false });
  await fx.elements.pair.onclick();
  assert.deepEqual(fx.calls.map(([type]) => type), ['status', 'permission']);
  assert.match(fx.elements.state.textContent, /denied/);
  assert.equal(fx.elements.pair.disabled, false);
});

test('Network error for ws:// omits HTTPS certificate wording and never consumes the code', async () => {
  const fx = await options({ fetchImpl: async () => { throw new TypeError('Failed to fetch'); } });
  await fx.elements.pair.onclick();
  assert.equal(fx.elements['server-link'].href, 'http://localhost:3012');
  assert.doesNotMatch(fx.elements.state.textContent, /HTTPS certificate/i);
  assert.match(fx.elements.state.textContent, /running locally/);
  assert.ok(!fx.calls.some(([type]) => type === 'pair'));
});

test('TLS/network error for wss:// shows a clickable server origin with certificate guidance and never consumes the code', async () => {
  const fx = await options({ serverUrl: 'wss://127.0.0.1:3011/ws-chrome-ext', fetchImpl: async () => { throw new TypeError('Failed to fetch'); } });
  await fx.elements.pair.onclick();
  assert.equal(fx.elements['server-link'].href, 'https://127.0.0.1:3011');
  assert.match(fx.elements.state.textContent, /HTTPS certificate/);
  assert.ok(!fx.calls.some(([type]) => type === 'pair'));
});

test('Rejected server acknowledgement is shown inline', async () => {
  const fx = await options({ pairStatus: { connectionError: 'Pairing code expired. Generate a new code.' } });
  await fx.elements.pair.onclick();
  assert.match(fx.elements.state.textContent, /expired/);
});

test('Malformed code is rejected before permissions or network access', async () => {
  const fx = await options();
  fx.elements.code.value = '';
  await fx.elements.pair.onclick();
  assert.deepEqual(fx.calls.map(([type]) => type), ['status']);
  assert.match(fx.elements.state.textContent, /8-character/);
});
