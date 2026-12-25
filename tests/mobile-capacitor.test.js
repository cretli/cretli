import './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createMobileBridge, initMobileBridge, startMobileFeatures } from '../app_front/core/mobileBridge.js';
import { rememberCompanionForgotten } from '../app_front/core/mobileCompanion.js';
import { createMicRecorder, isMediaRecorderAvailable, isNativeMicBlocked } from '../app_front/features/voice/recorder.js';
import { readPushState, setPushEnabled } from '../app_front/features/pwa/pushSubscription.js';
import { noteLiveInAppSignal, noteNotificationCenterSignal } from '../app_front/features/pwa/inAppSignals.js';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (path) => readFileSync(join(root, path), 'utf8');
const nativeRoot = 'mobile/android/app/src/main/java/com/cretli/mobile/';
const classes = mkdtempSync(join(tmpdir(), 'cretli-mobile-policy-'));
after(() => rmSync(classes, { recursive: true, force: true }));
const javac = spawnSync('javac', ['-d', classes, join(root, nativeRoot, 'ServerPolicy.java'), join(root, 'tests/helpers/mobile/ServerPolicyProbe.java')], { encoding: 'utf8' });
const hasJava = javac.error?.code !== 'ENOENT';
if (hasJava) assert.equal(javac.status, 0, javac.stderr);
function policy(...args) {
  const result = spawnSync('java', ['-cp', classes, 'com.cretli.mobile.ServerPolicyProbe', ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('native server validation rejects unsafe or ambiguous endpoints', { skip: !hasJava && 'JDK not installed' }, () => {
  for (const value of ['', 'foo', 'http://example.com', 'file:///index.html', 'javascript:alert(1)', 'https:example.com', 'https:///example.com', '//example.com', 'https://user@example.com', 'https://user:secret@example.com', 'https://example.com/path', 'https://example.com?token=a', 'https://example.com#fragment', 'https://example.com:', 'https://example.com:0', 'https://example.com:65536', 'https://example.com:-1', 'https://example.com\\evil', 'https://exa mple.com', 'https://example.com\n.evil', 'https://localhost', 'https://localhost:443', 'https://example.com/%2e%2e', 'https://example.com@evil.example']) {
    assert.equal(policy('parse', value), 'REJECTED', value);
  }
  assert.equal(policy('parse', '  HTTPS://EXAMPLE.COM:443/  '), 'https://example.com');
  assert.equal(policy('parse', 'https://your-pc:3011'), 'https://your-pc:3011');
  assert.equal(policy('parse', 'https://[::1]:3011/'), 'https://[::1]:3011');
  assert.equal(policy('parse', 'https://127.0.0.1:3011'), 'https://127.0.0.1:3011');
});

test('native bridge requires exact HTTPS origin, main frame and authenticated session', { skip: !hasJava && 'JDK not installed' }, () => {
  const server = 'https://example.com';
  for (const target of ['https://example.com/login', 'https://EXAMPLE.COM:443/chat/abc']) assert.equal(policy('trusted', target, server), 'true');
  for (const target of ['https://evil.example', 'https://example.com.evil.example', 'https://example.com:444', 'http://example.com', 'https://user@example.com', 'data:text/html,abc', 'about:blank', 'invalid']) {
    assert.equal(policy('trusted', target, server), 'false', target);
    assert.equal(policy('bridge', target, server, 'true', 'true'), 'false', target);
  }
  assert.equal(policy('bridge', server, server, 'true', 'true'), 'true');
  assert.equal(policy('bridge', server, server, 'false', 'true'), 'false');
  assert.equal(policy('bridge', server, server, 'true', 'false'), 'false');
});

test('external URL routing accepts only credential-free HTTP(S)', { skip: !hasJava && 'JDK not installed' }, () => {
  for (const url of ['https://example.com/path?a=b#c', 'http://example.com/path']) assert.equal(policy('external', url), 'true');
  for (const url of ['intent://example.com', 'javascript:alert(1)', 'data:text/html,a', 'file:///a', 'https://user:pass@example.com', 'https://example.com:70000', '//example.com', 'https://example.com\\a']) assert.equal(policy('external', url), 'false');
});

test('persistent session profiles isolate servers including ports and bootstrap', { skip: !hasJava && 'JDK not installed' }, () => {
  const a = policy('profile', 'https://example.com');
  assert.match(a, /^cretli-[a-f0-9]{64}$/);
  assert.equal(policy('profile', 'HTTPS://EXAMPLE.COM:443/'), a);
  assert.notEqual(policy('profile', 'https://example.com:3011'), a);
  assert.notEqual(policy('profile', 'https://other.example'), a);
  assert.notEqual(a, 'Default');
  const activity = read(nativeRoot + 'MainActivity.java');
  assert.match(activity, /destroyRemote\(\);\s*server = next/);
  assert.match(activity, /WebViewCompat.setProfile\(remote, ServerPolicy.profile\(server\)\)/);
  assert.match(activity, /cookies\.flush\(\)/);
  assert.match(activity, /generation\+\+/);
  assert.match(activity, /generation != captured/);
  assert.match(activity, /load != document/);
  assert.match(activity, /remote\.stopLoading\(\)/);
  assert.match(activity, /remote\.destroy\(\)/);
  assert.match(activity, /getSharedPreferences\("cretli-mobile"/);
  assert.match(activity, /putString\("server", server\)\.commit\(\)/);
  assert.match(activity, /getString\("server", ""\)/);
});

test('Android and Capacitor configuration enforce HTTPS without TLS overrides', () => {
  const config = JSON.parse(read('mobile/capacitor.config.json'));
  assert.equal(config.webDir, 'bootstrap');
  assert.equal(config.server.cleartext, false);
  assert.equal(config.server.url, undefined);
  assert.equal(config.server.allowNavigation, undefined);
  assert.equal(config.android.allowMixedContent, false);
  assert.equal(config.android.webContentsDebuggingEnabled, false);
  const security = read('mobile/android/app/src/main/res/xml/network_security_config.xml');
  assert.match(security, /cleartextTrafficPermitted="false"/);
  assert.match(security, /certificates src="system"/);
  assert.match(security, /certificates src="user"/);
  assert.doesNotMatch(security, /debug-overrides|overridePins|cleartextTrafficPermitted="true"/);
  const manifest = read('mobile/android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android:usesCleartextTraffic="false"/);
  assert.match(manifest, /android:networkSecurityConfig="@xml\/network_security_config"/);
  assert.match(manifest, /android:allowBackup="false"/);
  assert.doesNotMatch(manifest, /MANAGE_EXTERNAL_STORAGE|READ_EXTERNAL_STORAGE|WRITE_EXTERNAL_STORAGE/);
  const activity = read(nativeRoot + 'MainActivity.java');
  assert.match(activity, /handler.cancel\(\)/);
  assert.doesNotMatch(activity, /handler.proceed|setHostnameVerifier|setSSLSocketFactory|addJavascriptInterface|SslErrorHandler.*proceed/);
  assert.match(activity, /MIXED_CONTENT_NEVER_ALLOW/);
  assert.match(activity, /setAllowFileAccess\(false\)/);
  assert.match(activity, /setAllowContentAccess\(false\)/);
  assert.match(activity, /Collections.singleton\(server\)/);
  assert.match(activity, /!mainFrame/);
  assert.match(activity, /setInstanceFollowRedirects\(false\)/);
  assert.match(activity, /ServerPolicy.bridgeAllowed/);
  assert.match(activity, /auth.has\("authRequired"\)/);
  assert.match(activity, /request.isForMainFrame\(\) && request.hasGesture\(\)/);
  assert.match(activity, /if \(!userGesture\) return false/);
  const bootstrap = read(nativeRoot + 'CretliBootstrapPlugin.java');
  assert.match(bootstrap, /"https:\/\/localhost\/".equals\(getBridge\(\).getWebView\(\).getUrl\(\)\)/);
});

function fakeWindow() {
  const win = new EventTarget();
  win.self = win.top = win;
  win.Event = Event;
  win.location = { protocol: 'https:', origin: 'https://example.com' };
  const requests = [];
  win.cretliMobileTransport = { postMessage: (raw) => requests.push(JSON.parse(raw)), onmessage: null };
  function reply(patch = {}) {
    const request = requests.at(-1);
    win.cretliMobileTransport.onmessage({ data: JSON.stringify({ id: request.id, protocol: 1, platform: 'android', origin: win.location.origin, ok: true, ...patch }) });
  }
  return { win, requests, reply };
}

test('adapter is inert in browser/PWA and untrusted child frames', async () => {
  const browser = createMobileBridge(undefined);
  assert.equal(browser.isAndroid, false);
  assert.equal(await browser.activate(), false);
  await assert.rejects(browser.configureServer(), { code: 'unavailable' });
  const { win } = fakeWindow();
  win.top = {};
  assert.equal(createMobileBridge(win).isAndroid, false);
  win.top = win;
  win.location.protocol = 'http:';
  assert.equal(createMobileBridge(win).isAndroid, false);
});

test('adapter verifies protocol, origin and session before native actions', async () => {
  const { win, requests, reply } = fakeWindow();
  const bridge = createMobileBridge(win);
  await assert.rejects(bridge.configureServer(), { code: 'unauthenticated' });
  let activation = bridge.activate();
  reply({ origin: 'https://evil.example' });
  await assert.rejects(activation, { code: 'incompatible' });
  activation = bridge.activate();
  reply({ protocol: 2 });
  await assert.rejects(activation, { code: 'incompatible' });
  activation = bridge.activate();
  reply({ ok: false, error: 'unauthenticated' });
  await assert.rejects(activation, { code: 'unauthenticated' });
  activation = bridge.activate(); reply();
  assert.equal(await activation, true);
  const change = bridge.configureServer();
  assert.equal(requests.at(-1).command, 'configure');
  reply(); await change;
  const external = bridge.openExternal('https://other.example/docs');
  assert.equal(requests.at(-1).url, 'https://other.example/docs');
  reply(); await external;
  for (const url of ['file:///tmp/a', 'javascript:alert(1)', 'https://user:pass@example.com']) await assert.rejects(bridge.openExternal(url), { code: 'invalid' });
  bridge.dispose();
});

test('resume invokes existing recovery handlers and dispose cancels pending calls', async () => {
  const { win, reply } = fakeWindow();
  const bridge = createMobileBridge(win);
  let resumes = 0;
  win.addEventListener('online', () => resumes++);
  win.dispatchEvent(new Event('cretli-mobile-resume'));
  assert.equal(resumes, 0);
  const activation = bridge.activate(); reply(); await activation;
  win.dispatchEvent(new Event('cretli-mobile-resume'));
  assert.equal(resumes, 1);
  const reconnect = bridge.reconnect(); reply(); await reconnect;
  const pending = bridge.configureServer();
  win.dispatchEvent(new Event('pagehide'));
  await assert.rejects(pending, { code: 'disposed' });
  assert.equal(win.cretliMobileTransport.onmessage, null);
  win.dispatchEvent(new Event('cretli-mobile-resume'));
  assert.equal(resumes, 1);
  await assert.rejects(bridge.reconnect(), { code: 'unavailable' });
});

test('malformed or unknown replies are ignored; transport failures reject cleanly', async () => {
  const { win, reply } = fakeWindow();
  const bridge = createMobileBridge(win);
  const activation = bridge.activate();
  win.cretliMobileTransport.onmessage({ data: 'not json' });
  win.cretliMobileTransport.onmessage({ data: 'null' });
  reply({ id: 'unknown' });
  reply(); await activation;
  win.cretliMobileTransport.postMessage = () => { throw new Error('closed'); };
  await assert.rejects(bridge.configureServer(), { code: 'unavailable' });
  bridge.dispose();
});

test('bootstrap copy and native error states use both shared i18n dictionaries', () => {
  assert.deepEqual(Object.keys(en.mobile).sort(), Object.keys(pl.mobile).sort());
  for (const dictionary of [en.mobile, pl.mobile]) {
    for (const key of ['offline', 'tls', 'configure', 'retry', 'invalid', 'unsupported', 'incompatible', 'switchHint']) assert.ok(dictionary[key]?.trim());
  }
  const html = read('mobile/bootstrap/index.html');
  for (const match of html.matchAll(/data-i18n="([^"]+)"/g)) assert.ok(en.mobile[match[1]], match[1]);
  assert.match(html, /connect-src 'none'/);
  const activity = read(nativeRoot + 'MainActivity.java');
  assert.match(activity, /showConfiguration\("offline"\)/);
  assert.match(activity, /showConfiguration\("tls"\)/);
  assert.match(activity, /onAvailable\(Network network\)/);
  assert.match(activity, /onResume\(\)/);
  assert.match(activity, /cretli-mobile-resume/);
  assert.match(read('app_front/app/appShell/authBoot.js'), /initMobileBridge\(\)/);
  const ignore = read('mobile/.gitignore');
  for (const entry of ['node_modules/', 'android/**/build/', 'android/.gradle/', 'android/local.properties']) assert.ok(ignore.includes(entry));
});

test('native network resume still reaches recovery after a transient native authentication failure', async () => {
  const { win, reply } = fakeWindow();
  const bridge = createMobileBridge(win);
  let resumes = 0;
  win.addEventListener('online', () => resumes++);
  const activation = bridge.activate(); reply(); await activation;
  const failed = bridge.notificationPermission();
  reply({ ok: false, error: 'unauthenticated' });
  await assert.rejects(failed, { code: 'unauthenticated' });
  win.dispatchEvent(new Event('cretli-mobile-resume'));
  assert.equal(resumes, 1);
  const reactivation = bridge.activate(); reply(); await reactivation;
  const permission = bridge.notificationPermission(); reply({ permission: 'granted' });
  assert.equal((await permission).permission, 'granted');
  bridge.dispose();
});

test('phone pairing activates on demand and rechecks authorization after a transient error', async () => {
  const { win, requests, reply } = fakeWindow();
  win.document = { documentElement: { dataset: { theme: 'dark' } } };
  const bridge = createMobileBridge(win);
  for (let attempt = 0; attempt < 2; attempt++) {
    const pairing = bridge.pairAdminPhone();
    assert.equal(requests.at(-1).command, 'activate');
    reply({ adminPhone: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests.at(-1).command, 'adminPhone');
    assert.equal(requests.at(-1).pair, true);
    assert.equal(requests.at(-1).theme, 'dark');
    if (!attempt) {
      reply({ ok: false, error: 'unauthenticated' });
      await assert.rejects(pairing, { code: 'unauthenticated' });
    } else {
      reply();
      await pairing;
    }
  }
  bridge.dispose();
});

/** Fake initializers that record which page-side features were started. */
function recordingInitializers() {
  const started = [];
  const stopped = [];
  const initializers = ['notifications', 'share', 'media'].map((group) => [group, async () => () => {
    started.push(group);
    return () => stopped.push(group);
  }]);
  return { initializers, started, stopped };
}

async function activatedBridge(activation = {}) {
  const fake = fakeWindow();
  const bridge = createMobileBridge(fake.win);
  const pending = bridge.activate();
  fake.reply(activation);
  await pending;
  return { ...fake, bridge };
}

test('activation features limit automatic initializers and optional entry points', async () => {
  const { bridge } = await activatedBridge({ features: ['configure', 'reconnect', 'openExternal', 'companion'] });
  const { initializers, started } = recordingInitializers();
  await startMobileFeatures(bridge, initializers);
  assert.deepEqual(started, []);
  assert.equal(bridge.supports('companion'), true);
  for (const group of ['notifications', 'share', 'media', 'clipboard', 'usbAdb', 'adminPhone', 'chromeScan', 'companionBubble']) {
    assert.equal(bridge.supports(group), false, group);
  }
  assert.equal(bridge.clipboardImages, undefined);
  assert.equal(bridge.usbAdbStatus, undefined);
  bridge.dispose();
});

test('an app without a features list keeps every initializer and entry point', async () => {
  const { bridge } = await activatedBridge();
  const { initializers, started, stopped } = recordingInitializers();
  await startMobileFeatures(bridge, initializers);
  assert.deepEqual(started, ['notifications', 'share', 'media']);
  assert.equal(typeof bridge.clipboardImages, 'function');
  assert.equal(typeof bridge.usbAdbStatus, 'function');
  assert.equal(bridge.supports('adminPhone'), true);
  bridge.dispose();
  assert.deepEqual(stopped, started);
});

test('an unsupported command leaves the bridge active so pairing still succeeds', async () => {
  const { bridge, requests, reply } = await activatedBridge({ features: ['companion', 'companionBubble'] });
  const refused = bridge.companionBubble();
  reply({ ok: false, error: 'unsupported' });
  await assert.rejects(refused, { code: 'unsupported' });
  const failed = bridge.pairCompanion('000000');
  reply({ ok: false, error: 'invalid-code' });
  await assert.rejects(failed, { code: 'invalid-code' });
  const pairing = bridge.pairCompanion('123456');
  assert.equal(requests.at(-1).command, 'companionPair');
  reply({ device: { id: 'd1' } });
  assert.equal((await pairing).device.id, 'd1');
  for (const code of ['unauthenticated', 'incompatible']) {
    const activation = bridge.activate(); reply(); await activation;
    const denied = bridge.companionStatus();
    reply({ ok: false, error: code });
    await assert.rejects(denied, { code });
    const sent = requests.length;
    const next = bridge.companionStatus();
    assert.deepEqual(requests.slice(sent).map((request) => request.command), ['activate']);
    reply({ ok: false, error: code });
    await assert.rejects(next, { code });
    assert.equal(requests.length, sent + 1, 'the command was not sent without a session');
  }
  bridge.dispose();
});

test('settings hide the entry points of groups the app does not implement', () => {
  const settings = (name) => read(`app_front/features/settings/${name}.js`);
  assert.match(settings('chromeExtSettings'), /supports\('chromeScan'\) === false \? nothing : html`<cr-bar-button data-role="scan-phone"/);
  assert.match(settings('companionSettings'), /supports\('companionBubble'\) === false \? nothing : html`<cr-bar-button data-role="companion-bubble"/);
  assert.match(settings('companionSettings'), /bridge\.supports\('companion'\)/);
  assert.match(settings('adminSetup'), /mobile && mobile\.supports\('adminPhone'\) \? html`/);
});

test('push toggle and in-app signals use the native path only when the app delivers notifications', async (t) => {
  const { win, requests, reply } = fakeWindow();
  const previous = globalThis.window;
  const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const stored = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => stored.set(key, String(value)),
      removeItem: (key) => stored.delete(key),
    },
  });
  // A forgotten phone does not pair itself, so only the push commands of this test reach the app.
  rememberCompanionForgotten(true);
  globalThis.window = win;
  const bridge = initMobileBridge();
  t.after(() => {
    bridge.dispose();
    globalThis.window = previous;
    if (storageDescriptor) Object.defineProperty(globalThis, 'localStorage', storageDescriptor);
    else delete globalThis.localStorage;
  });
  const commands = () => requests.map((request) => request.command);
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  // Read during boot; the first activation fails, so the features are still unknown.
  const early = readPushState();
  await tick();
  assert.deepEqual(commands(), ['activate']);
  reply({ ok: false, error: 'unreachable' });
  await tick();
  assert.deepEqual(commands(), ['activate', 'activate'], 'the queued read reactivates first');
  reply({ features: ['companion'] });
  assert.equal((await early).state, 'unsupported');
  const toggled = await setPushEnabled(true);
  assert.equal(toggled.ok, false);
  assert.equal(toggled.state, 'unsupported');
  assert.equal(noteLiveInAppSignal({}).reason, 'not-initialized');
  assert.equal(noteNotificationCenterSignal({}).reason, 'not-initialized');
  assert.deepEqual(commands(), ['activate', 'activate']);

  // An app without a features list keeps the native notification path.
  const again = bridge.activate();
  reply();
  await again;
  assert.equal(noteLiveInAppSignal({}).reason, 'native-android');
  assert.equal(noteNotificationCenterSignal({}).reason, 'native-android');
  const state = readPushState();
  await tick();
  assert.equal(commands().at(-1), 'notificationPermission');
  reply({ permission: 'denied' });
  assert.equal((await state).supported, true);
  const enable = setPushEnabled(true);
  await tick();
  assert.equal(commands().at(-1), 'requestNotificationPermission');
  reply({ permission: 'denied' });
  assert.equal((await enable).state, 'blocked');

  // The same running app without `media`: the recorder neither prepares nor opens the microphone.
  let opened = 0;
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { mediaDevices: { getUserMedia: async () => { opened++; throw new Error('no device'); } } },
  });
  t.after(() => Object.defineProperty(globalThis, 'navigator', navigatorDescriptor));
  win.MediaRecorder = class {};
  assert.equal(isMediaRecorderAvailable(), true, 'an app without features keeps the recorder');
  const recorder = createMicRecorder();
  const narrowed = bridge.activate();
  reply({ features: ['companion'] });
  await narrowed;
  const sent = requests.length;
  assert.equal(isNativeMicBlocked(), true);
  assert.equal(isMediaRecorderAvailable(), false);
  assert.equal((await recorder.start()).ok, false);
  assert.equal(opened, 0);
  assert.equal(requests.length, sent);
});

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

test('a failed auth check does not switch the bridge off', async () => {
  const { bridge, requests, reply } = await activatedBridge({ features: ['companion'] });
  const failed = bridge.companionStatus();
  reply({ ok: false, error: 'unreachable' });
  await assert.rejects(failed, { code: 'unreachable' });
  const sent = requests.length;
  const again = bridge.companionStatus();
  assert.deepEqual(requests.slice(sent).map((request) => request.command), ['companionStatus']);
  reply({ paired: false });
  assert.equal((await again).paired, false);
  bridge.dispose();
});

test('a failed first activation is repeated on resume and before a command', async () => {
  for (const trigger of ['resume', 'command']) {
    const { win, requests, reply } = fakeWindow();
    const bridge = createMobileBridge(win);
    let announced = 0;
    win.addEventListener('cretli-mobile-features', () => announced++);
    const first = bridge.activate();
    reply({ ok: false, error: 'unreachable' });
    await assert.rejects(first, { code: 'unreachable' });
    assert.equal(bridge.supports('media'), true, 'features are still unknown');

    let command;
    if (trigger === 'resume') win.dispatchEvent(new Event('cretli-mobile-resume'));
    else command = bridge.companionStatus();
    assert.equal(requests.at(-1).command, 'activate');
    assert.equal(requests.length, 2);
    reply({ features: ['companion'] });
    await bridge.settled();
    assert.equal(bridge.supports('media'), false);
    assert.equal(announced, 1);
    if (command) {
      await nextTurn();
      assert.equal(requests.at(-1).command, 'companionStatus');
      reply({ paired: true });
      assert.equal((await command).paired, true);
    }
    bridge.dispose();
  }
});

test('concurrent commands on an inactive bridge share one activation', async () => {
  const { bridge, requests, reply } = await activatedBridge({ features: ['companion'] });
  const denied = bridge.companionStatus();
  reply({ ok: false, error: 'unauthenticated' });
  await assert.rejects(denied, { code: 'unauthenticated' });
  const sent = requests.length;
  const calls = [bridge.companionStatus(), bridge.forgetCompanion()];
  assert.equal(requests.length, sent + 1);
  reply({ features: ['companion'] });
  await nextTurn();
  assert.deepEqual(requests.slice(sent + 1).map((request) => request.command), ['companionStatus', 'companionForget']);
  bridge.dispose();
  for (const call of calls) await assert.rejects(call, { code: 'disposed' });
});

test('without the media group the microphone is not offered or opened', async () => {
  const blocked = await activatedBridge({ features: ['companion'] });
  assert.equal(isNativeMicBlocked(blocked.bridge), true);
  blocked.bridge.dispose();
  const legacy = await activatedBridge();
  assert.equal(isNativeMicBlocked(legacy.bridge), false);
  legacy.bridge.dispose();
  assert.equal(isNativeMicBlocked(null), false);
});

test('other voice entry points are gated by the media group', () => {
  const source = (path) => read(`app_front/features/${path}.js`);
  assert.match(source('voice/recorder'), /if \(isNativeMicBlocked\(\)\) return false;/);
  assert.match(source('voice/recorder'), /if \(isNativeMicBlocked\(\)\) return \{ ok: false/);
  assert.match(source('sendBar/sendBarMedia'), /micBtn\.style\.display = blocked \? 'none' : ''/);
  assert.match(source('sendBar/sendBarMedia'), /camera\.style\.display = getMobileBridge\(\)\?\.supports\('media'\) === false/);
  assert.match(source('voice/voiceModeButton'), /button\.style\.display = isNativeMicBlocked\(\) \? 'none' : ''/);
  assert.match(source('car/cr-car-view'), /isNativeMicBlocked\(\) \? nothing : html`<button[^`]*data-testid="car-mic"/);
});

test('commands queued before activation respect the feature list it brings', async () => {
  const { win, requests, reply } = fakeWindow();
  const bridge = createMobileBridge(win);
  const first = bridge.activate();
  reply({ ok: false, error: 'unreachable' });
  await assert.rejects(first, { code: 'unreachable' });
  assert.equal(typeof bridge.clipboardImages, 'function', 'unknown features offer everything');
  const queued = [
    bridge.prepareMedia('audio'), bridge.notificationPermission(), bridge.clipboardImages(),
    bridge.companionStatus(),
  ];
  reply({ features: ['companion'] });
  for (const call of queued.slice(0, 3)) await assert.rejects(call, { code: 'unsupported' });
  assert.deepEqual(requests.map((request) => request.command), ['activate', 'activate', 'companionStatus']);
  reply({ paired: false });
  assert.equal((await queued[3]).paired, false);
  assert.equal(bridge.clipboardImages, undefined);
  await assert.rejects(bridge.sharePending(), { code: 'unsupported' });
  assert.equal(requests.length, 3);
  bridge.dispose();
});

test('a command whose reactivation fails reports that error and is not sent', async () => {
  const { win, requests, reply } = fakeWindow();
  const bridge = createMobileBridge(win);
  const first = bridge.activate();
  reply({ ok: false, error: 'unreachable' });
  await assert.rejects(first, { code: 'unreachable' });
  const queued = bridge.prepareMedia('audio');
  reply({ ok: false, error: 'unreachable' });
  await assert.rejects(queued, { code: 'unreachable' });
  assert.deepEqual(requests.map((request) => request.command), ['activate', 'activate']);
  bridge.dispose();
});

test('views painted from the feature list repaint when a late activation changes it', () => {
  const source = (path) => read(`app_front/features/${path}.js`);
  assert.match(source('settings/adminSetup'), /const paint = \(\) => render\(html`[\s\S]*addEventListener\(MOBILE_FEATURES_EVENT, paint\)/);
  assert.match(source('settings/chromeExtSettings'), /addEventListener\?\.\(MOBILE_FEATURES_EVENT, paint\)/);
  assert.match(source('settings/companionSettings'), /addEventListener\?\.\(MOBILE_FEATURES_EVENT/);
  assert.match(source('car/cr-car-view'), /addEventListener\(MOBILE_FEATURES_EVENT/);
  assert.match(source('devices/androidDeviceSettings'), /addEventListener\(MOBILE_FEATURES_EVENT/);
});
