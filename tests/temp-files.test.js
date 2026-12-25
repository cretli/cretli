import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyTempName, EMULATOR_OWNER_FILE, readUsedTempPaths, scanTempFiles, TEMP_MIN_AGE_MS } from '../lib/temp-files/temp-scan.js';
import { writeEmulatorTempOwner } from '../lib/android/emulator-temp.js';
import { quarantineEntry } from '../lib/temp-files/quarantine.js';
import { createTempFilesMonitor, resolveTempLimits, runTempScan, TEMP_SCAN_INTERVAL_MS } from '../lib/temp-files/temp-files-job.js';
import { isTempFilesHumanRequest, registerTempFilesRoutes } from '../lib/routes/temp-files-routes.js';
import { BROWSER_AGENT_PAGE_HEADER, getBrowserAgentPageToken } from '../lib/local-login.js';

/** ctime cannot be set, so tests move the clock forward instead of ageing files. */
const LATER = () => Date.now() + TEMP_MIN_AGE_MS + 60_000;
const none = () => new Set();

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'temp-files-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const add = (name, bytes = 10) => {
    const target = path.join(dir, name);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'data'), Buffer.alloc(bytes));
    return target;
  };
  return { dir, add };
}

test('only known names are removable', () => {
  for (const name of ['cretli-enc-aB3xYz', 'cretli-t-Qw12er', 'cr-todo-repo-wK5RuA', 'chats-marker-Zz9abc', 'android-mcp-reg-a1B2c3']) {
    assert.equal(classifyTempName(name), 'cretli', name);
  }
  assert.equal(classifyTempName('robolectric-SomeTest_works1234567890'), 'robolectric');
  assert.equal(classifyTempName('cretli-emulator-aB3xYz'), 'emulator');
  for (const name of ['android-user01', 'cretli-report', 'cretli-manual-backup', 'cretli-emulator-backup', 'cretli-emulator-old-aB3xYz', 'robolectric-with space123456', 'lang-verify-a193dfa', 'tmp.t0YkfFunmT', 'claude-1000', 'systemd-private-x', 'cretli', 'emulator-aB3xYz']) {
    assert.equal(classifyTempName(name), null, name);
  }
  assert.equal(classifyTempName('emulator-aB3xYz.qcow2', { inEmulatorDir: true }), 'emulator');
  assert.equal(classifyTempName('netsimd', { inEmulatorDir: true }), null);
});

test('removes old unused leftovers and nothing else', (t) => {
  const { dir, add } = fixture(t);
  const old = add('cretli-old-aB3xYz');
  const used = add('cretli-used-aB3xYz');
  const unknown = add('my-build-aB3xYz');
  const emulatorLeftover = add('android-user01/emulator-aB3xYz');
  const emulatorOther = add('android-user01/netsimd');
  const outside = add('outside');
  fs.symlinkSync(outside, path.join(dir, 'cretli-link-aB3xYz'));
  fs.symlinkSync(outside, path.join(old, 'link'));
  const options = { dir, now: LATER(), userName: 'user01', readUsed: () => new Set([path.join(used, 'data')]) };

  const dry = scanTempFiles(options);
  assert.equal(dry.removable, 2);
  assert.equal(dry.removed, 0);
  assert.ok(fs.existsSync(old), 'a dry run removes nothing');
  assert.ok(dry.removableBytes > 0);

  const result = scanTempFiles({ ...options, remove: true });
  assert.equal(result.removed, 2);
  assert.equal(result.failed, 0);
  for (const gone of [old, emulatorLeftover]) assert.equal(fs.existsSync(gone), false, gone);
  for (const kept of [used, unknown, emulatorOther, path.join(outside, 'data'), path.join(dir, 'cretli-link-aB3xYz')]) assert.ok(fs.existsSync(kept), kept);
  assert.ok(result.groups.some((row) => row.name === 'my-build-*' && row.known === false), 'unknown entries are still reported');
});

test('an emulator directory needs the owner file', (t) => {
  const { dir, add } = fixture(t);
  const foreign = add('cretli-emulator-aB3xYz');
  const own = add('cretli-emulator-Qw12er');
  const copied = add('cretli-emulator-Zx34cv');
  writeEmulatorTempOwner(own, { pid: 4000001, startTicks: '5' });
  fs.writeFileSync(path.join(foreign, EMULATOR_OWNER_FILE), '{}');
  fs.copyFileSync(path.join(own, EMULATOR_OWNER_FILE), path.join(copied, EMULATOR_OWNER_FILE));
  assert.equal(scanTempFiles({ dir, now: LATER(), remove: true, readUsed: none }).removed, 1);
  assert.deepEqual([fs.existsSync(foreign), fs.existsSync(copied), fs.existsSync(own)], [true, true, false]);
});

