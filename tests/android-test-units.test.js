import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseInstrumentationOutput } from '../lib/android/instrumentation-parser.js';
import { analyzeLogcat, parseCrashedA11y, shellQuote } from '../lib/android/test-runner.js';
import { parseBadging, readApkInfo, resolveWorkspaceApk, validateTestConfig, loadTestConfig } from '../lib/android/test-config.js';
import { runFlow, parseUiNodes, findNode, centerOf, toScreen, screenFromNodes, validateFlowSteps } from '../lib/android/test-flow.js';
import { createAndroidTestHistory } from '../lib/android/test-history.js';
import { resolveAapt2, resolveBuildTools } from '../lib/apk/service.js';

const temp = (t, prefix) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const status = (cls, name, code, extra = []) => [`INSTRUMENTATION_STATUS: class=${cls}`, `INSTRUMENTATION_STATUS: test=${name}`, ...extra, `INSTRUMENTATION_STATUS_CODE: ${code}`];

test('am instrument -r parser: pass, fail, error, ignored, assumption failure', () => {
  const out = [
    ...status('a.T', 'ok', 1), ...status('a.T', 'ok', 0),
    ...status('a.T', 'bad', 1), ...status('a.T', 'bad', -2, ['INSTRUMENTATION_STATUS: stack=java.lang.AssertionError: expected', '\tat a.T.bad(T.java:10)']),
    ...status('a.T', 'err', 1), ...status('a.T', 'err', -1, ['INSTRUMENTATION_STATUS: stack=java.lang.NullPointerException']),
    ...status('a.T', 'skip', 1), ...status('a.T', 'skip', -3),
    ...status('a.T', 'assume', 1), ...status('a.T', 'assume', -4),
    'INSTRUMENTATION_RESULT: stream=', 'FAILURES!!!', 'Tests run: 5,  Failures: 1', 'INSTRUMENTATION_CODE: -1',
  ].join('\n');
  const r = parseInstrumentationOutput(out);
  assert.equal(r.status, 'failed');
  assert.deepEqual(r.summary, { tests: 5, passed: 1, failures: 1, errors: 1, skipped: 1, assumptionFailures: 1, crashed: 0 });
  assert.deepEqual(r.testcases.map((c) => c.status), ['passed', 'failed', 'error', 'ignored', 'assumption-failure']);
  assert.match(r.testcases[1].stack, /AssertionError[\s\S]*T\.java:10/);
  assert.equal(r.processCrashed, false);
});

test('am instrument -r parser: crash of the test process', () => {
  const out = [...status('a.T', 'ok', 1), ...status('a.T', 'ok', 0), ...status('a.T', 'dies', 1),
    'INSTRUMENTATION_RESULT: shortMsg=Process crashed.', 'INSTRUMENTATION_CODE: 0'].join('\n');
  const r = parseInstrumentationOutput(out);
  assert.equal(r.status, 'crash');
  assert.equal(r.processCrashed, true);
  assert.deepEqual(r.testcases.at(-1), { classname: 'a.T', name: 'dies', status: 'crash', stack: 'Process crashed.' });
  const clean = parseInstrumentationOutput([...status('a.T', 'ok', 1), ...status('a.T', 'ok', 0), 'INSTRUMENTATION_CODE: -1'].join('\n'));
  assert.equal(clean.status, 'passed');
  assert.equal(parseInstrumentationOutput('INSTRUMENTATION_FAILED: com.x.test/androidx.test.runner.AndroidJUnitRunner').status, 'crash');
});

test('logcat analysis: own crash in the crash buffer, ANR from system_server, foreign crash ignored', () => {
  const text = [
    '01-01 00:00:00.000  999  999 E AndroidRuntime: FATAL EXCEPTION: main',
    '01-01 00:00:00.000  999  999 E AndroidRuntime: Process: com.other, PID: 999',
    '01-01 00:00:01.000 4321 4321 E AndroidRuntime: FATAL EXCEPTION: main',
    '01-01 00:00:01.000 4321 4321 E AndroidRuntime: Process: com.example.app:remote, PID: 4321',
    '01-01 00:00:02.000 1000 1100 E ActivityManager: ANR in com.example.app (com.example.app/.Main)',
    '01-01 00:00:03.000 1000 1100 E ActivityManager: ANR in com.example.apple',
  ].join('\n');
  const r = analyzeLogcat(text, 'com.example.app');
  assert.equal(r.crashes.length, 1);
  assert.match(r.crashes[0].excerpt, /com\.example\.app:remote/);
  assert.equal(r.anrs.length, 1);
  assert.doesNotMatch(r.packageText, /com\.other/);
  assert.deepEqual(parseCrashedA11y('Crashed services:{com.example.app/.A11y}'), ['com.example.app/.A11y']);
  assert.deepEqual(parseCrashedA11y('Crashed services:{}'), []);
  assert.equal(shellQuote("a'b"), "'a'\\''b'");
});

