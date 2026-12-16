import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { runGitAsync } from '../lib/worktree/git-worktree.ts';
import { msgLang } from '../lib/messages.js';
import { runAdb } from '../lib/android/adb.js';
import { defaultToolCheck } from '../lib/android/test-runner.js';
import { createAndroidTestMcpTools } from '../lib/mcp/builtin/android-test-tools.js';
import { createRunnerFixture, BASE_CONFIG, PKG } from './helpers/android-test-fixture.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 2));
async function pending(f) {
  for (let i = 0; i < 1500; i++) {
    const cards = f.consent.list('deploy-chat');
    if (cards.length) return cards[0];
    await tick();
  }
  throw new Error('missing consent card');
}
const answer = (f, card, decision = 'once') => assert.equal(f.consent.resolve(card.id, decision, { chatId: 'deploy-chat' }).ok, true);
const mcpDeploy = f => createAndroidTestMcpTools({ runner: f.runner, waitMs: 10000, getChat: async () => ({ id: 'deploy-chat', workspaceFolder: f.workspace }) }).find(tool => tool.name === 'android_deploy').handler({}, { session: { workspaceFolder: f.workspace, chatId: 'deploy-chat' } });
async function git(f, args) { return runGitAsync(args, f.workspace); }
async function repository(f) {
  // Import an existing commit into a disposable repository; no project commit is created.
  await git(f, ['init', '--initial-branch=main']);
  await git(f, ['fetch', '--depth=1', process.cwd(), 'HEAD']);
  await git(f, ['update-ref', 'refs/heads/main', 'FETCH_HEAD']);
}
async function restDeploy(f, profile) {
  const input = { workspace: f.workspace, source: 'rest', profile };
  let result = await f.runner.deploy(input);
  if (result.error === 'consent-required') result = await f.runner.deploy({ ...input, consentHash: result.consentHash });
  if (result.devices?.[0]?.status === 'consent-required') {
    result = await f.runner.deploy({ ...input, installConsentHash: result.devices[0].consentHash });
  }
  return result;
}

test('V1: unchanged source reuses build; tracked, untracked, ignored source, branch, profile/config and APK invalidate it', async t => {
  const config = { ...BASE_CONFIG, profiles: { debug: { variant: 'debug' }, release: { variant: 'release' } } };
  const f = createRunnerFixture({ count: 1, config });
  t.after(f.cleanup);
  await repository(f);
  fs.writeFileSync(path.join(f.workspace, 'source.java'), 'class First {}');
  await git(f, ['add', 'source.java']);
  await restDeploy(f, 'debug');
  const baseline = f.builds.length;
  const unchanged = await restDeploy(f, 'debug');
  assert.equal(unchanged.built, false);
  assert.equal(f.builds.length, baseline);
  assert.equal(unchanged.devices[0].installed, true, 'same-version external replacements require conservative reinstall');
  for (const change of [
    () => fs.writeFileSync(path.join(f.workspace, 'source.java'), 'class Changed {}'),
    () => fs.writeFileSync(path.join(f.workspace, 'new.java'), 'class Untracked {}'),
    async () => { await git(f, ['branch', 'other']); await git(f, ['symbolic-ref', 'HEAD', 'refs/heads/other']); },
    () => fs.writeFileSync(path.join(f.workspace, 'app/app-debug.apk'), 'changed apk'),
    () => f.writeConfig({ ...config, demoMode: false }),
  ]) {
    await change();
    const before = f.builds.length;
    await restDeploy(f, 'debug');
    assert.ok(f.builds.length > before);
  }
  const before = f.builds.length;
  await restDeploy(f, 'release');
  assert.ok(f.builds.length > before);
  assert.ok(f.builds.at(-1).argv.includes(':app:assembleRelease'));
  fs.writeFileSync(path.join(f.workspace, '.gitignore'), 'local.properties\n');
  fs.writeFileSync(path.join(f.workspace, 'local.properties'), 'sdk.dir=/unknown');
  const uncertain = await restDeploy(f, 'debug');
  assert.equal(uncertain.branch.verified, false);
  assert.equal((await restDeploy(f, 'debug')).built, true, 'uncertain ignored inputs always rebuild');
});