test('replacing the shared emulator directory during the scan cannot redirect the removal', (t) => {
  const { dir, add } = fixture(t);
  const name = 'emulator-aB3xYz';
  const shared = path.dirname(add(`android-user01/${name}`));
  const victim = add(`victim/${name}`);
  const swap = () => {
    fs.renameSync(shared, `${shared}-moved`);
    fs.symlinkSync(path.dirname(victim), shared);
    return new Set();
  };
  const result = scanTempFiles({ dir, now: LATER(), remove: true, userName: 'user01', readUsed: /** @type {any} */ (swap) });
  assert.equal(result.removed, 0);
  assert.ok(fs.existsSync(path.join(victim, 'data')));
});

test('an entry swapped after the last check is put back, not deleted', { skip: process.platform !== 'linux' }, (t) => {
  const { dir, add } = fixture(t);
  const target = add('cretli-old-aB3xYz');
  const item = { target, entry: fs.lstatSync(target), parent: fs.lstatSync(dir) };
  const swapped = quarantineEntry({
    ...item,
    // Runs between the check and the move, which is the smallest window an outside process has.
    isRemovable: () => { fs.renameSync(target, `${target}-moved`); add('cretli-old-aB3xYz', 99); return true; },
  });
  assert.equal(swapped, null);
  assert.equal(fs.statSync(path.join(target, 'data')).size, 99, 'the new entry is back under its name');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['cretli-old-aB3xYz', 'cretli-old-aB3xYz-moved'], 'no quarantine directory is left');
});

test('a failed removal puts the entry back and the quarantine leaves nothing behind', { skip: process.platform !== 'linux' }, (t) => {
  const { dir, add } = fixture(t);
  add('cretli-old-aB3xYz');
  const options = { dir, now: LATER(), remove: true, readUsed: none };
  assert.equal(scanTempFiles({ ...options, removeTree: () => { throw new Error('EIO'); } }).failed, 1);
  assert.deepEqual(fs.readdirSync(dir), ['cretli-old-aB3xYz']);
  assert.equal(scanTempFiles({ ...options, now: LATER() }).removed, 1);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a change or use that appears during the cleanup puts the entry back', { skip: process.platform !== 'linux' }, (t) => {
  const { dir, add } = fixture(t);
  const name = 'cretli-old-aB3xYz';
  const deep = path.join(add(`${name}/a/b`), 'data');
  const now = LATER();
  // A write deep in the tree after the first look does not touch the root's own mtime.
  const touch = () => { fs.utimesSync(deep, new Date(now), new Date(now)); return new Set(); };
  assert.equal(scanTempFiles({ dir, now, remove: true, readUsed: touch }).removed, 0);
  assert.deepEqual(fs.readdirSync(dir), [name]);

  fs.utimesSync(deep, new Date(0), new Date(0));
  /** @type {(look: (moved: string) => Set<string> | null) => any} */
  const secondLook = (look) => {
    let looks = 0;
    return () => {
      looks += 1;
      if (looks === 1) return new Set();
      const trash = fs.readdirSync(dir).find((item) => item.startsWith('.cretli-trash-'));
      const held = path.join(dir, String(trash));
      return look(path.join(held, fs.readdirSync(held)[0], 'a'));
    };
  };
  const opened = scanTempFiles({ dir, now: LATER(), remove: true, readUsed: secondLook((moved) => new Set([moved])) });
  assert.equal(opened.removed, 0);
  const unknown = scanTempFiles({ dir, now: LATER(), remove: true, readUsed: secondLook(() => null) });
  assert.deepEqual([unknown.removed, unknown.usageKnown], [0, false]);
  const broken = scanTempFiles({ dir, now: LATER(), remove: true, readUsed: secondLook(() => { throw new Error('EIO'); }) });
  assert.equal(broken.removed, 0);
  assert.deepEqual(fs.readdirSync(dir), [name], 'always back under its name, without a quarantine directory');
  assert.ok(fs.existsSync(deep));
});