test('aapt2 badging: package, minSdk, launch activity and native ABIs; shared aapt2 helper', async (t) => {
  const info = parseBadging([
    "package: name='com.example.app' versionCode='12' versionName='1.2.0' platformBuildVersionName='14'",
    "minSdkVersion:'24'", "launchable-activity: name='com.example.app.MainActivity'  label='App' icon=''",
    "native-code: 'arm64-v8a' 'x86_64'", "alt-native-code: 'armeabi-v7a'",
  ].join('\n'));
  assert.deepEqual(info, { package: 'com.example.app', versionCode: '12', versionName: '1.2.0', minSdk: 24, launchActivity: 'com.example.app.MainActivity', nativeAbis: ['arm64-v8a', 'x86_64', 'armeabi-v7a'] });
  assert.equal(parseBadging("package: name='a.b'\nsdkVersion:'21'").minSdk, 21);
  await assert.rejects(() => readApkInfo('/x.apk', { resolve: () => resolveAapt2(['/nonexistent-sdk']) }), { code: 'apk-tools-missing' });
  await assert.rejects(() => readApkInfo('/x.apk', { resolve: () => '/nonexistent/aapt2' }), { code: 'apk-tools-missing' });
  // aapt2 alone is enough for the runner; publishing still needs apksigner too.
  const sdk = temp(t, 'android-sdk-');
  const tools = path.join(sdk, 'build-tools', '34.0.0');
  fs.mkdirSync(tools, { recursive: true });
  fs.writeFileSync(path.join(tools, 'aapt2'), '');
  assert.equal(resolveAapt2([sdk]), path.join(tools, 'aapt2'));
  assert.throws(() => resolveBuildTools([sdk]), { code: 'apk-tools-missing' });
  fs.writeFileSync(path.join(tools, 'apksigner'), '');
  assert.deepEqual(resolveBuildTools([sdk]), { aapt2: path.join(tools, 'aapt2'), apksigner: path.join(tools, 'apksigner') });
});

test('config validation and APK path checks', async (t) => {
  const base = { build: [['./gradlew', 'assembleDebug']], apks: { app: 'a.apk' }, suites: { s: { type: 'smoke' } } };
  const ok = validateTestConfig(base);
  assert.equal(ok.keepAwake, true, 'keepAwake defaults on');
  assert.equal(ok.disableAnimations, false);
  assert.equal(validateTestConfig({ ...base, keepAwake: false }).keepAwake, false);
  const profile = validateTestConfig({ ...base, profiles: { debug: { variant: 'debug', task: ':app:assembleDebug', apk: 'out/app.apk', package: 'com.example.app', activity: 'com.example.app.Main', api: '24', abi: 'arm64-v8a', language: 'pl-PL', theme: 'dark' } } }).profiles.debug;
  assert.deepEqual(profile, { variant: 'debug', task: ':app:assembleDebug', apk: 'out/app.apk', package: 'com.example.app', activity: 'com.example.app.Main', api: '24', abi: 'arm64-v8a', language: 'pl-PL', theme: 'dark' });
  for (const bad of [
    { ...base, build: 'gradle assemble' }, { ...base, build: [[]] }, { ...base, extra: 1 },
    { ...base, apks: { app: '/abs.apk' } }, { ...base, suites: { s: { type: 'shell' } } },
    { ...base, suites: { s: { type: 'instrumentation', args: { numShards: '2' } } } },
    { ...base, suites: { s: { type: 'instrumentation', args: { k: 'a;rm -rf /' } } } },
    { ...base, permissions: ['android.permission.CAMERA; reboot'] },
    { ...base, suites: { s: { type: 'flow', steps: [{ action: 'shell', cmd: 'reboot' }] } } },
    { ...base, profiles: { bad: { task: 'assembleDebug' } } },
    { ...base, profiles: { bad: { apk: '../escape.apk' } } },
  ]) assert.throws(() => validateTestConfig(bad), { code: 'invalid-test-config' }, JSON.stringify(bad));
  const ws = temp(t, 'android-ws-');
  const root = fs.realpathSync(ws);
  fs.mkdirSync(path.join(root, 'out'));
  fs.writeFileSync(path.join(root, 'out', 'app.apk'), 'apk');
  fs.writeFileSync(path.join(root, 'out', 'app.txt'), 'x');
  const outside = temp(t, 'android-outside-');
  fs.writeFileSync(path.join(outside, 'evil.apk'), 'apk');
  fs.symlinkSync(path.join(outside, 'evil.apk'), path.join(root, 'out', 'link.apk'));
  fs.symlinkSync(path.join(root, 'out', 'app.apk'), path.join(root, 'out', 'inner.apk'));
  assert.equal(await resolveWorkspaceApk(root, 'out/app.apk'), path.join(root, 'out', 'app.apk'));
  assert.equal(await resolveWorkspaceApk(root, 'out/inner.apk'), path.join(root, 'out', 'app.apk'), 'a symlink inside the workspace is fine');
  await assert.rejects(() => resolveWorkspaceApk(root, 'out/link.apk'), { code: 'apk-outside-workspace' });
  await assert.rejects(() => resolveWorkspaceApk(root, '../x.apk'), { code: 'apk-outside-workspace' });
  await assert.rejects(() => resolveWorkspaceApk(root, 'out/app.txt'), { code: 'apk-extension-invalid' });
  await assert.rejects(() => resolveWorkspaceApk(root, 'out/missing.apk'), { code: 'apk-not-found' });
  // The config file itself must not be a symlink.
  fs.mkdirSync(path.join(root, '.cretli'));
  fs.writeFileSync(path.join(outside, 'cfg.json'), JSON.stringify(base));
  fs.symlinkSync(path.join(outside, 'cfg.json'), path.join(root, '.cretli', 'android-test.json'));
  await assert.rejects(() => loadTestConfig(root), { code: 'test-config-outside-workspace' });
  fs.rmSync(path.join(root, '.cretli', 'android-test.json'));
  fs.writeFileSync(path.join(root, '.cretli', 'android-test.json'), JSON.stringify(base));
  const loaded = await loadTestConfig(root);
  assert.match(loaded.hash, /^[a-f0-9]{64}$/);
  fs.writeFileSync(path.join(root, '.cretli', 'android-test.json'), JSON.stringify(base) + ' ');
  assert.notEqual((await loadTestConfig(root)).hash, loaded.hash, 'any byte change changes the consent key');
});