test('V2: real MCP build/install consent installs exactly once; changed APK requires another install consent', async t => {
  const f = createRunnerFixture({ count: 1 });
  t.after(f.cleanup);
  await repository(f);
  const resultPromise = mcpDeploy(f);
  const build = await pending(f);
  assert.equal(f.builds.length, 0);
  assert.equal(f.installs.length, 0);
  assert.equal(f.consent.resolve(build.id, 'once', { chatId: 'forged' }).ok, false);
  answer(f, build);
  const install = await pending(f);
  assert.match(install.hash, /^install:/);
  assert.match(install.text, /Instalacja APK/);
  assert.ok(!install.text.includes('sandbox'));
  assert.equal(f.builds.length, 1);
  assert.equal(f.installs.length, 0);
  answer(f, install);
  const result = await resultPromise;
  assert.equal(result.structuredContent.devices[0].status, 'passed');
  assert.equal(f.installs.length, 1);
  fs.writeFileSync(path.join(f.workspace, 'app/app-debug.apk'), 'new APK');
  const next = mcpDeploy(f);
  const changed = await pending(f);
  assert.match(changed.hash, /^install:/);
  assert.notEqual(changed.hash, install.hash);
  assert.equal(f.installs.length, 1);
  answer(f, changed);
  assert.equal((await next).structuredContent.devices[0].status, 'passed');
  assert.equal(f.installs.length, 2);
});

for (const stage of ['build', 'install']) for (const decision of ['deny', 'timeout']) {
  test(`V2: ${stage} consent ${decision} causes no device mutation`, async t => {
    const f = createRunnerFixture({ count: 1 });
    t.after(f.cleanup);
    const result = mcpDeploy(f);
    let card = await pending(f);
    if (stage === 'install') { answer(f, card); card = await pending(f); }
    if (decision === 'timeout') f.fireConsentTimeout(); else answer(f, card, 'deny');
    await result;
    assert.equal(f.installs.length, 0);
    assert.ok(!f.calls.some(c => c.args[0] === 'install' || c.args.join(' ').includes('am start')));
    assert.equal(f.builds.length, stage === 'build' ? 0 : 1);
  });
}

test('V2: expiry/takeover while install consent waits prevents installation and profile mutations', async t => {
  const clock = { t: 1000000 };
  const f = createRunnerFixture({ count: 1, clock, leaseTtlMs: 1000 });
  t.after(f.cleanup);
  const result = mcpDeploy(f);
  answer(f, await pending(f));
  const install = await pending(f);
  clock.t += 2000;
  f.leases.acquire(f.serials[0], 'live:new-owner');
  const callCount = f.calls.length;
  answer(f, install);
  assert.equal((await result).structuredContent.devices[0].error, 'lease-lost');
  assert.equal(f.calls.length, callCount, 'lost owner cannot even collect device logs');
  assert.equal(f.leases.get(f.serials[0]).owner, 'live:new-owner');
});

test('V3: prepare validates APK/profile and diagnose exposes failed environment prechecks', async t => {
  const f = createRunnerFixture({ count: 1, toolCheck: async () => ({ adb: { ok: false, reason: 'adb-unavailable' } }) });
  t.after(f.cleanup);
  await assert.rejects(() => f.runner.prepare({ workspace: f.workspace }), { code: 'android-environment-not-ready', stage: 'precheck' });
  const diagnostic = await f.runner.diagnose({ workspace: f.workspace });
  assert.equal(diagnostic.ok, false);
  assert.equal(diagnostic.stage, 'precheck');
  assert.equal(diagnostic.checks.adb.ok, false);
  assert.equal(f.calls.length, 0);
  const bad = createRunnerFixture({ count: 1, config: { ...BASE_CONFIG, profiles: { bad: { api: '23' } } } });
  t.after(bad.cleanup);
  await assert.rejects(() => bad.runner.prepare({ workspace: bad.workspace, profile: 'bad' }), { code: 'apk-api-incompatible', stage: 'apk-validate' });
});

test('V3: unknown API/ABI fail closed; diagnose filters unrelated package logs', async t => {
  const unknown = createRunnerFixture({ count: 1, hook: (_serial, args) => args.join(' ') === 'shell getprop' ? Buffer.from('') : undefined });
  t.after(unknown.cleanup);
  const result = await restDeploy(unknown);
  assert.equal(result.devices[0].error, 'device-facts-unavailable');
  assert.equal(unknown.installs.length, 0);
  const f = createRunnerFixture({ count: 1 });
  t.after(f.cleanup);
  const diagnostic = await f.runner.diagnose({ workspace: f.workspace, package: PKG });
  assert.equal(diagnostic.ok, true);
  assert.match(diagnostic.devices[0].logcat, /com.example.app/);
});