test('a removal cut short by a crash is finished by a later cleanup', { skip: process.platform !== 'linux' }, (t) => {
  const { dir, add } = fixture(t);
  // Same state as after a crash between the move and the deletion.
  const abandon = (name, trash) => {
    const target = add(name);
    const held = quarantineEntry({ target, entry: fs.lstatSync(target), parent: fs.lstatSync(path.dirname(target)) });
    assert.ok(held);
    fs.renameSync(path.dirname(held.path), path.join(path.dirname(target), trash));
  };
  abandon('cretli-old-aB3xYz', '.cretli-trash-aB3xYz');
  abandon('android-user01/emulator-aB3xYz', '.cretli-trash-abcdef');
  // A foreign entry took the old name just before the move, and the crash came before the check.
  const foreign = add('.cretli-trash-Foreig/entry-1-2');
  const options = { dir, remove: true, userName: 'user01', readUsed: none };
  assert.equal(scanTempFiles({ ...options, now: Date.now() }).removed, 0, 'a running removal is left alone');
  assert.equal(scanTempFiles({ ...options, now: LATER() }).removed, 2);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['.cretli-trash-Foreig', 'android-user01']);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'android-user01')), []);
  assert.ok(fs.existsSync(path.join(foreign, 'data')), 'an entry the quarantine was not made for stays');
});

test('an entry whose name was taken meanwhile is kept under a name that is never removed', { skip: process.platform !== 'linux' }, (t) => {
  const { dir, add } = fixture(t);
  const target = add('cretli-old-aB3xYz');
  const held = quarantineEntry({ target, entry: fs.lstatSync(target), parent: fs.lstatSync(dir) });
  add('cretli-old-aB3xYz', 99);
  held?.restore();
  assert.equal(fs.statSync(path.join(target, 'data')).size, 99);
  const kept = String(fs.readdirSync(dir).find((item) => item.startsWith('.cretli-kept-')));
  assert.ok(fs.existsSync(path.join(dir, kept, fs.readdirSync(path.join(dir, kept))[0], 'data')));
  assert.equal(classifyTempName(kept), null);
});

test('a process that hides its files makes usage unknown, unless it is a system service', { skip: process.platform !== 'linux' || process.getuid?.() === 0 }, (t) => {
  const { dir } = fixture(t);
  const proc = path.join(dir, 'proc');
  const entry = (pid, cgroup) => {
    const base = path.join(proc, String(pid));
    fs.mkdirSync(path.join(base, 'fd'), { recursive: true });
    fs.writeFileSync(path.join(base, 'cgroup'), cgroup);
    fs.writeFileSync(path.join(base, 'status'), `Name:\tx\nUid:\t${process.getuid?.()}\t0\t0\t0\n`);
    return path.join(base, 'fd');
  };
  entry(process.pid, '0::/user.slice/server.service\n');
  const hidden = entry(4000001, '0::/user.slice/ssh-agent.service\n');
  fs.chmodSync(hidden, 0);
  assert.ok(readUsedTempPaths(dir, proc) instanceof Set, 'a hardened process elsewhere is accepted');
  fs.writeFileSync(path.join(proc, '4000001', 'cgroup'), '0::/system.slice/docker-0a1b.scope\n');
  assert.ok(readUsedTempPaths(dir, proc) instanceof Set, 'a system container is accepted');
  for (const group of ['/user.slice/server.service', '/user.slice/system.slice/run-1.scope', '/user.slice/app-terminal-1.scope', '/user.slice/session-2.scope']) {
    fs.writeFileSync(path.join(proc, '4000001', 'cgroup'), `0::${group}\n`);
    assert.equal(readUsedTempPaths(dir, proc), null, group);
  }
  const status = path.join(proc, '4000001', 'status');
  const live = fs.readFileSync(status, 'utf8');
  fs.writeFileSync(status, `${live}State:\tZ (zombie)\nThreads:\t1\n`);
  assert.ok(readUsedTempPaths(dir, proc) instanceof Set, 'an ended process that waits for its parent holds no files');
  fs.writeFileSync(status, `${live}State:\tZ (zombie)\nThreads:\t2\n`);
  assert.equal(readUsedTempPaths(dir, proc), null, 'another thread may still hold files');
  fs.chmodSync(hidden, 0o700);
});

