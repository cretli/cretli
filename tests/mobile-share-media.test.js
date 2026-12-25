import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMobileShareFlow, createMobileDraftReceiver, registerMobileComposer, mobileComposer } from '../app_front/core/mobileShare.js';
import { createMobileBridge, startMobileFeatures } from '../app_front/core/mobileBridge.js';
import { uploadAttachment } from '../app_front/core/mobileFileUpload.js';
import { initMobileMediaPermissions, prepareMobileAudio } from '../app_front/core/mobileMediaPermissions.js';

const origin = 'https://example.com';
const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
function native(type = 'text') {
  const content = type === 'image' ? new File(['picture'], 'photo.png', { type: 'image/png' }) : new File(['%PDF sample'], 'guide.pdf', { type: 'application/pdf' });
  let payload = { origin, token: 'share-1', text: type === 'text' ? 'Shared text' : '', files: type === 'text' ? [] : [content] };
  let selected = '', session = 'session-a', bound = session;
  const calls = [];
  const guard = (args) => {
    if (!payload || session !== bound || args.token !== payload.token || args.chatId !== selected) { payload = null; throw new Error('expired'); }
  };
  const bridge = {
    activate: async () => true,
    sharePending: async () => ({ ...payload, files: payload?.files.map((file) => ({ name: file.name, type: file.type, size: file.size })) }),
    shareConfirm: async (args) => { calls.push('confirm'); selected = args.chatId; guard(args); return { confirmed: true }; },
    shareValidate: async (args) => { guard(args); return { confirmed: true }; },
    shareRead: async (args) => { guard(args); calls.push('read'); return { base64: Buffer.from(await content.arrayBuffer()).subarray(args.offset, args.offset + 49152).toString('base64') }; },
    shareComplete: async () => { calls.push('complete'); payload = null; },
    shareCancel: async () => { calls.push('cancel'); payload = null; },
  };
  return { bridge, calls, has: () => Boolean(payload), changeSession() { session = 'session-b'; }, switchServer() { payload = null; }, restart() { payload = null; } };
}

for (const type of ['text', 'image', 'file']) test(`${type} waits for exact server/chat selection and confirmation, then uses existing attachment paths`, async () => {
  const state = native(type), attached = [], uploads = [];
  let confirm;
  const choose = () => new Promise((resolve) => { confirm = resolve; });
  const draft = { text: '', paths: [] };
  const release = registerMobileComposer('exact-chat', { isConnected: true }, createMobileDraftReceiver({
    isAvailable: () => true,
    upload: (file) => uploadAttachment(file, {
      image: async (input) => { uploads.push(['image', input.name]); return { ok: true, path: '/uploads/image.jpg' }; },
      video: null,
      generic: async (input) => { uploads.push(['generic', input.name]); return { ok: true, path: '/uploads/document.file.pdf' }; },
    }),
    attach: ({ path }) => draft.paths.push(path), appendText: (text) => { draft.text += text; }, focus: () => {},
  }));
  const flow = createMobileShareFlow({ bridge: state.bridge, origin, choose, deliver: async (value) => {
    await mobileComposer(value.chatId)(value);
    attached.push(value);
  } });
  const work = flow.receive();
  while (!confirm) await new Promise(setImmediate);
  assert.deepEqual(state.calls, []); assert.deepEqual(attached, []);
  confirm({ origin, chatId: 'exact-chat' }); await work;
  assert.equal(attached[0].chatId, 'exact-chat');
  assert.equal(attached[0].text, type === 'text' ? 'Shared text' : '');
  assert.deepEqual(uploads.map((row) => row[0]), type === 'text' ? [] : [type === 'image' ? 'image' : 'generic']);
  assert.equal(state.has(), false); assert.equal(state.calls[0], 'confirm');
  assert.equal(draft.text, type === 'text' ? 'Shared text' : '');
  assert.equal(draft.paths.length, type === 'text' ? 0 : 1);
  release(); assert.equal(mobileComposer('exact-chat'), null);
});