test('V3: real precheck executes javac and adb and rejects missing platform/AVD instead of trusting paths', async t => {
  const f = createRunnerFixture({ count: 1 });
  t.after(f.cleanup);
  const commands = [];
  const checks = await defaultToolCheck({ workspace: f.workspace, adb: 'adb', paths: { sdk: f.workspace, emulator: 'emulator' }, profile: { api: '35' }, runCommand: async argv => { commands.push(argv); return { code: 1, output: '' }; } });
  assert.deepEqual(commands.slice(0, 3), [['javac', '-version'], ['java', '-version'], ['adb', 'version']]);
  for (const name of ['jdk', 'adb', 'sdk', 'avd']) assert.equal(checks[name].ok, false);
});

test('V3: usable SDK/AVD/KVM checks pass; API, image, acceleration and disk uncertainty fail closed', async t => {
  const f = createRunnerFixture({ count: 1 });
  t.after(f.cleanup);
  const sdk = path.join(f.root, 'sdk');
  const avdHome = path.join(f.root, 'avds');
  const avd = path.join(f.root, 'Pixel.avd');
  const image = 'system-images/android-35/google_apis/arm64-v8a/';
  for (const directory of [path.join(sdk, 'platforms/android-35'), path.join(sdk, image), avdHome, avd]) fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(sdk, 'platforms/android-35/android.jar'), 'jar');
  fs.writeFileSync(path.join(sdk, image, 'system.img'), 'image');
  fs.writeFileSync(path.join(avdHome, 'Pixel.ini'), `path=${avd}\n`);
  fs.writeFileSync(path.join(avd, 'config.ini'), `abi.type=arm64-v8a\nimage.sysdir.1=${image}\n`);
  const kvmPath = path.join(f.root, 'kvm');
  fs.writeFileSync(kvmPath, '');
  let acceleration = true;
  const runCommand = async argv => ({ code: argv.includes('-accel-check') && !acceleration ? 1 : 0, output: argv.includes('-list-avds') ? 'Pixel\n' : '' });
  const input = { workspace: f.workspace, adb: 'adb', paths: { sdk, emulator: 'emulator' }, profile: { api: '35', abi: 'arm64-v8a' }, avdHome, kvmPath, runCommand };
  const success = await defaultToolCheck(input);
  for (const name of ['jdk', 'adb', 'sdk', 'kvm', 'avd']) assert.equal(success[name].ok, true, name);
  assert.equal((await defaultToolCheck({ ...input, profile: { api: '34' } })).sdk.ok, false);
  assert.equal((await defaultToolCheck({ ...input, profile: { abi: 'x86_64' } })).avd.ok, false);
  fs.unlinkSync(path.join(sdk, image, 'system.img'));
  assert.equal((await defaultToolCheck(input)).avd.ok, false);
  acceleration = false;
  if (process.platform === 'linux') assert.equal((await defaultToolCheck(input)).kvm.ok, false);
  assert.equal((await defaultToolCheck({ ...input, workspace: path.join(f.root, 'missing') })).disk.ok, false);
});

test('V2: APK replacement during consent is refused before install; signature conflict preserves data through MCP', async t => {
  const replaced = createRunnerFixture({ count: 1 });
  t.after(replaced.cleanup);
  const attempt = mcpDeploy(replaced);
  answer(replaced, await pending(replaced));
  const consent = await pending(replaced);
  fs.writeFileSync(path.join(replaced.workspace, 'app/app-debug.apk'), 'swapped during consent');
  answer(replaced, consent);
  assert.equal((await attempt).structuredContent.devices[0].error, 'apk-changed-before-install');
  assert.equal(replaced.installs.length, 0);
  const f = createRunnerFixture({ count: 1, hook: (_serial, args) => args[0] === 'install' ? Buffer.from('Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]') : undefined });
  t.after(f.cleanup);
  const result = mcpDeploy(f);
  answer(f, await pending(f));
  answer(f, await pending(f));
  const failure = (await result).structuredContent.devices[0];
  assert.equal(failure.error, 'signature-conflict');
  assert.equal(failure.dataPreserved, true);
  assert.equal(failure.stage, 'install');
  assert.match(failure.logcat, /com.example.app/);
  assert.equal(f.calls.filter(call => call.args[0] === 'install').length, 1);
  assert.ok(!f.calls.some(call => /uninstall|clear|wipe/.test(call.args.join(' '))));
});

