import test from 'node:test';
import assert from 'node:assert/strict';
import { checkRelease, checkExtensionUpdate, newerVersion, releaseOrigin } from '../extensions/cretli-chrome/updates.js';

const server = 'wss://cretli.example:3011/ws-chrome-ext';
const metadata = { version: '0.3.0', downloadPath: '/extensions/cretli-chrome-0.3.0.zip', sha256: 'a'.repeat(64) };
const response = (body = metadata) => async () => ({ ok: true, text: async () => JSON.stringify(body) });

test('Chrome versions compare numerically with zero-padded components', () => {
  assert.equal(newerVersion('0.10.0', '0.9.0'), true);
  assert.equal(newerVersion('1.0', '1.0.0.0'), false);
  assert.equal(newerVersion('0.1.0', '0.2.0'), false);
  for (const version of ['1.2.3.4.5', '1.a', '99999']) assert.throws(() => newerVersion(version, '1'));
});

test('update URLs are derived from the paired server and require TLS except loopback', () => {
  assert.equal(releaseOrigin(server), 'https://cretli.example:3011');
  assert.equal(releaseOrigin('ws://localhost:3012/ws-chrome-ext'), 'http://localhost:3012');
  assert.equal(releaseOrigin('ws://127.0.0.1:3011/ws-chrome-ext'), 'http://127.0.0.1:3011');
  for (const url of ['ws://192.168.1.1/ws', 'https://cretli.example', 'wss://user:pass@cretli.example']) assert.throws(() => releaseOrigin(url));
});

test('ws://localhost:3012 update check fetches feed and download URL from http://localhost:3012', async () => {
  let request;
  const result = await checkRelease('ws://localhost:3012/ws-chrome-ext', '0.2.3', async (...args) => {
    request = args;
    return response()();
  });
  assert.equal(request[0], 'http://localhost:3012/extensions/cretli-chrome-update.json');
  assert.equal(result.available, true);
  assert.equal(result.downloadUrl, 'http://localhost:3012' + metadata.downloadPath);
});

test('feed request omits credentials, disallows redirects and bypasses caches', async () => {
  let request;
  const result = await checkRelease(server, '0.2.0', async (...args) => {
    request = args;
    return response()();
  });
  assert.equal(request[0], 'https://cretli.example:3011/extensions/cretli-chrome-update.json');
  assert.equal(request[1].credentials, 'omit');
  assert.equal(request[1].redirect, 'error');
  assert.equal(request[1].cache, 'no-store');
  assert.equal(result.available, true);
  assert.equal(result.downloadUrl, 'https://cretli.example:3011' + metadata.downloadPath);
  assert.equal((await checkRelease(server, '0.3.0', response())).available, false);
});

test('reject cross-origin/traversal downloads, malformed metadata and HTTP failures', async () => {
  for (const body of [
    { ...metadata, downloadPath: 'https://evil.example/update.zip' },
    { ...metadata, downloadPath: '/extensions/../secret.zip' },
    { ...metadata, version: 'invalid' },
    { ...metadata, sha256: 'bad' },
  ]) await assert.rejects(checkRelease(server, '0.2.0', response(body)));
  await assert.rejects(checkRelease(server, '0.2.0', async () => ({ ok: false, status: 404 })), /404/);
  await assert.rejects(checkRelease(server, '0.2.0', async () => ({ ok: true, text: async () => 'x'.repeat(8193) })));
});

function fakeChrome(granted = true) {
  const data = {};
  const badge = {};
  return {
    data, badge,
    runtime: { getManifest: () => ({ version: '0.2.0' }) },
    permissions: { contains: async () => granted },
    storage: { local: { get: async () => data, set: async (values) => Object.assign(data, values) } },
    action: { setBadgeText: async (value) => Object.assign(badge, value), setTitle: async () => {} },
  };
}

test('update badge survives network failure, clears after reload and never crosses servers', async () => {
  const chrome = fakeChrome();
  await checkExtensionUpdate(chrome, server, response());
  assert.equal(chrome.badge.text, 'NEW');
  assert.equal(chrome.data.extensionUpdate.available, true);
  const offline = async () => { throw new Error('offline'); };
  await checkExtensionUpdate(chrome, server, offline);
  assert.equal(chrome.data.extensionUpdate.available, true);
  assert.equal(chrome.data.extensionUpdate.error, 'offline');
  chrome.runtime.getManifest = () => ({ version: '0.3.0' });
  await checkExtensionUpdate(chrome, server, offline);
  assert.equal(chrome.badge.text, '');
  await checkExtensionUpdate(chrome, 'wss://other.example/ws-chrome-ext', offline);
  assert.equal(chrome.data.extensionUpdate.downloadUrl, undefined);
});

test('automatic checks do not prompt for permissions or fetch without an existing grant', async () => {
  const chrome = fakeChrome(false);
  let fetched = false;
  await checkExtensionUpdate(chrome, server, async () => { fetched = true; });
  assert.equal(fetched, false);
  assert.match(chrome.data.extensionUpdate.error, /allow access/);
});