const PHONE = '<hierarchy rotation="0"><node text="" bounds="[0,0][1080,2400]"><node text="Allow" resource-id="android:id/button1" bounds="[600,1500][900,1600]"/><node text="Start now" content-desc="go" bounds="[100,200][300,260]"/></node></hierarchy>';
const TABLET = '<hierarchy rotation="1"><node text="" bounds="[0,0][2560,1600]"/></hierarchy>';

/** Fake flow context over a fixed UI dump. */
function flowCtx(xml, { dumps } = {}) {
  const shell = [];
  let dumpCalls = 0;
  return {
    shell,
    get dumpCalls() { return dumpCalls; },
    ctx: {
      shell: async (args) => { shell.push(args.join(' ')); return args[0] === 'dumpsys' ? 'mCurrentFocus=Window{1 u0 com.example.app/.Main}' : ''; },
      execOut: async () => { dumpCalls++; const next = dumps?.shift(); return Buffer.from(next ?? `${xml}\nUI hierchary dumped to: /dev/tty`); },
      launch: async () => { shell.push('launch'); },
      screenshot: async (name) => `screenshots/${name}.png`,
      setOrientation: async (r) => { shell.push(`rotation ${r}`); },
      sleep: async () => {},
    },
  };
}

test('flow: tap {text} hits the centre of the bounds; relative coordinates on phone and tablet', async () => {
  const nodes = parseUiNodes(PHONE);
  assert.deepEqual(centerOf(findNode(nodes, { text: 'Start now' })), { x: 200, y: 230 });
  assert.deepEqual(centerOf(findNode(nodes, { id: 'button1' })), { x: 750, y: 1550 });
  assert.deepEqual(centerOf(findNode(nodes, { desc: 'go' })), { x: 200, y: 230 });
  assert.deepEqual(toScreen(screenFromNodes(nodes), 0.5, 0.5), { x: 540, y: 1200 });
  assert.deepEqual(toScreen(screenFromNodes(parseUiNodes(TABLET)), 0.5, 0.25), { x: 1280, y: 400 });
  const phone = flowCtx(PHONE);
  const r = await runFlow([{ action: 'tap', text: 'start now' }, { action: 'tap', x: 1, y: 1 }], phone.ctx);
  assert.equal(r.status, 'passed');
  assert.deepEqual(phone.shell, ['input tap 200 230', 'input tap 1079 2399']);
  const tablet = flowCtx(TABLET);
  await runFlow([{ action: 'tap', x: 1, y: 1 }], tablet.ctx);
  assert.deepEqual(tablet.shell, ['input tap 2559 1599']);
});