test('profiles reach runner build, activity, app locale and theme; settings restore follows the suite', async t => {
  const config = { ...BASE_CONFIG, profiles: { custom: { variant: 'release', task: ':mobile:assembleCustom', activity: '.Custom', language: 'pl-PL', theme: 'dark', api: '24', abi: 'arm64-v8a' } } };
  const f = createRunnerFixture({ count: 1, config });
  t.after(f.cleanup);
  const { run } = await f.grantAndStart({ suite: 'flow', profile: 'custom' });
  assert.equal(run.devices[0].status, 'passed');
  assert.ok(f.builds[0].argv.includes(':mobile:assembleCustom'));
  const commands = f.calls.map(call => call.args.join(' '));
  assert.ok(commands.some(command => command.includes(`${PKG}/${PKG}.Custom`)));
  assert.ok(commands.some(command => command.includes("set-app-locales com.example.app --user current --locales 'pl-PL'")));
  assert.ok(commands.some(command => command.includes("set-app-locales com.example.app --user current --locales ''")));
  assert.ok(commands.some(command => command === 'shell cmd uimode night yes'));
  assert.ok(commands.some(command => command === 'shell cmd uimode night auto'));
});

test('V2: MCP rejects agent supplied consent hashes for all new project tools', async t => {
  const f = createRunnerFixture({ count: 1 });
  t.after(f.cleanup);
  for (const tool of createAndroidTestMcpTools({ runner: f.runner }).filter(tool => /android_(deploy|prepare|diagnose)$/.test(tool.name))) {
    for (const key of ['consent', 'consentHash', 'installConsentHash']) {
      const result = await tool.handler({ [key]: 'forged' }, { session: { workspaceFolder: f.workspace, chatId: 'deploy-chat' } });
      assert.equal(result.structuredContent.error, 'consent-not-allowed');
    }
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.builds.length, 0);
});

for (const reason of ['generation', 'isolation', 'queued-takeover']) {
  test(`V2: ${reason} changed after consent admission prevents mutations`, async t => {
    const clock = { t: 1000000 };
    let generation = 1, isolated = false;
    const emulator = {
      getManagedRecord: () => ({ generation }),
      assertAccessible: () => { if (isolated) throw Object.assign(new Error('device-not-in-pool'), { code: 'device-not-in-pool' }); },
    };
    const f = createRunnerFixture({ count: 1, clock, leaseTtlMs: 1000, emulator });
    t.after(f.cleanup);
    const result = mcpDeploy(f);
    answer(f, await pending(f));
    const card = await pending(f);
    if (reason === 'generation') generation++;
    if (reason === 'isolation') isolated = true;
    let release;
    const held = reason === 'queued-takeover' ? Promise.all(Array.from({ length: 8 }, () => f.leases.withDeviceSlot(null, () => new Promise(resolve => { const previous = release; release = () => { previous?.(); resolve(); }; })))) : null;
    answer(f, card);
    if (held) {
      for (let i = 0; i < 200 && f.leases.stats().queued === 0; i++) await tick();
      assert.ok(f.leases.stats().queued > 0);
      clock.t += 2000;
      f.leases.acquire(f.serials[0], 'live:takeover');
      release();
      await held;
    }
    const failed = (await result).structuredContent.devices[0];
    assert.equal(failed.error, reason === 'isolation' ? 'device-not-in-pool' : 'lease-lost');
    assert.equal(f.installs.length, 0);
  });
}

test('V4: real nonzero adb transport preserves signing failure and deploy reports data preserved', async t => {
  const executableRoot = createRunnerFixture({ count: 0 });
  t.after(executableRoot.cleanup);
  const executable = path.join(executableRoot.root, 'adb-fixture');
  fs.writeFileSync(executable, '#!/usr/bin/env node\nprocess.stderr.write("Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: signatures do not match]"); process.exit(1);\n', { mode: 0o755 });
  const f = createRunnerFixture({ count: 1, hook: (serial, args) => args[0] === 'install' ? runAdb(executable, ['-s', serial, ...args], { timeout: 5000 }) : undefined });
  t.after(f.cleanup);
  const result = mcpDeploy(f);
  answer(f, await pending(f));
  answer(f, await pending(f));
  const failure = (await result).structuredContent.devices[0];
  assert.equal(failure.error, 'signature-conflict');
  assert.equal(failure.dataPreserved, true);
  assert.equal(failure.stage, 'install');
  assert.ok(!f.calls.some(call => /uninstall|clear|wipe/.test(call.args.join(' '))));
});

