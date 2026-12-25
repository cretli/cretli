import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyDeviceUse, decideDeviceUse, parseFocus, parseHomePackage, parseKeyguard } from '../lib/android/device-use.js';
import { androidError } from '../lib/android/adb.js';

const SERIAL = '192.168.1.20:5555';
const LAUNCHER = 'priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true\ncom.sec.android.app.launcher/.activities.LauncherActivity\n';
const awake = 'Power Manager State:\n  mWakefulness=Awake\n';
const asleep = 'mWakefulness=Asleep\n';
const unlocked = 'KeyguardServiceDelegate\n    showing=false\n    secure=true\n';
const insecure = 'KeyguardServiceDelegate\n    showing=false\n    secure=false\n';
const secureShown = 'KeyguardServiceDelegate\n    showing=true\n    secure=true\n';
const focus = (value) => `WINDOW MANAGER WINDOWS\n  mCurrentFocus=${value}\n  mFocusedApp=ActivityRecord{1 u0 x/.y t1}\n`;

/** Fake adb keyed by the dumpsys/cmd subcommand; records every argv. */
function fakeAdb(outputs) {
  const calls = [];
  const runner = async (file, args, options) => {
    calls.push({ file, args, options });
    const key = args.slice(3).join(' ');
    const value = Object.entries(outputs).find(([prefix]) => key.startsWith(prefix))?.[1];
    if (value instanceof Error) throw value;
    return Buffer.from(value ?? '');
  };
  return { runner, calls };
}

const classify = (outputs, options = {}) => {
  const adb = fakeAdb({ 'dumpsys power': awake, 'dumpsys window policy': unlocked, 'cmd package': LAUNCHER, ...outputs });
  return classifyDeviceUse(SERIAL, { runner: adb.runner, getAdbPath: () => '/sdk/adb', ...options }).then((r) => ({ ...r, calls: adb.calls }));
};

test('Remote Desktop in the foreground is busy', async () => {
  const r = await classify({ 'dumpsys window windows': focus('Window{a1b2 u0 com.microsoft.rdc.androidx/com.microsoft.a3rdc.ui.activities.SessionActivity}') });
  assert.equal(r.state, 'busy');
  assert.equal(r.foreground, 'com.microsoft.rdc.androidx');
});

test('default launcher and the tested package are free', async () => {
  assert.equal((await classify({ 'dumpsys window windows': focus('Window{a u0 com.sec.android.app.launcher/com.sec.android.app.launcher.activities.LauncherActivity}') })).state, 'free');
  const tested = focus('Window{a u0 com.crejt.shot/com.crejt.shot.MainActivity}');
  assert.equal((await classify({ 'dumpsys window windows': tested })).state, 'busy');
  const r = await classify({ 'dumpsys window windows': tested }, { allowPackages: ['com.crejt.shot'] });
  assert.equal(r.state, 'free'); assert.equal(r.reason, 'allowed-package');
});

test('empty or null mCurrentFocus is unknown (blocks)', async () => {
  for (const value of ['', 'null']) assert.equal((await classify({ 'dumpsys window windows': focus(value) })).state, 'unknown');
  assert.equal((await classify({ 'dumpsys window windows': 'garbage' })).state, 'unknown');
});

test('a dumpsys timeout or failure is unknown', async () => {
  const timeout = await classify({ 'dumpsys window windows': androidError('adb-timeout') });
  assert.equal(timeout.state, 'unknown'); assert.equal(timeout.reason, 'windows-adb-timeout');
  assert.equal((await classify({ 'dumpsys power': androidError('adb-failed') })).state, 'unknown');
  assert.equal((await classify({ 'dumpsys power': 'no wakefulness here' })).state, 'unknown');
  assert.equal((await classify({ 'dumpsys window policy': 'nothing' })).state, 'unknown');
});

test('a secure keyguard is locked, also while asleep', async () => {
  assert.equal((await classify({ 'dumpsys window policy': secureShown, 'dumpsys window windows': focus('Window{a u0 NotificationShade}') })).state, 'locked');
  assert.equal((await classify({ 'dumpsys power': asleep, 'dumpsys window policy': unlocked })).state, 'locked');
  assert.equal(parseKeyguard('mShowingLockscreen=true isKeyguardSecure=true').secure, true);
});