test('a fresh change deep in the tree, another owner or unknown usage blocks removal', (t) => {
  const { dir, add } = fixture(t);
  const target = add('cretli-deep-aB3xYz/a/b');
  const now = LATER();
  const fresh = new Date(now - 1000);
  fs.utimesSync(path.join(target, 'data'), fresh, fresh);
  assert.equal(scanTempFiles({ dir, now, remove: true, readUsed: none }).removed, 0);
  const past = new Date(now - TEMP_MIN_AGE_MS * 2);
  fs.utimesSync(path.join(target, 'data'), past, past);
  assert.equal(scanTempFiles({ dir, now: Date.now(), remove: true, readUsed: none }).removed, 0, 'a recent ctime counts');
  assert.equal(scanTempFiles({ dir, now, remove: true, readUsed: none, uid: 987654 }).removed, 0);
  const blind = scanTempFiles({ dir, now, remove: true, readUsed: () => null });
  assert.deepEqual([blind.removed, blind.usageKnown], [0, false]);
  assert.ok(fs.existsSync(target));
  const failing = scanTempFiles({ dir, now, remove: true, readUsed: none, removeTree: () => { throw new Error('EACCES'); } });
  assert.deepEqual([failing.removed, failing.failed], [0, 1]);
});

test('finds paths used by a live process', { skip: process.platform !== 'linux' }, async (t) => {
  const { dir, add } = fixture(t);
  const cwd = add('cretli-cwd-aB3xYz');
  const opened = add('cretli-fd-aB3xYz');
  const argument = add('cretli-arg-aB3xYz');
  const child = spawn(process.execPath, ['-e', 'require("fs").openSync(process.argv[1],"r");console.log("ready");setInterval(()=>{},1e3)', path.join(opened, 'data'), `--config=${argument}`], { cwd, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve) => child.stdout.once('data', resolve));
  // Only the child is listed: a hardened process of the same user elsewhere on the host makes the usage unknown.
  const proc = fixture(t).dir;
  fs.symlinkSync(`/proc/${child.pid}`, path.join(proc, String(child.pid)));
  const readUsed = () => readUsedTempPaths(dir, proc);
  const items = [cwd, path.join(opened, 'data'), argument];
  for (const item of items) assert.ok(readUsed()?.has(item), item);
  const wholeHost = readUsedTempPaths(dir);
  if (wholeHost) for (const item of items) assert.ok(wholeHost.has(item), item);
  assert.equal(scanTempFiles({ dir, now: LATER(), remove: true, readUsed }).removed, 0);
  const closed = new Promise((resolve) => child.once('close', resolve));
  child.kill('SIGKILL');
  await closed;
  assert.equal(scanTempFiles({ dir, now: LATER(), remove: true, readUsed }).removed, 3);
});

test('the worker runs a dry scan', async (t) => {
  const { dir, add } = fixture(t);
  add('cretli-worker-aB3xYz');
  const result = await runTempScan({ dir, remove: false });
  assert.deepEqual([result.entries, result.removable, result.dryRun], [1, 0, true]);
  await assert.rejects(runTempScan({ dir: path.join(dir, 'missing'), remove: false }));
});

function monitorFixture() {
  const state = { now: 1_000_000, usedMb: 100, cleanup: false, saved: 0, published: [], scans: [], events: [] };
  const create = () => createTempFilesMonitor({
    now: () => state.now,
    env: {},
    readUsage: async () => ({ dir: '/tmp', totalMb: 32000, usedMb: state.usedMb, freeMb: 1, usedPercent: Math.round(state.usedMb / 320), dedicated: true }),
    scan: async ({ remove }) => {
      state.scans.push(remove);
      return /** @type {any} */ ({ at: new Date(0).toISOString(), bytes: 0, groups: [], dryRun: !remove, removed: remove ? 2 : 0, freedBytes: 5, failed: 0 });
    },
    isCleanupEnabled: () => state.cleanup,
    publish: (input) => { state.published.push(input); },
    recordDiagnostic: (event) => { state.events.push(event); },
    episodes: { load: () => state.saved, save: (value) => { state.saved = value; } },
  });
  return { state, create };
}

test('scans hourly, removes only when enabled, and records each scan', async () => {
  const { state, create } = monitorFixture();
  const monitor = create();
  await monitor.tick();
  state.now += 5 * 60_000;
  await monitor.tick();
  assert.deepEqual(state.scans, [false]);
  state.cleanup = true;
  state.now += TEMP_SCAN_INTERVAL_MS;
  await monitor.tick();
  assert.deepEqual(state.scans, [false, true]);
  assert.deepEqual(state.events, ['temp-files', 'temp-files']);
  assert.equal(monitor.status().lastCleanup.removed, 2);
});