test('V3: APK metadata, ABI and package errors stop prepare; diagnose reports a device logcat error', async t => {
  for (const [apk, profile, code] of [
    [{ minSdk: null }, {}, 'apk-facts-unavailable'],
    [{ nativeAbis: ['x86_64'] }, { abi: 'arm64-v8a' }, 'apk-abi-incompatible'],
    [{ package: 'com.other.app' }, { package: PKG }, 'apk-package-mismatch'],
  ]) {
    const f = createRunnerFixture({ count: 1, apk, config: { ...BASE_CONFIG, profiles: { checked: profile } } });
    t.after(f.cleanup);
    await assert.rejects(() => f.runner.prepare({ workspace: f.workspace, profile: 'checked' }), { code, stage: 'apk-validate' });
    assert.equal(f.installs.length, 0);
  }
  const f = createRunnerFixture({ count: 1, hook: (_serial, args) => { if (args[0] === 'logcat') throw Object.assign(new Error('adb-timeout'), { code: 'adb-timeout' }); } });
  t.after(f.cleanup);
  const diagnostic = await f.runner.diagnose({ workspace: f.workspace, package: PKG });
  assert.equal(diagnostic.devices[0].stage, 'logcat');
  assert.equal(diagnostic.devices[0].error, 'adb-timeout');
  await assert.rejects(() => f.runner.prepare({ workspace: f.workspace, profile: 'toString' }), { code: 'unknown-profile' });
});

test('V3: build and launch failures expose their actual stages', async t => {
  const build = createRunnerFixture({ count: 1, buildResult: { code: 1, output: 'Gradle failed' } });
  t.after(build.cleanup);
  const request = await build.runner.deploy({ workspace: build.workspace, source: 'rest' });
  const failed = await build.runner.deploy({ workspace: build.workspace, source: 'rest', consentHash: request.consentHash });
  assert.equal(failed.stage, 'build');
  assert.equal(build.calls.length, 0);
  const launch = createRunnerFixture({ count: 1, hook: (_serial, args) => args.slice(0, 3).join(' ') === 'shell am start' ? Buffer.from('Error type 3\nActivity class does not exist') : undefined });
  t.after(launch.cleanup);
  const result = await restDeploy(launch);
  assert.equal(result.devices[0].stage, 'launch');
  assert.equal(result.devices[0].error, 'launch-failed');
});

test('V1: newly generated ignored Gradle output permits deployment but disables subsequent reuse', async t => {
  const f = createRunnerFixture({ count: 1, buildHook: cwd => fs.writeFileSync(path.join(cwd, 'generated.cache'), 'generated') });
  t.after(f.cleanup);
  await repository(f);
  fs.writeFileSync(path.join(f.workspace, '.gitignore'), 'generated.cache\n');
  const first = mcpDeploy(f);
  answer(f, await pending(f));
  answer(f, await pending(f));
  const initial = (await first).structuredContent;
  assert.equal(initial.devices[0].status, 'passed');
  const previous = f.builds.length;
  const following = mcpDeploy(f);
  answer(f, await pending(f));
  const next = (await following).structuredContent;
  assert.equal(next.devices[0].status, 'passed');
  assert.equal(next.branch.verified, false);
  assert.ok(f.builds.length > previous);
});

test('Android consent messages have English and Polish translations', () => {
  assert.equal(msgLang('en', 'androidTest.installTitle', { package: PKG }), `Install APK: ${PKG}`);
  assert.equal(msgLang('pl', 'androidTest.installTitle', { package: PKG }), `Instalacja APK: ${PKG}`);
  assert.match(msgLang('en', 'androidTest.installPreserve'), /preserving its data/);
  assert.match(msgLang('pl', 'androidTest.installPreserve'), /zachowaniem danych/);
});

test('R1A1-F1: MCP deploy cannot bypass chat state verification with its test-run lease', async t => {
  const f = createRunnerFixture({ count: 1 }); t.after(f.cleanup);
  f.leases.acquire(f.serials[0], 'live:human'); f.leases.release(f.serials[0], 'live:human');
  const pendingResult = mcpDeploy(f);
  answer(f, await pending(f));
  const result = await pendingResult;
  assert.equal(result.structuredContent.devices[0].error, 'state-verification-required');
  assert.equal(f.calls.length, 0);
});