test('asleep without a secure keyguard is free', async () => {
  assert.equal((await classify({ 'dumpsys power': 'mWakefulness=Dozing', 'dumpsys window policy': insecure })).state, 'free');
});

test('system dialogs, shades and permission prompts are unknown', async () => {
  for (const value of ['Window{a u0 NotificationShade}', 'Window{a u0 com.google.android.permissioncontroller/com.android.permissioncontroller.permission.ui.GrantPermissionsActivity}', 'Window{a u0 com.android.systemui/com.android.systemui.media.MediaProjectionPermissionActivity}', 'Window{a u0 PopupWindow:1234}']) {
    const r = await classify({ 'dumpsys window windows': focus(value) });
    assert.equal(r.state, 'unknown', value); assert.equal(r.reason, 'system-window');
  }
});

test('probes use a fixed argv with the validated serial and never a shell string', async () => {
  const r = await classify({ 'dumpsys window windows': focus('Window{a u0 com.sec.android.app.launcher/.X}') });
  for (const { file, args } of r.calls) {
    assert.equal(file, '/sdk/adb');
    assert.deepEqual(args.slice(0, 3), ['-s', SERIAL, 'shell']);
    assert.ok(args.every((arg) => !/[;&|$`]/.test(arg)));
  }
  assert.deepEqual(r.calls.map((c) => c.args.slice(3).join(' ')).sort(), [
    'cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.HOME',
    'dumpsys power', 'dumpsys window policy', 'dumpsys window windows',
  ]);
  assert.equal((await classifyDeviceUse('x;id', { runner: async () => { throw new Error('must not run'); } })).state, 'unknown');
});

test('parsers handle home resolution and focus tokens', () => {
  assert.equal(parseHomePackage(LAUNCHER), 'com.sec.android.app.launcher');
  assert.equal(parseHomePackage('No activity found'), null);
  assert.deepEqual(parseFocus(focus('Window{a u0 com.a.b/.C}')), { kind: 'app', package: 'com.a.b' });
  assert.equal(decideDeviceUse({ power: awake, policy: insecure, windows: focus('Window{a u0 com.a.b/.C}'), home: null }).state, 'busy');
});

test('Android 13: mCurrentFocus missing from `windows` is read from `dumpsys window displays`', async () => {
  const r = await classify({ 'dumpsys window windows': 'WINDOW MANAGER WINDOWS (dumpsys window windows)\n  Window #0 Window{x u0 StatusBar}:\n', 'dumpsys window displays': focus('Window{7c5a974 u0 com.android.settings/com.android.settings.SubSettings}') });
  assert.equal(r.state, 'busy');
  assert.equal(r.foreground, 'com.android.settings');
  assert.ok(r.calls.some((c) => c.args.slice(3).join(' ') === 'dumpsys window displays'));
  const failed = await classify({ 'dumpsys window windows': 'no focus line', 'dumpsys window displays': androidError('adb-timeout') });
  assert.deepEqual([failed.state, failed.reason], ['unknown', 'displays-adb-timeout']);
  // Older Android with the line in `windows` does not run the extra probe.
  const old = await classify({ 'dumpsys window windows': focus('Window{a u0 com.sec.android.app.launcher/.X}') });
  assert.ok(!old.calls.some((c) => c.args.slice(3).join(' ') === 'dumpsys window displays'));
});

test('an app overlay titled with its bare package belongs to that app (tested app overlay is free)', async () => {
  const overlay = focus('Window{b0e488f u0 com.crejt.shot}');
  assert.deepEqual(parseFocus(overlay), { kind: 'app', package: 'com.crejt.shot' });
  const busy = await classify({ 'dumpsys window windows': overlay });
  assert.deepEqual([busy.state, busy.foreground], ['busy', 'com.crejt.shot']);
  assert.equal((await classify({ 'dumpsys window windows': overlay }, { allowPackages: ['com.crejt.shot'] })).state, 'free');
  // System UI overlays stay system windows.
  assert.equal((await classify({ 'dumpsys window windows': focus('Window{a u0 com.android.systemui}') })).reason, 'system-window');
});

test('Android 16/17: KeyguardServiceDelegate without `secure=` uses `showing=` and `dumpsys trust` fallback', async () => {
  const a17Unlocked = 'KeyguardServiceDelegate\n      showing=false\n      occluded=false\n      deviceHasKeyguard=true\n';
  const a17Showing = 'KeyguardServiceDelegate\n      showing=true\n      occluded=false\n      deviceHasKeyguard=true\n';
  const a17NoKeyguard = 'KeyguardServiceDelegate\n      showing=false\n      deviceHasKeyguard=false\n';
  const launcherFocus = focus('Window{a u0 com.sec.android.app.launcher/.activities.LauncherActivity}');
  const chromeFocus = focus('Window{a u0 com.android.chrome/org.chromium.chrome.browser.ChromeTabbedActivity}');
  const trustUnlocked = 'Trust manager state:\n User "Owner" (id=0, flags=0x4c13) (current): trustState=TRUSTED, deviceLocked=0\n';
  const trustLocked = 'Trust manager state:\n User "Owner" (id=0, flags=0x4c13) (current): trustState=UNTRUSTED, deviceLocked=1\n';

  // Awake + showing=false does not need `dumpsys trust`.
  const free = await classify({ 'dumpsys window policy': a17Unlocked, 'dumpsys window windows': launcherFocus });
  assert.deepEqual([free.state, free.reason], ['free', 'launcher']);
  assert.ok(!free.calls.some((c) => c.args.slice(3).join(' ') === 'dumpsys trust'));

  const busy = await classify({ 'dumpsys window policy': a17Unlocked, 'dumpsys window windows': chromeFocus });
  assert.deepEqual([busy.state, busy.reason, busy.foreground], ['busy', 'foreground-app', 'com.android.chrome']);

  // Showing keyguard without `secure=` is locked.
  const shown = await classify({ 'dumpsys window policy': a17Showing, 'dumpsys window windows': focus('Window{a u0 NotificationShade}') });
  assert.equal(shown.state, 'locked');

  // Asleep without `secure=` consults `dumpsys trust` (and falls back to `deviceHasKeyguard`).
  const asleepLocked = await classify({ 'dumpsys power': asleep, 'dumpsys window policy': a17Unlocked, 'dumpsys trust': trustLocked });
  assert.deepEqual([asleepLocked.state, asleepLocked.reason], ['locked', 'keyguard-secure']);
  assert.ok(asleepLocked.calls.some((c) => c.args.slice(3).join(' ') === 'dumpsys trust'));

  const asleepTrusted = await classify({ 'dumpsys power': asleep, 'dumpsys window policy': a17Unlocked, 'dumpsys trust': trustUnlocked });
  assert.deepEqual([asleepTrusted.state, asleepTrusted.reason], ['free', 'asleep']);

  const asleepConservative = await classify({ 'dumpsys power': asleep, 'dumpsys window policy': a17Unlocked, 'dumpsys trust': '' });
  assert.deepEqual([asleepConservative.state, asleepConservative.reason], ['locked', 'keyguard-secure']);

  const asleepNoKeyguard = await classify({ 'dumpsys power': asleep, 'dumpsys window policy': a17NoKeyguard, 'dumpsys trust': '' });
  assert.deepEqual([asleepNoKeyguard.state, asleepNoKeyguard.reason], ['free', 'asleep']);
});

test('Samsung SM-T510 Android 11 wakefulness still requires keyguard and foreground checks', async () => {
  const samsung = {
    'dumpsys power': '  getWakefulnessLocked()=Awake\r\n  mWakefulnessChanging=false\r\nDisplay Power: state=ON',
    'dumpsys window windows': focus('Window{f5e8e6 u0 com.android.settings/com.android.settings.SubSettings}'),
  };
  assert.equal((await classify(samsung)).state, 'busy');
  assert.equal((await classify({ ...samsung, 'dumpsys window policy': secureShown })).state, 'locked');
  for (const power of ['getWakefulnessLocked()=Unknown', 'Display Power: state=ON', 'mWakefulnessChanging=false']) {
    assert.equal((await classify({ ...samsung, 'dumpsys power': power })).state, 'unknown');
  }
  assert.equal((await classify({ ...samsung, 'dumpsys power': 'getWakefulnessLocked()=Asleep' })).state, 'locked');
});