test('concurrent callers never scan at the same time, also after a failed scan', async () => {
  let active = 0;
  let peak = 0;
  let calls = 0;
  const monitor = createTempFilesMonitor({
    env: {}, isCleanupEnabled: () => false, publish: () => {}, episodes: { load: () => 0, save: () => {} },
    readUsage: async () => null,
    scan: async ({ remove }) => {
      active += 1; calls += 1; peak = Math.max(peak, active);
      const call = calls;
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      if (call === 1) throw new Error('scan failed');
      return /** @type {any} */ ({ bytes: 0, dryRun: !remove, removed: 0, groups: [] });
    },
  });
  const results = await Promise.allSettled([monitor.tick(), monitor.cleanupNow(), monitor.cleanupNow(), monitor.cleanupNow()]);
  assert.equal(results.filter((row) => row.status === 'rejected').length, 1, 'only the failed scan rejects');
  assert.deepEqual([calls, peak], [4, 1]);
  assert.equal(monitor.status().scanning, false);
});

test('one notification per episode, also across a server restart', async () => {
  const { state, create } = monitorFixture();
  let monitor = create();
  state.usedMb = 9000;
  await monitor.tick();
  await monitor.tick();
  assert.equal(state.published.length, 1);
  monitor = create();
  await monitor.tick();
  assert.equal(state.published.length, 1, 'restart keeps the episode');
  assert.equal(monitor.status().alarm, true);
  state.usedMb = 100;
  await monitor.tick();
  assert.equal(monitor.status().alarm, false);
  state.now += 1000;
  state.usedMb = 9000;
  await monitor.tick();
  assert.equal(state.published.length, 2);
  assert.notEqual(state.published[0].fingerprint, state.published[1].fingerprint);
});

test('limits come from the environment and ignore invalid values', () => {
  assert.deepEqual(resolveTempLimits({}), { maxUsedMb: 8192, maxUsedPercent: 50 });
  assert.deepEqual(resolveTempLimits({ CRETLI_TEMP_MAX_USED_MB: '100', CRETLI_TEMP_MAX_USED_PERCENT: '400' }), { maxUsedMb: 100, maxUsedPercent: 50 });
});

test('the agent-driven Browser, widgets and integrations are not a person', () => {
  assert.equal(isTempFilesHumanRequest({ headers: {} }), true);
  assert.equal(isTempFilesHumanRequest({ headers: { [BROWSER_AGENT_PAGE_HEADER]: getBrowserAgentPageToken() } }), false);
  assert.equal(isTempFilesHumanRequest({ headers: {}, widgetAccess: {} }), false);
  assert.equal(isTempFilesHumanRequest({ headers: {}, mcpIntegration: {} }), false);
});

test('routes are for a signed-in person only', async () => {
  const handlers = {};
  const app = /** @type {any} */ (Object.fromEntries(['get', 'patch', 'post'].map((method) => [method, (route, fn) => { handlers[`${method} ${route}`] = fn; }])));
  let human = false;
  let cleanups = 0;
  const settings = { tempFiles: { other: 1 } };
  registerTempFilesRoutes(app, {
    isHumanRequest: () => human,
    loadSettings: () => settings,
    saveSettings: () => {},
    monitor: /** @type {any} */ ({ status: () => ({ usage: null }), cleanupNow: async () => { cleanups += 1; return { removed: 1, freedBytes: 2, failed: 0 }; } }),
  });
  const call = async (key, body) => {
    const res = { code: 200, json: null };
    await handlers[key]({ body }, { status(code) { res.code = code; return this; }, json(value) { res.json = value; return this; } });
    return res;
  };
  for (const key of ['get /api/temp-files', 'patch /api/temp-files', 'post /api/temp-files/cleanup']) assert.equal((await call(key, { cleanupEnabled: true })).code, 403, key);
  assert.equal(cleanups, 0);
  human = true;
  assert.equal((await call('patch /api/temp-files', { cleanupEnabled: 'yes' })).code, 400);
  assert.equal((await call('patch /api/temp-files', { cleanupEnabled: true })).code, 200);
  assert.deepEqual(settings.tempFiles, { other: 1, cleanupEnabled: true });
  assert.equal((await call('post /api/temp-files/cleanup')).json.removed, 1);
});