test('F11: MCP abort before consent prevents late resume from building', async t => {
  const f = createRunnerFixture({ count: 1 }); t.after(f.cleanup);
  const ac = new AbortController();
  const tool = createAndroidTestMcpTools({ runner: f.runner, waitMs: 20, getChat: async () => ({ id: 'deploy-chat', workspaceFolder: f.workspace }) }).find(tool => tool.name === 'android_deploy');
  const response = tool.handler({}, { session: { workspaceFolder: f.workspace, chatId: 'deploy-chat' }, signal: ac.signal });
  const card = await pending(f);
  ac.abort();
  answer(f, card);
  await response;
  await tick();
  assert.equal(f.builds.length, 0);
});

test('F11: cancelling a queued MCP deploy removes work before the build caller executes', async t => {
  const { createGradleQueue, setAndroidGradleQueue } = await import('../lib/android/gradle-queue.js');
  const queue = createGradleQueue({ maxConcurrency: 1 });
  setAndroidGradleQueue(queue);
  let release;
  const blocker = queue.run(() => new Promise(resolve => { release = resolve; }));
  const f = createRunnerFixture({ count: 1 });
  t.after(() => { f.cleanup(); queue.dispose(); setAndroidGradleQueue(null); });
  const ac = new AbortController();
  const tool = createAndroidTestMcpTools({ runner: f.runner, waitMs: 10000, getChat: async () => ({ id: 'deploy-chat', workspaceFolder: f.workspace }) }).find(tool => tool.name === 'android_deploy');
  const result = tool.handler({}, { session: { workspaceFolder: f.workspace, chatId: 'deploy-chat' }, signal: ac.signal });
  const card = await pending(f); answer(f, card);
  for(let i=0;i<100 && queue.stats().queued===0;i++) await tick();
  assert.equal(queue.stats().queued,1);
  ac.abort(); await result;
  assert.equal(queue.stats().queued,0);
  release(); await blocker; await tick();
  assert.equal(f.builds.length,0);
});

for (const takeover of [false, true]) {
  test(`R1A2-N1: aborted MCP deploy ${takeover ? 'skips restoration after lease loss' : 'restores the profile and releases its lease'}`, async t => {
    const ac = new AbortController();
    let f;
    const config = { ...BASE_CONFIG, profiles: { custom: { variant: 'debug', fontScale: '1.5' } } };
    f = createRunnerFixture({ count: 1, config, hook: (serial, args, state, options) => {
      if (args.slice(0, 3).join(' ') !== 'shell am start') return undefined;
      assert.equal(state['system/font_scale'], '1.5');
      if (takeover) {
        const held = f.leases.get(serial);
        assert.ok(held);
        assert.equal(f.leases.release(serial, held.owner, held), true);
      }
      ac.abort();
      assert.equal(options.signal?.aborted, true);
      throw Object.assign(new Error('cancelled launch'), { code: 'adb-cancelled' });
    } });
    t.after(f.cleanup);
    const tool = createAndroidTestMcpTools({ runner: f.runner, waitMs: 10000, getChat: async () => ({ id: 'deploy-chat', workspaceFolder: f.workspace }) }).find(tool => tool.name === 'android_deploy');
    const result = tool.handler({ profile: 'custom' }, { session: { workspaceFolder: f.workspace, chatId: 'deploy-chat' }, signal: ac.signal });
    answer(f, await pending(f));
    answer(f, await pending(f));
    const response = await result;
    assert.equal(response.structuredContent.devices[0].status, 'failed');
    assert.equal(f.installs.length, 1);
    const serial = f.serials[0];
    const writes = f.calls.filter(call => call.args[0] === 'shell' && call.args[1] === 'settings' && ['put', 'delete'].includes(call.args[2]) && call.args[3] === 'system' && call.args[4] === 'font_scale');
    assert.equal(writes.length, takeover ? 1 : 2);
    assert.equal(f.settings.get(serial)['system/font_scale'], takeover ? '1.5' : undefined);
    if (takeover) {
      assert.equal(f.leases.get(serial), null);
      f.leases.acquire(serial, 'mcp:next-owner');
      assert.equal(f.leases.get(serial)?.owner, 'mcp:next-owner');
      assert.equal(f.settings.get(serial)['system/font_scale'], '1.5');
    } else assert.equal(f.leases.get(serial), null);
  });
}
