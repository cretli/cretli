import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMobileBridge } from '../app_front/core/mobileBridge.js';
import { AndroidUsbHelperState } from '../app_front/features/devices/androidUsbHelperState.js';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function flattenKeys(obj, prefix = '') {
  const keys = [];
  for (const [k, v] of Object.entries(obj || {})) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) keys.push(...flattenKeys(v, full));
    else keys.push(full);
  }
  return keys.sort();
}

test('mobileBridge exposes usbAdbStatus/Start/Retry/Reset/OpenUsbSettings commands over protocol 1', async () => {
  const win = new EventTarget();
  win.self = win.top = win;
  win.Event = Event;
  win.location = { protocol: 'https:', origin: 'https://example.com' };
  const sent = [];
  win.cretliMobileTransport = {
    postMessage(raw) {
      const msg = JSON.parse(raw);
      sent.push(msg);
      queueMicrotask(() => {
        win.cretliMobileTransport.onmessage({
          data: JSON.stringify({
            id: msg.id,
            protocol: 1,
            platform: 'android',
            origin: win.location.origin,
            ok: true,
            opened: msg.command === 'usbAdbOpenUsbSettings' ? true : undefined,
            status: msg.command === 'usbAdbReset' ? 'waiting_device' : 'ready',
            ip: msg.command === 'usbAdbReset' ? '' : '192.168.1.42',
            port: 5555,
          }),
        });
      });
    },
    onmessage: null,
  };
  const bridge = createMobileBridge(win);
  assert.equal(await bridge.activate(), true);
  const status = await bridge.usbAdbStatus();
  assert.equal(status.ip, '192.168.1.42');
  await bridge.usbAdbStart();
  await bridge.usbAdbRetry();
  const cleared = await bridge.usbAdbReset();
  assert.equal(cleared.status, 'waiting_device');
  const opened = await bridge.usbAdbOpenUsbSettings();
  assert.equal(opened.opened, true);
  assert.deepEqual(
    sent.map((m) => m.command),
    ['activate', 'usbAdbStatus', 'usbAdbStart', 'usbAdbRetry', 'usbAdbReset', 'usbAdbOpenUsbSettings'],
  );
  bridge.dispose();
});