for (const method of ['activate', 'sharePending']) test(`failed ${method} probe stays silent and allows a later share`, async () => {
  const { bridge, calls } = native();
  const original = bridge[method];
  const errors = [];
  const flow = createMobileShareFlow({
    bridge, origin, choose: async () => ({ origin, chatId: 'target' }),
    deliver: async () => {}, onError: (error) => errors.push(error),
  });
  bridge[method] = async () => { throw new Error('timeout'); };
  await flow.receive();
  assert.deepEqual(errors, []);
  assert.deepEqual(calls, []);
  bridge[method] = original;
  await flow.receive();
  assert.deepEqual(calls, ['confirm', 'complete']);
});

test('cancel sends nothing, deletes payload; closing the page cancels a pending dialog', async () => {
  const state = native('file'); let delivered = 0;
  await createMobileShareFlow({ bridge: state.bridge, origin, choose: async () => null, deliver: async () => delivered++ }).receive();
  assert.deepEqual(state.calls, ['cancel']); assert.equal(state.has(), false); assert.equal(delivered, 0);
  const next = native('image'); let cancel;
  const flow = createMobileShareFlow({ bridge: next.bridge, origin, choose: (_payload, register) => new Promise((resolve) => { cancel = () => resolve(null); register(cancel); }), deliver: async () => delivered++ });
  const work = flow.receive(); while (!cancel) await new Promise(setImmediate);
  flow.dispose(); await work;
  assert.equal(next.has(), false); assert.equal(delivered, 0);
});

for (const action of ['switchServer', 'restart', 'changeSession']) test(`${action} invalidates pending payload before delivery`, async () => {
  const state = native('file'); let delivered = 0, errors = 0;
  const flow = createMobileShareFlow({ bridge: state.bridge, origin,
    choose: async () => { state[action](); return { origin, chatId: 'other-session-chat' }; },
    deliver: async () => delivered++, onError: () => errors++,
  });
  await flow.receive(); assert.equal(delivered, 0); assert.equal(state.has(), false); assert.equal(errors, 1);
});

test('foreign origin selection never confirms or uploads and repeated receives cannot duplicate delivery', async () => {
  const state = native(); let delivered = 0;
  const flow = createMobileShareFlow({ bridge: state.bridge, origin, choose: async () => ({ origin: 'https://other.example', chatId: 'chat' }), deliver: async () => delivered++ });
  await Promise.all([flow.receive(), flow.receive()]);
  assert.equal(delivered, 0); assert.deepEqual(state.calls, ['cancel']);
});

function transport() {
  const win = new EventTarget(); win.self = win.top = win; win.Event = Event;
  win.location = { origin, protocol: 'https:' }; const calls = [];
  win.cretliMobileTransport = { onmessage: null, postMessage(raw) {
    const call = JSON.parse(raw); calls.push(call);
    queueMicrotask(() => win.cretliMobileTransport.onmessage({ data: JSON.stringify({ ...call, origin, platform: 'android', protocol: 1, ok: true }) }));
  } };
  return { win, calls };
}
test('the features of the Crejt Cretli app start its page-side initializers and clipboard reading', async () => {
  const win = new EventTarget(); win.self = win.top = win; win.Event = Event;
  win.location = { origin, protocol: 'https:' };
  const features = ['configure', 'reconnect', 'openExternal', 'companion', 'notifications', 'media', 'clipboard', 'share'];
  win.cretliMobileTransport = { onmessage: null, postMessage(raw) {
    const call = JSON.parse(raw);
    queueMicrotask(() => win.cretliMobileTransport.onmessage({ data: JSON.stringify({ id: call.id, origin, platform: 'android', protocol: 1, ok: true, features }) }));
  } };
  const bridge = createMobileBridge(win);
  await bridge.activate();
  const started = [];
  await startMobileFeatures(bridge, ['notifications', 'share', 'media'].map((group) => [group, async () => () => { started.push(group); return () => {}; }]));
  assert.deepEqual(started, ['notifications', 'share', 'media']);
  assert.equal(typeof bridge.clipboardImages, 'function');
  assert.equal(bridge.usbAdbStatus, undefined);
  assert.equal(bridge.supports('adminPhone'), false);
  assert.equal(bridge.supports('chromeScan'), false);
  bridge.dispose();
});

