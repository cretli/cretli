import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createMobileNotificationRecovery, mobileNotificationChat } from '../app_front/core/mobileNotificationRecovery.js';
import { createMobileBridge } from '../app_front/core/mobileBridge.js';
import { createPushPreferencesStore, resolvePushPreferencesKey } from '../app_front/features/pwa/pushPreferencesStore.js';

const origin = 'https://example.com';
function persistence() {
  const rows = new Map();
  return { rows, get: async (key) => rows.get(key), set: async (key, value) => { rows.set(key, structuredClone(value)); } };
}
function item(id = 'notice-1', chatId = 'chat-1') {
  return { id, category: 'chat', title: 'Agent finished', body: 'Done', fingerprint: `chat:finished:${chatId}:run-1`, actionUrl: `/?panel=chat&chat=${chatId}` };
}
function transport(permission = 'granted') {
  const win = new EventTarget();
  win.top = win.self = win;
  win.Event = Event;
  win.location = { protocol: 'https:', origin };
  const calls = [];
  const delivered = [];
  const nativeSeen = new Set();
  win.cretliMobileTransport = {
    onmessage: null,
    postMessage(raw) {
      const request = JSON.parse(raw);
      calls.push(request);
      let ok = true;
      if (request.command === 'showNotification') {
        ok = request.origin === origin;
        if (ok && permission === 'granted' && !nativeSeen.has(request.notificationId)) delivered.push(request);
        if (ok) nativeSeen.add(request.notificationId);
      }
      queueMicrotask(() => win.cretliMobileTransport.onmessage({ data: JSON.stringify({ ...request, protocol: 1, platform: 'android', origin, ok, permission }) }));
    },
  };
  return { win, calls, delivered, revoke() { permission = 'denied'; } };
}
async function setup(t) {
  const db = persistence();
  const preferences = createPushPreferencesStore(db);
  await preferences.save('', { enabled: true });
  const native = transport();
  const bridge = createMobileBridge(native.win);
  await bridge.activate();
  t.after(() => bridge.dispose());
  let snapshot = { ok: true, revision: 0, items: [] };
  const server = createServer((req, res) => {
    assert.equal(req.url, '/api/notifications');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(snapshot));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const fetchList = async () => (await fetch(`http://127.0.0.1:${server.address().port}/api/notifications`)).json();
  const deps = { origin, bridge, persistence: db, preferences, endpoint: async () => '', fetchList };
  return { db, native, bridge, preferences, deps, create: () => createMobileNotificationRecovery(deps), update(value) { snapshot = value; } };
}

test('disconnected event returns as one durable item and one native notification; revisions and restart do not replay it', async (t) => {
  const ctx = await setup(t);
  let recovery = ctx.create();
  await recovery.recover();
  recovery.dispose();
  ctx.update({ ok: true, revision: 1, items: [item()] });
  recovery = ctx.create();
  const snapshot = await recovery.recover();
  assert.equal(snapshot.items.length, 1);
  assert.equal(ctx.native.delivered.length, 1);
  await Promise.all([recovery.recover(), recovery.recover()]);
  ctx.update({ ok: true, revision: 2, items: [item()] });
  await ctx.create().recover();
  // A server store reset may lower its revision; a new ID still gets delivered.
  ctx.update({ ok: true, revision: 0, items: [item(), item('notice-2')] });
  await ctx.create().recover();
  assert.deepEqual(ctx.native.delivered.map((row) => row.notificationId), ['notice-1', 'notice-2']);
  assert.equal(ctx.db.rows.get(`mobile-notifications-v1:${origin}`).revision, 0);
});

test('own endpoint preferences, device opt-out, event mute and chat mute suppress alerts; quiet hours keep a silent visible alert', async (t) => {
  const ctx = await setup(t);
  const endpoint = 'https://push.example/this-device';
  await ctx.preferences.save('https://push.example/other-device', { enabled: true });
  await ctx.preferences.save(endpoint, { enabled: false });
  assert.ok(ctx.db.rows.has(resolvePushPreferencesKey(endpoint)));
  ctx.update({ ok: true, revision: 1, items: [item()] });
  await createMobileNotificationRecovery({ ...ctx.deps, endpoint: async () => endpoint }).recover();
  assert.equal(ctx.native.delivered.length, 0);
  await ctx.preferences.save('', { enabled: false });
  ctx.update({ ok: true, revision: 2, items: [item('device-off')] });
  await ctx.create().recover();
  await ctx.preferences.save('', { enabled: true, events: { finished: false } });
  ctx.update({ ok: true, revision: 3, items: [item('event-off')] });
  await ctx.create().recover();
  await ctx.preferences.save('', { events: { finished: true } });
  await ctx.preferences.saveChatMuteRecord({ muted: ['chat-1'] });
  ctx.update({ ok: true, revision: 4, items: [item('chat-muted')] });
  await ctx.create().recover();
  assert.equal(ctx.native.delivered.length, 0);
  await ctx.preferences.saveChatMuteRecord({ muted: [] });
  await ctx.preferences.saveQuietHours({ enabled: true, start: '22:00', end: '07:00' });
  ctx.update({ ok: true, revision: 5, items: [item('quiet')] });
  await createMobileNotificationRecovery({ ...ctx.deps, now: () => new Date(2026, 0, 1, 23) }).recover();
  assert.equal(ctx.native.delivered.length, 1);
  assert.equal(ctx.native.delivered[0].silent, true);
});

test('notification target keeps exact chat and server; foreign and unsafe targets are rejected', async (t) => {
  const ctx = await setup(t);
  ctx.update({ ok: true, revision: 1, items: [item()] });
  await ctx.create().recover();
  assert.equal(ctx.native.delivered[0].origin, origin);
  assert.equal(ctx.native.delivered[0].chatId, 'chat-1');
  for (const actionUrl of ['https://other.example/?chat=stolen', '//other.example/?chat=stolen', '/\\other.example/?chat=stolen', '/?chat=bad%0Aid']) {
    assert.equal(mobileNotificationChat({ actionUrl }, origin), '');
  }
  await assert.rejects(ctx.bridge.showNotification({ origin: 'https://other.example', notificationId: 'bad' }));
  assert.equal(ctx.native.delivered.length, 1);
  const other = createMobileNotificationRecovery({ ...ctx.deps, origin: 'https://other.example', bridge: { showNotification: async () => {} } });
  await other.recover();
  assert.ok(ctx.db.rows.has('mobile-notifications-v1:https://other.example'));
});

test('permission denial and revocation never break recovery or reconnect; denied events are not replayed on later permission grant', async (t) => {
  const ctx = await setup(t);
  ctx.native.revoke();
  assert.equal((await ctx.bridge.requestNotificationPermission()).permission, 'denied');
  ctx.update({ ok: true, revision: 1, items: [item()] });
  assert.equal((await ctx.create().recover()).items.length, 1);
  await ctx.bridge.reconnect();
  await ctx.create().recover();
  assert.equal(ctx.native.delivered.length, 0);
  assert.equal(ctx.native.calls.filter((call) => call.command === 'showNotification').length, 1);
});

test('native settings select native permission path without VAPID; isolated service worker suppresses PWA duplicate', () => {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const subscription = read('app_front/features/pwa/pushSubscription.js');
  assert.match(subscription, /await setMobilePushEnabled\(native, enabled\)/);
  const sw = read('public/sw.js');
  assert.match(sw, /if \(await nativeOwner === true\) return/);
  assert.match(sw, /const nativeOwner = readDevicePreference\('mobile-native-notifications'\)/);
  const nativeSettings = read('app_front/core/mobilePushSettings.js');
  assert.doesNotMatch(nativeSettings, /vapid|subscribe\(/i);
  assert.match(read('app_front/core/mobileNotifications.js'), /set\('mobile-native-notifications', true\)/);
});

test('foreground and restored network refetch durable state; cold/warm taps navigate only the verified origin', async () => {
  const { initMobileNotifications } = await import('../app_front/core/mobileNotifications.js');
  const win = new EventTarget();
  win.document = new EventTarget();
  win.document.visibilityState = 'visible';
  const navigations = [];
  win.location = { origin, assign: (url) => navigations.push(url) };
  const db = persistence();
  const preferences = createPushPreferencesStore(db);
  await preferences.save('', { enabled: true });
  let target = { origin };
  let snapshot = { ok: true, revision: 0, items: [] };
  let fetches = 0;
  const posted = [];
  const bridge = {
    activate: async () => true,
    notificationTarget: async () => { const result = target; target = { origin }; return result; },
    showNotification: async (payload) => posted.push(payload),
  };
  const deps = { persistence: db, preferences, endpoint: async () => '', fetchList: async () => { fetches++; return snapshot; } };
  const waitFor = async (condition) => {
    for (let i = 0; i < 100 && !condition(); i++) await new Promise(setImmediate);
    assert.ok(condition(), 'asynchronous recovery completed');
  };
  let stop = initMobileNotifications(bridge, win, deps);
  await waitFor(() => fetches === 1);
  snapshot = { ok: true, revision: 1, items: [item()] };
  win.dispatchEvent(new Event('online'));
  await waitFor(() => posted.length === 1);
  win.document.dispatchEvent(new Event('visibilitychange'));
  await waitFor(() => fetches >= 3);
  assert.equal(posted.length, 1);
  snapshot = { ok: true, revision: 2, items: [item(), item('notice-2')] };
  win.dispatchEvent(new Event('cretli-notifications-changed'));
  await waitFor(() => posted.length === 2);
  target = { origin: 'https://other.example', chatId: 'foreign-chat' };
  win.dispatchEvent(new Event('online'));
  await waitFor(() => fetches >= 5);
  assert.deepEqual(navigations, []);
  target = { origin, chatId: 'warm-chat' };
  win.dispatchEvent(new Event('online'));
  await waitFor(() => navigations.length === 1);
  assert.equal(navigations[0], '/?panel=chat&chat=warm-chat');
  stop();
  target = { origin, chatId: 'cold-chat' };
  stop = initMobileNotifications(bridge, win, deps);
  await waitFor(() => navigations.length === 2);
  assert.equal(navigations[1], '/?panel=chat&chat=cold-chat');
  assert.equal(db.rows.get('mobile-native-notifications'), true);
  stop();
});

test('Admin alerts expire, deduplicate and only target the matching chat on the configured origin', async () => {
  const { initMobileNotifications } = await import('../app_front/core/mobileNotifications.js');
  const db = persistence();
  const preferences = createPushPreferencesStore(db);
  await preferences.save('', { enabled: true });
  const id = 'a'.repeat(36);
  const win = new EventTarget();
  const posted = [], urls = [];
  let tick;
  Object.assign(win, { document: new EventTarget(), location: { origin, assign: url => urls.push(url) },
    setInterval: fn => { tick = fn; return 1; }, clearInterval: () => {},
    fetch: async path => ({ ok: path === '/api/admin/history?alerts=1', json: async () => ({ items: [
      { id, chatId: 'demo', expiresAt: Date.now() + 50000, command: 'secret-command' },
      { id: 'b'.repeat(36), chatId: 'old', expiresAt: Date.now() - 1 },
    ] }) }),
  });
  const bridge = { supportsAdminPhone: true, activate: async () => true,
    notificationTarget: async () => ({ origin, chatId: 'demo', adminConsent: id }),
    showNotification: async payload => posted.push(payload) };
  const stop = initMobileNotifications(bridge, win, { persistence: db, preferences, endpoint: async () => '' });
  await new Promise(setImmediate);
  tick();
  await new Promise(setImmediate);
  stop();
  assert.deepEqual(urls, ['/?panel=chat&chat=demo&adminConsent=' + id]);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].notificationId, 'admin-' + id);
  assert.ok(!JSON.stringify(posted).includes('secret-command'));
});