test('AndroidUsbHelperState tracks native stages and registers ready IP with server once per stamp', async () => {
  const registered = [];
  const bridge = {
    isAndroid: true,
    usbAdbStatus: async () => ({ supported: true, status: 'waiting_device', error: '', ip: '', port: 5555, model: '', serialno: '', usbDevice: '', updatedAt: 0 }),
    usbAdbStart: async () => ({ supported: true, status: 'waiting_rsa', error: '', ip: '', port: 5555, model: '', serialno: '', usbDevice: 'Xiaomi Pad 4', updatedAt: 0 }),
    usbAdbRetry: async () => ({ supported: true, status: 'connecting', error: '', ip: '', port: 5555, model: '', serialno: '', usbDevice: 'Xiaomi Pad 4', updatedAt: 0 }),
    usbAdbReset: async () => ({ supported: true, status: 'waiting_device', error: '', ip: '', port: 5555, model: '', serialno: '', usbDevice: '', updatedAt: 0 }),
  };
  const apiCalls = [];
  const state = new AndroidUsbHelperState({
    bridge,
    apiFactory: ({ workspaceFolder }) => ({
      registerTcpip: async (payload) => {
        apiCalls.push({ workspaceFolder, payload });
        return { endpoint: `${payload.host}:${payload.port}`, state: 'connected', registered: 'created' };
      },
    }),
    onRegistered: (r) => registered.push(r),
  });
  state.setWorkspace('/work/demo');
  await state.refresh();
  assert.equal(state.status, 'waiting_device');

  await state.start();
  assert.equal(state.status, 'waiting_rsa');
  assert.equal(state.busy, true);

  state.applyNativeState({
    supported: true,
    status: 'ready',
    error: '',
    ip: '192.168.1.42',
    port: 5555,
    model: 'MI PAD 4',
    serialno: 'SER01',
    usbDevice: 'Xiaomi Pad 4',
    updatedAt: 1700000000000,
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(state.registerState, 'connected');
  assert.equal(apiCalls.length, 1);
  assert.deepEqual(apiCalls[0], {
    workspaceFolder: '/work/demo',
    payload: { host: '192.168.1.42', port: 5555, name: 'MI PAD 4', serialno: 'SER01' },
  });
  assert.equal(registered.length, 1);

  // Duplicate event with the same updatedAt must not re-POST.
  state.applyNativeState({
    supported: true,
    status: 'ready',
    error: '',
    ip: '192.168.1.42',
    port: 5555,
    model: 'MI PAD 4',
    serialno: 'SER01',
    usbDevice: 'Xiaomi Pad 4',
    updatedAt: 1700000000000,
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(apiCalls.length, 1);

  await state.reset();
  assert.equal(state.status, 'waiting_device');
  assert.equal(state.ip, '');
});

test('i18n androidUsb keys match between en and pl, and manifest declares optional USB host + ADB filter', () => {
  assert.deepEqual(flattenKeys(en.androidUsb), flattenKeys(pl.androidUsb));
  assert.ok(flattenKeys(en.androidUsb).length >= 20);

  const manifest = readFileSync(join(root, 'mobile/android/app/src/main/AndroidManifest.xml'), 'utf8');
  assert.match(manifest, /android\.hardware\.usb\.host.*android:required="false"/);
  assert.match(manifest, /android\.hardware\.usb\.action\.USB_DEVICE_ATTACHED/);
  assert.match(manifest, /@xml\/usb_adb_device_filter/);

  const filter = readFileSync(join(root, 'mobile/android/app/src/main/res/xml/usb_adb_device_filter.xml'), 'utf8');
  assert.match(filter, /class="255"/);
  assert.match(filter, /subclass="66"/);
  assert.match(filter, /protocol="1"/);
});

test('AndroidUsbHelperState resumes native updates after dispose + activate (element re-attach)', () => {
  const state = new AndroidUsbHelperState({ bridge: { isAndroid: true } });
  const ready = { supported: true, status: 'waiting_rsa', error: '', ip: '', port: 5555, model: '', serialno: '', usbDevice: '', updatedAt: 1 };
  state.dispose();
  state.applyNativeState(ready);
  assert.notEqual(state.status, 'waiting_rsa', 'disposed state ignores updates');
  state.activate();
  state.applyNativeState(ready);
  assert.equal(state.status, 'waiting_rsa');
  const source = readFileSync(join(root, 'app_front/features/devices/androidUsbHelper.js'), 'utf8');
  assert.match(source, /connectedCallback\(\)[\s\S]*this\.state\.activate\(\)/);
});

test('AndroidUsbHelperState maps no_usb_device role hint, USB power flag, and optional settings intent', async () => {
  let openResult = { opened: true };
  let openCalls = 0;
  let changeCount = 0;
  const bridge = {
    isAndroid: true,
    usbAdbStatus: async () => ({
      supported: true,
      status: 'no_usb_device',
      error: '',
      ip: '',
      port: 5555,
      model: '',
      serialno: '',
      usbDevice: '',
      usbPowerPlugged: true,
      canOpenUsbSettings: true,
      updatedAt: 0,
    }),
    usbAdbOpenUsbSettings: async () => {
      openCalls += 1;
      return openResult;
    },
  };
  const state = new AndroidUsbHelperState({ bridge, changed: () => { changeCount += 1; } });
  assert.equal(state.showUsbRoleHint, false);
  assert.equal(state.showOpenUsbSettings, false);

  await state.refresh();
  assert.equal(state.status, 'no_usb_device');
  assert.equal(state.statusTone, 'warning');
  assert.equal(state.busy, false);
  assert.equal(state.usbPowerPlugged, true);
  assert.equal(state.showUsbRoleHint, true);
  assert.equal(state.showOpenUsbSettings, true);

  assert.equal(await state.openUsbSettings(), true);
  assert.equal(openCalls, 1);
  assert.equal(state.showOpenUsbSettings, true);

  // If the system intent fails to launch, degrade gracefully to text-only guidance.
  openResult = { opened: false };
  const before = changeCount;
  assert.equal(await state.openUsbSettings(), false);
  assert.equal(state.canOpenUsbSettings, false);
  assert.equal(state.showOpenUsbSettings, false);
  assert.ok(changeCount > before);

  // When the user switches the port role and a device attaches, the role hint disappears.
  state.applyNativeState({
    supported: true,
    status: 'device_attached',
    error: '',
    ip: '',
    port: 5555,
    model: '',
    serialno: '',
    usbDevice: 'Xiaomi Pad 4',
    usbPowerPlugged: false,
    canOpenUsbSettings: true,
    updatedAt: 0,
  });
  assert.equal(state.showUsbRoleHint, false);
  assert.equal(state.showOpenUsbSettings, false);
});

test('androidUsbHelper view renders USB role guidance, battery warning, and conditional settings button', () => {
  const source = readFileSync(join(root, 'app_front/features/devices/androidUsbHelper.js'), 'utf8');
  assert.match(source, /renderUsbRoleHint\(\)/);
  assert.match(source, /data-usb-role-hint/);
  assert.match(source, /data-usb-power-plugged/);
  assert.match(source, /data-usb-battery-warning/);
  assert.match(source, /data-usb-adb-open-settings/);
  assert.match(source, /s\.showOpenUsbSettings/);
  assert.match(source, /androidUsb\.roleHint\.title/);
  assert.match(source, /androidUsb\.roleHint\.steps/);
  assert.match(source, /androidUsb\.roleHint\.batteryWarning/);
  assert.match(source, /androidUsb\.roleHint\.openSettings/);

  assert.ok(en.androidUsb.status.no_usb_device);
  assert.ok(pl.androidUsb.status.no_usb_device);
  assert.match(pl.androidUsb.roleHint.steps, /Ładuj podł\. urządzenie/);
  assert.match(pl.androidUsb.roleHint.batteryWarning, /baterii/i);
  assert.match(en.androidUsb.roleHint.steps, /Charge connected device/);
  assert.match(en.androidUsb.roleHint.batteryWarning, /battery/i);
});

test('USB setup lives in Android device settings only and refreshes the fleet', () => {
  const read = (file) => readFileSync(join(root, 'app_front/features/devices', file), 'utf8');
  assert.doesNotMatch(read('androidPanel.js'), /cr-android-usb-helper/);
  assert.match(read('androidDeviceSettings.js'), /getMobileBridge\(\)\?\.usbAdbStatus[\s\S]*<cr-android-usb-helper[\s\S]*@cr-android-usb-registered=.*loadFleet/);
});

test('USB device without ADB needs debugging guidance, not a power role change', () => {
  const state = new AndroidUsbHelperState();
  state.applyNativeState({ status: 'waiting_device', hasUsbDevice: true, ip: 'example.com' });
  assert.equal(state.status, 'no_adb_interface');
  assert.equal(state.showUsbRoleHint, false);
  assert.equal(state.endpoint, '');
  state.applyNativeState({ status: 'no_usb_device', hasUsbDevice: false });
  assert.equal(state.showUsbRoleHint, true);
  state.applyNativeState({ status: 'waiting_device', supported: false });
  assert.equal(state.error, 'usb-host-unsupported');
});

test('restored USB address requires explicit registration and ignores a late result after a workspace change', async () => {
  let calls = 0;
  let notified = false;
  const pending = Promise.withResolvers();
  const state = new AndroidUsbHelperState({
    apiFactory: () => ({ registerTcpip: () => { calls++; return pending.promise; } }),
    onRegistered: () => { notified = true; },
  });
  state.setWorkspace('first');
  state.applyNativeState({ status: 'ready', restored: true, ip: 'example.com', updatedAt: 123 });
  assert.equal(calls, 0);
  assert.equal(state.statusTone, '');
  const registration = state.registerCurrent();
  assert.equal(calls, 1);
  state.setWorkspace('second');
  pending.resolve({ state: 'connected' });
  await registration;
  assert.equal(state.registerState, '');
  assert.equal(notified, false);
});

test('returning from USB settings does not overwrite a newer permission event', async () => {
  const pending = Promise.withResolvers();
  const state = new AndroidUsbHelperState({ bridge: { isAndroid: true, usbAdbStatus: () => pending.promise } });
  const refresh = state.refresh();
  state.applyNativeState({ status: 'requesting_permission' });
  pending.resolve({ status: 'no_usb_device' });
  await refresh;
  assert.equal(state.status, 'requesting_permission');
});

test('USB installation marks the registered device before asking the server to connect', async () => {
  const calls = [];
  const state = new AndroidUsbHelperState({
    bridge: { isAndroid: true, usbAdbInstall: async (folder) => {
      calls.push(folder);
      return { status: 'downloading' };
    } },
    apiFactory: () => ({
      registerTcpip: async () => { calls.push('register'); return { device: { id: 'dev' }, state: 'offline' }; },
      enableHelper: async (id, serial) => calls.push([id, serial]),
      connectDevice: async (id) => {
        calls.push(id);
        return { results: [{ state: 'connected', serial: '192.168.1.12:44000' }] };
      },
    }),
  });
  state.setWorkspace('/a');
  state.applyNativeState({ status: 'device_attached', canInstall: true });
  await state.install();
  assert.equal(state.busy, true);
  state.applyNativeState({ status: 'ready', ip: '192.168.1.12', serialno: 'TEST123', installedWorkspace: '/a', updatedAt: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['/a', 'register', ['dev', 'TEST123'], 'dev']);
  assert.equal(state.registerState, 'connected');
  assert.equal(state.registerEndpoint, '192.168.1.12:44000');
});

test('USB helper installation cannot register in a different workspace', async () => {
  const state = new AndroidUsbHelperState({ apiFactory: () => assert.fail('wrong workspace') });
  state.setWorkspace('/b');
  state.applyNativeState({ status: 'ready', ip: '192.168.1.12', installedWorkspace: '/a' });
  assert.equal(state.registerError, 'workspace-changed');
});

test('failed USB helper marking can be retried without another APK install', async () => {
  let marks = 0;
  let connects = 0;
  const state = new AndroidUsbHelperState({
    apiFactory: () => ({
      registerTcpip: async () => ({ device: { id: 'dev' } }),
      enableHelper: async () => { if (!marks++) throw Object.assign(new Error(), { code: 'device-mismatch' }); },
      connectDevice: async () => { connects++; return { results: [{ state: 'connected' }] }; },
    }),
  });
  state.setWorkspace('/a');
  state.applyNativeState({ status: 'ready', ip: '192.168.1.12', serialno: 'TEST123', installedWorkspace: '/a' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([state.registerStep, state.registerError, connects], ['marking', 'device-mismatch', 0]);
  await state.registerCurrent();
  assert.deepEqual([state.registerState, marks, connects], ['connected', 2, 1]);
});

test('plain ADB can be re-enabled after reboot without clearing the previous endpoint', async () => {
  let starts = 0;
  const state = new AndroidUsbHelperState({
    bridge: {
      isAndroid: true,
      usbAdbStatus: async () => ({}),
      usbAdbStart: async () => { starts++; return { status: 'connecting' }; },
    },
  });
  const ready = { status: 'ready', ip: '192.168.1.12', updatedAt: 1 };
  state.applyNativeState(ready);
  assert.equal(state.showAdbStart, false);
  state.applyNativeState({ ...ready, usbDevice: 'Tablet', canInstall: false });
  assert.equal(state.showAdbStart, true);
  state.applyNativeState({ status: 'device_attached', usbDevice: 'Tablet', canInstall: true });
  assert.equal(state.endpoint, '');
  assert.equal(state.showAdbStart, true);
  assert.equal(starts, 0);
  await state.start();
  assert.equal(starts, 1);
  assert.equal(state.showAdbStart, false);
});

test('USB re-enumeration cannot cancel registration or lose the provisioned serial', async () => {
  const pending = Promise.withResolvers();
  const marked = [];
  const state = new AndroidUsbHelperState({
    apiFactory: () => ({
      registerTcpip: () => pending.promise,
      enableHelper: async (id, serial) => marked.push([id, serial]),
      connectDevice: async () => ({ results: [{ state: 'connected' }] }),
    }),
  });
  state.setWorkspace('/a');
  state.applyNativeState({ status: 'ready', ip: '192.168.1.12', serialno: 'TEST123', installedWorkspace: '/a', updatedAt: 1 });
  for (const status of ['waiting_device', 'device_attached', 'connecting', 'ready']) {
    state.applyNativeState({ status, installedWorkspace: '', updatedAt: 2 });
  }
  pending.resolve({ device: { id: 'dev' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(marked, [['dev', 'TEST123']]);
  assert.equal(state.registerState, 'connected');
});

test('USB installer requires native support and explains port exposure and missing resources', () => {
  const state = new AndroidUsbHelperState({ bridge: { isAndroid: true, usbAdbInstall: async () => {} } });
  state.applyNativeState({ status: 'device_attached', canInstall: false });
  assert.equal(state.canInstall, false);
  state.applyNativeState({ status: 'error', installingHelper: true, portMayHaveOpened: true, error: 'usb-device-missing' });
  assert.equal(state.portMayHaveOpened, true);
  for (const { androidUsb } of [pl, en]) {
    assert.match(androidUsb.status.device_attached, /5555/);
    assert.match(androidUsb.portWarning, /5555.*RSA/);
    assert.match(androidUsb.portNotRequested, /5555/);
    assert.match(androidUsb.portUnknown, /Magisk/);
    assert.match(androidUsb.errors['helper-apk-missing'], /CRETLI_DEVICE_HELPER_APK/);
    assert.match(androidUsb.errors['usb-device-missing'], /USB/);
  }
});