test('audio authorization is on demand; a denied native call does not prevent later chat recovery', async () => {
  const { win, calls } = transport(), bridge = createMobileBridge(win);
  await bridge.activate(); assert.equal(calls.some((call) => call.command === 'mediaPrepare'), false);
  await prepareMobileAudio(bridge); assert.equal(calls.at(-1).kind, 'audio');
  win.cretliMobileTransport.postMessage = (raw) => {
    const call = JSON.parse(raw);
    queueMicrotask(() => win.cretliMobileTransport.onmessage({ data: JSON.stringify({ ...call, origin, platform: 'android', protocol: 1, ok: false, error: 'unauthenticated' }) }));
  };
  await assert.rejects(prepareMobileAudio(bridge));
  win.cretliMobileTransport = null;
  bridge.dispose();
  await prepareMobileAudio(null);
});

test('main-document file click requests authorization on demand, replays once, handles denied permission', async () => {
  class Input { type = 'file'; isConnected = true; clicks = 0; click() { this.clicks++; } }
  const win = { document: new EventTarget(), HTMLInputElement: Input, alert: () => alerts++ };
  const input = new Input(); input.ownerDocument = win.document;
  let calls = 0, alerts = 0, denied = false;
  const bridge = { prepareMedia: async (kind) => { assert.equal(kind, 'file'); calls++; if (denied) throw new Error('denied'); } };
  const stop = initMobileMediaPermissions(bridge, win);
  assert.equal(calls, 0);
  const click = () => { const event = new Event('click', { cancelable: true }); event.composedPath = () => [input]; win.document.dispatchEvent(event); return event; };
  assert.equal(click().defaultPrevented, true); await new Promise(setImmediate); assert.equal(input.clicks, 1);
  denied = true; click(); await new Promise(setImmediate); assert.equal(alerts, 1); assert.equal(input.clicks, 1);
  input.ownerDocument = {}; click(); await new Promise(setImmediate); assert.equal(calls, 2);
  stop();
});