test('flow: systemDialog clicks the first matching text, verify reads only a whitelisted dumpsys', async () => {
  const f = flowCtx(PHONE);
  const r = await runFlow([{ action: 'systemDialog', anyText: ['Start now', 'Allow'], verify: { dumpsys: 'media_projection', contains: 'com.example.app' } }], f.ctx);
  assert.equal(r.status, 'passed');
  assert.deepEqual(f.shell, ['input tap 200 230', 'dumpsys media_projection']);
  assert.equal(r.steps[0].detail.clicked, 'Start now');
  assert.throws(() => validateFlowSteps([{ action: 'systemDialog', anyText: ['x'], verify: { dumpsys: 'package' } }]), { code: 'invalid-test-config' });
  const absent = await runFlow([{ action: 'systemDialog', anyText: ['Nope'], timeoutMs: 1, optional: true }], flowCtx(PHONE).ctx);
  assert.equal(absent.status, 'passed');
});

test('flow: manual → skipped-manual (never passed), failure stops the flow, idle-state dump is retried', async () => {
  const manual = await runFlow([{ action: 'launch' }, { action: 'manual', reason: 'Scan a QR code' }, { action: 'back' }], flowCtx(PHONE).ctx);
  assert.equal(manual.status, 'skipped-manual');
  assert.deepEqual(manual.steps.map((s) => s.status), ['passed', 'skipped-manual', 'passed']);
  const failing = await runFlow([{ action: 'assertVisible', text: 'Nope' }, { action: 'back' }], flowCtx(PHONE).ctx);
  assert.equal(failing.status, 'failed');
  assert.equal(failing.steps.length, 1);
  const retried = flowCtx(PHONE, { dumps: ['ERROR: could not get idle state.'] });
  const ok = await runFlow([{ action: 'assertVisible', text: 'Allow' }], retried.ctx);
  assert.equal(ok.status, 'passed');
  assert.equal(retried.dumpCalls, 2);
  const focus = await runFlow([{ action: 'waitFor', focus: 'com.example.app/.Main', timeoutMs: 10 }], flowCtx(PHONE).ctx);
  assert.equal(focus.status, 'passed');
  const typed = flowCtx(PHONE);
  await runFlow([{ action: 'type', text: "it's ok" }, { action: 'key', code: 66 }, { action: 'orientation', value: 'landscape' }], typed.ctx);
  assert.deepEqual(typed.shell, ["input text 'it'\\''s%sok'", 'input keyevent 66', 'rotation 1']);
  assert.throws(() => validateFlowSteps([{ action: 'key', code: 999 }]), { code: 'invalid-test-config' });
  assert.throws(() => validateFlowSteps([{ action: 'sleep', ms: 999999 }]), { code: 'invalid-test-config' });
});

test('retention removes the oldest finished runs together with their files', (t) => {
  const root = temp(t, 'android-history-');
  const history = createAndroidTestHistory({ root, maxRuns: 2, maxBytes: 1024 });
  const ids = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003'];
  const put = (id, status = 'completed') => {
    const dir = history.deviceDir(id, 'dev1');
    fs.writeFileSync(path.join(dir, 'logcat.txt'), 'x'.repeat(100));
    history.put({ id, workspace: '/w', status, devices: [{ key: 'dev1' }] });
  };
  put(ids[0]); put(ids[1]);
  assert.ok(fs.existsSync(path.join(root, ids[0])));
  put(ids[2]);
  assert.deepEqual(history.list({ workspace: '/w' }).map((r) => r.id), [ids[1], ids[2]]);
  assert.equal(fs.existsSync(path.join(root, ids[0])), false, 'evicted run directory removed');
  // Byte budget: a big run evicts older finished ones.
  const big = '00000000-0000-4000-8000-000000000004';
  fs.mkdirSync(path.join(root, big, 'dev1'), { recursive: true });
  fs.writeFileSync(path.join(root, big, 'dev1', 'video.mp4'), 'v'.repeat(900));
  history.put({ id: big, workspace: '/w', status: 'completed', devices: [{ key: 'dev1' }] });
  assert.deepEqual(history.list({ workspace: '/w' }).map((r) => r.id), [ids[2], big]);
  assert.equal(fs.existsSync(path.join(root, ids[1])), false);
  // Artifacts are workspace-scoped and name-whitelisted.
  assert.ok(history.artifact(big, 'dev1', 'video.mp4', '/w'));
  assert.equal(history.artifact(big, 'dev1', 'video.mp4', '/other'), null);
  assert.equal(history.artifact(big, 'dev1', '../index.json', '/w'), null);
  // An active run is never evicted and becomes interrupted after a restart.
  const reloaded = createAndroidTestHistory({ root, maxRuns: 2 });
  history.put({ id: ids[0], workspace: '/w', status: 'running', devices: [] });
  assert.equal(createAndroidTestHistory({ root }).get(ids[0], '/w').status, 'interrupted');
  void reloaded;
});