test('manifest and production native guards enforce scoped storage, bounded content reads and main-frame auth', () => {
  const manifest = read('mobile/android/app/src/main/AndroidManifest.xml');
  for (const action of ['SEND', 'SEND_MULTIPLE']) assert.ok(manifest.includes(`android.intent.action.${action}`));
  for (const mime of ['text/plain', 'image/*', '*/*']) assert.ok(manifest.includes(`android:mimeType="${mime}"`));
  assert.doesNotMatch(manifest, /MANAGE_EXTERNAL_STORAGE|READ_EXTERNAL_STORAGE|WRITE_EXTERNAL_STORAGE|READ_MEDIA_|CAMERA/);
  assert.match(manifest, /RECORD_AUDIO/);
  const activity = read('mobile/android/app/src/main/java/com/cretli/mobile/MainActivity.java');
  assert.match(activity, /!mainFrame/); assert.match(activity, /authenticated\(origin, cookie\)/);
  assert.match(activity, /shares\.session\(origin, cookie\)/); assert.match(activity, /shares\.navigation\(\)/);
  const incoming = read('mobile/android/app/src/main/java/com/cretli/mobile/IncomingFiles.java');
  assert.match(incoming, /!"content"\.equals\(uri.getScheme\(\)\)/); assert.match(incoming, /total > MAX_BYTES/);
  const media = read('mobile/android/app/src/main/java/com/cretli/mobile/MobileMedia.java');
  assert.match(media, /ACTION_OPEN_DOCUMENT/); assert.match(media, /RESOURCE_AUDIO_CAPTURE/);
  assert.match(media, /activity\.authorizeMedia\(request.getOrigin\(\).toString\(\)/);
  assert.match(media, /audioUntil = 0/); assert.match(media, /fileUntil = 0/);
  const recorder = read('app_front/features/voice/recorder.js');
  assert.ok(recorder.indexOf('await prepareMobileAudio()') < recorder.indexOf('await navigator.mediaDevices.getUserMedia'));
  assert.match(recorder, /requestTranscription/);
});

test('production Java binding rejects session replacement, logout, server switch and revival after cancel', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const folder = mkdtempSync(join(tmpdir(), 'cretli-share-binding-'));
  try {
    const compile = spawnSync('javac', ['-d', folder, 'mobile/android/app/src/main/java/com/cretli/mobile/ShareBinding.java', 'mobile/android/app/src/main/java/com/cretli/mobile/ServerPolicy.java', 'tests/helpers/mobile/ShareBindingProbe.java'], { encoding: 'utf8' });
    assert.equal(compile.status, 0, compile.stderr);
    const result = spawnSync('java', ['-cp', folder, 'com.cretli.mobile.ShareBindingProbe'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /isolation ok/);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('production recorder transcribes through the existing voice API, releases revoked audio and recovers after denial', async (t) => {
  const { createMicRecorder } = await import('../app_front/features/voice/recorder.js');
  const original = Object.fromEntries(['window', 'navigator', 'FileReader', 'fetch'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  t.after(() => { for (const [key, descriptor] of Object.entries(original)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; } });
  let deny = false, track, stopped = 0;
  class Recorder {
    static isTypeSupported() { return true; }
    state = 'inactive'; mimeType = 'audio/webm';
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; this.ondataavailable?.({ data: new Blob(['voice']) }); this.onstop?.(); }
  }
  class Reader {
    readAsDataURL(blob) { void blob.arrayBuffer().then((bytes) => { this.result = `data:${blob.type};base64,${Buffer.from(bytes).toString('base64')}`; this.onload(); }); }
  }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { MediaRecorder: Recorder, setTimeout, clearTimeout, location: { search: '', origin } } });
  Object.defineProperty(globalThis, 'FileReader', { configurable: true, value: Reader });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { async getUserMedia() {
    if (deny) throw Object.assign(new Error('denied'), { name: 'NotAllowedError' });
    track = new EventTarget(); track.stop = () => stopped++;
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  } } } });
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), body: JSON.parse(options.body) });
    return new Response(JSON.stringify({ ok: true, text: 'Recognized speech' }), { headers: { 'content-type': 'application/json' } });
  };
  const states = [], recorder = createMicRecorder({ onStateChange: (recording) => states.push(recording) });
  assert.equal((await recorder.start()).ok, true);
  assert.deepEqual(await recorder.stop(), { ok: true, text: 'Recognized speech' });
  assert.equal(requests[0].url, '/api/voice/transcribe'); assert.equal(requests[0].body.base64, Buffer.from('voice').toString('base64'));
  deny = true; assert.equal((await recorder.start()).ok, false); assert.equal(recorder.isRecording(), false);
  deny = false; assert.equal((await recorder.start()).ok, true);
  track.dispatchEvent(new Event('ended')); assert.equal(recorder.isRecording(), false);
  assert.equal(states.at(-1), false); assert.ok(stopped >= 2);
  assert.equal((await recorder.start()).ok, true); recorder.cancel();
});


test('session loss during upload cannot commit partial files or text into a draft', async () => {
  let valid = true; const committed = [];
  const receive = createMobileDraftReceiver({ isAvailable: () => true,
    upload: async () => { valid = false; return { ok: true, path: '/uploads/orphan.file.pdf' }; },
    attach: (item) => committed.push(item), appendText: (text) => committed.push(text), focus: () => {},
  });
  await assert.rejects(receive({ text: 'private', files: [new File(['pdf'], 'guide.pdf')], validate: async () => { if (!valid) throw new Error('session changed'); } }));
  assert.deepEqual(committed, []);
});

test('shared text with several lines keeps them in the single-line composer', () => {
  // An <input> joins the lines of its value; setValue turns it into a textarea first.
  const receiver = read('app_front/features/sendBar/views/sendBar.js').match(/appendText: \(text\) => \{[\s\S]*?\n {4}\},/)[0];
  assert.match(receiver, /inputController\.setValue\(/);
  assert.doesNotMatch(receiver, /input\.value \+=/);
});
