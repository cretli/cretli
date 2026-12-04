// Tests for the write operations in scripts/server-agent (stage 7a): the
// cretli-ops forced-command wrapper, the root ops-helper (operation lifecycle)
// and ops-exec (the body of the transient unit).
//
// Like tests/server-agent.test.js, every script is copied with only its
// `# BEGIN BIN` / `# END BIN` block replaced. The fake systemd-run starts the
// real ops-exec copy in the background (as systemd would), so the lifecycle
// runs end to end against fake systemctl, apt-get, unattended-upgrade and
// logger binaries that record their argv in $CALL_LOG.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { opsProcess } from '../lib/servers/ops-runner.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scriptsDir = path.join(repoRoot, 'scripts/server-agent');
const SYSTEM_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

const tempDirs = [];
test.after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});
function tempDir(prefix = 'cretli-ops-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const realCache = new Map();
function real(name) {
  if (!realCache.has(name)) {
    const r = spawnSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8', env: { PATH: SYSTEM_PATH } });
    realCache.set(name, r.status === 0 ? r.stdout.trim() : null);
  }
  const found = realCache.get(name);
  if (!found) throw new Error(`required tool not found: ${name}`);
  return found;
}

function writeFile(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (mode !== undefined) fs.chmodSync(file, mode);
}

/** Executable fake that appends "<name> [arg]..." to $CALL_LOG, then runs body. */
function fake(dir, name, body = '') {
  const file = path.join(dir, name);
  writeFile(file, [
    '#!/bin/sh',
    `{ printf '%s' '${name}'; for a in "$@"; do printf ' [%s]' "$a"; done; printf '\\n'; } >> "$CALL_LOG"`,
    body,
    '',
  ].join('\n'), 0o755);
  return file;
}
const passthrough = (dir, name) => fake(dir, name, `exec ${real(name)} "$@"`);

function blockAssignments(text) {
  const m = text.match(/# BEGIN BIN\n([\s\S]*?)# END BIN/);
  assert.ok(m, 'BIN block present');
  return Object.fromEntries(m[1].split('\n').filter(Boolean).map((line) => {
    const eq = line.indexOf('=');
    return [line.slice(0, eq), line.slice(eq + 1)];
  }));
}

/** Copy a script with only its BIN block replaced; every key must exist. */
function patchedCopy(name, values, dir) {
  const text = fs.readFileSync(path.join(scriptsDir, name), 'utf8');
  const original = blockAssignments(text);
  for (const key of Object.keys(values)) assert.ok(key in original, `${key} exists in the ${name} BIN block`);
  const lines = Object.keys(original).map((key) => `${key}=${key in values ? values[key] : original[key]}`);
  const target = path.join(dir, name);
  writeFile(target, text.replace(/# BEGIN BIN\n[\s\S]*?# END BIN/, `# BEGIN BIN\n${lines.join('\n')}\n# END BIN`), 0o755);
  return target;
}

function run(script, args, env, timeout = 120000) {
  const p = spawnSync('/bin/sh', [script, ...args], { env, encoding: 'utf8', timeout });
  return { status: p.status, stdout: p.stdout, stderr: p.stderr };
}

function runAsync(script, args, env) {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', [script, ...args], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function calls(log) {
  return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
}

const ID1 = '123e4567-e89b-42d3-a456-426614174000';
const ID2 = '9b2f1c3e-0a4d-4f5b-8c6d-7e8f9a0b1c2d';
const ID3 = 'aaaaaaaa-bbbb-4ccc-9ddd-eeeeeeeeeeee';

// Inputs rejected by both the wrapper and the helper.
const BAD_IDS = ['nope', '123e4567-e89b-12d3-a456-426614174000', '123e4567-e89b-42d3-c456-426614174000',
  '123e4567e89b42d3a456426614174000', '123e4567-e89b-42d3-a456-42661417400g', '-23e4567-e89b-42d3-a456-426614174000'];
const BAD_INSTANCES = ['-x', 'a/b', 'a;b', 'a$b', 'a*', 'a'.repeat(65), 'a@b'];
const BAD_UNITS = ['other.service', '-nginx.service', 'nginx', 'nginx.socket', 'nginx.service;id', '../nginx.service', 'ngi*x.service', 'a b.service'];

// ---------------------------------------------------------------------------
// cretli-ops wrapper.

function wrapperSystem() {
  const dir = tempDir('cretli-ops-wrapper-');
  const log = path.join(dir, 'calls');
  const units = path.join(dir, 'restart-units');
  writeFile(units, 'nginx.service\napp@web-1.service\n');
  const sudo = fake(dir, 'sudo', 'printf "%s\\n" sudo-ok');
  const script = patchedCopy('cretli-ops', { BIN_SUDO: sudo, RESTART_UNITS: units }, dir);
  return { script, log, env: (command) => ({ PATH: path.join(dir, 'empty'), CALL_LOG: log, SSH_ORIGINAL_COMMAND: command }) };
}

test('cretli-ops wrapper: invalid ids, verbs, units, metacharacters and leading dashes give exit 2 without running anything', () => {
  const w = wrapperSystem();
  const commands = [
    '', ' ', 'reboot', `reboot ${ID1} i`, `install ${ID1} i curl`, `shell ${ID1} i`, `snapshot`, `version`, `ops-history 0`,
    `security-upgrade ${ID1}`, `security-upgrade ${ID1} i extra`, `restart ${ID1} i`, `restart ${ID1} i nginx.service extra`,
    `SECURITY-UPGRADE ${ID1} i`, `restart  ${ID1} i nginx.service`,
    `security-upgrade ${ID1} i;id`, `security-upgrade ${ID1} $(id)`, `security-upgrade ${ID1} i|id`, `security-upgrade ${ID1} i\nid`,
    `restart ${ID1} i nginx.service&&id`, `restart ${ID1} i 'nginx.service'`, `restart ${ID1} i nginx.service#`,
    `restart ${ID1} i ${'a'.repeat(250)}.service`,
  ];
  for (const id of BAD_IDS) commands.push(`security-upgrade ${id} i`, `restart ${id} i nginx.service`);
  for (const inst of BAD_INSTANCES) commands.push(`security-upgrade ${ID1} ${inst}`);
  for (const unit of BAD_UNITS) commands.push(`restart ${ID1} i ${unit}`);
  for (const command of commands) {
    const p = run(w.script, [], w.env(command));
    assert.equal(p.status, 2, JSON.stringify(command));
    assert.equal(p.stdout, '{"error":"bad-request"}\n', JSON.stringify(command));
  }
  const p = run(w.script, [], { PATH: '/nonexistent', CALL_LOG: w.log });
  assert.equal(p.status, 2, 'no SSH_ORIGINAL_COMMAND');
  assert.deepEqual(calls(w.log), [], 'sudo never ran');
});

test('cretli-ops wrapper: valid requests go only to the fixed ops-helper through sudo -n', () => {
  const w = wrapperSystem();
  assert.equal(run(w.script, [], w.env(`security-upgrade ${ID1} inst-1`)).status, 0);
  assert.equal(run(w.script, [], w.env(`restart ${ID1} inst-1 app@web-1.service`)).status, 0);
  assert.deepEqual(calls(w.log), [
    `sudo [-n] [--] [/usr/local/lib/cretli-agent/ops-helper] [security-upgrade] [${ID1}] [inst-1] []`,
    `sudo [-n] [--] [/usr/local/lib/cretli-agent/ops-helper] [restart] [${ID1}] [inst-1] [app@web-1.service]`,
  ]);
});

test('cretli-ops wrapper: first byte clears the runner auth deadline before a delayed helper finishes', async () => {
  const w = wrapperSystem();
  const dir = path.dirname(w.script);
  writeFile(path.join(dir, 'sudo'), '#!/bin/sh\nsleep 1\nprintf \'{"state":"done"}\\n\'\n', 0o755);
  const result = await opsProcess('/bin/sh', [w.script], {
    env: w.env(`security-upgrade ${ID1} inst-1`), authTimeoutMs: 300, timeoutMs: 5000,
  });
  assert.equal(result.timedOut, false);
  assert.equal(result.code, 0);
  assert.equal(result.stdout[0], ' ', 'the wrapper signals readiness before the helper returns JSON');
  assert.deepEqual(JSON.parse(result.stdout), { state: 'done' });
});

// ---------------------------------------------------------------------------
// ops-helper + ops-exec lifecycle.

/**
 * A fake host: sysroot with the installed ops files, fake binaries and the
 * real ops-exec copy started by the fake systemd-run in the background.
 * Switches live in $STATE: "systemd-run-fail" (start error), "systemd-run-hold"
 * (unit starts but ops-exec never runs), "unit-<name>" (ActiveState of a unit),
 * "show-hook" (script run by "systemctl show --value"), "sleep-hook" (script run
 * by the helper's sleep), "restart-sleep" (seconds "systemctl restart" takes).
 */
function opsSystem({ os = 'debian', hostAptConf = false, template = true, awk = 'awk' } = {}) {
  const base = tempDir('cretli-ops-sys-');
  const root = path.join(base, 'root');
  const bin = path.join(base, 'bin');
  const state = path.join(base, 'state');
  const log = path.join(base, 'calls');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  writeFile(path.join(root, 'etc/cretli-agent/restart-units'), 'nginx.service\napp@web-1.service\n');
  writeFile(path.join(root, 'etc/cretli-agent/apt-ops.conf'), 'Dir::Etc::main "/run/cretli-agent/apt-ops-main.conf";\n');
  if (template) fs.copyFileSync(path.join(scriptsDir, 'apt-ops-main.conf.in'), path.join(root, 'etc/cretli-agent/apt-ops-main.conf.in'));
  writeFile(path.join(root, 'etc/os-release'), os === 'debian'
    ? 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nID=debian\nVERSION_CODENAME=bookworm\n'
    : os === 'ubuntu' ? 'NAME="Ubuntu"\nID=ubuntu\nVERSION_CODENAME=noble\n' : 'ID=fedora\n');
  if (hostAptConf) writeFile(path.join(root, 'etc/apt/apt.conf'), 'Acquire::http::Proxy "http://proxy:3128";\n');
  writeFile(path.join(root, 'var/log/unattended-upgrades/unattended-upgrades.log'),
    '2026-11-01 06:00:00,000 INFO Packages that will be upgraded: oldpkg\n');

  const common = {
    BIN_AWK: fake(bin, 'awk', `exec ${real(awk)} "$@"`), BIN_CHMOD: passthrough(bin, 'chmod'), BIN_DATE: passthrough(bin, 'date'),
    BIN_FLOCK: passthrough(bin, 'flock'), BIN_MKDIR: passthrough(bin, 'mkdir'), BIN_MKTEMP: passthrough(bin, 'mktemp'),
    BIN_MV: passthrough(bin, 'mv'), BIN_RM: passthrough(bin, 'rm'), BIN_LOGGER: fake(bin, 'logger'),
    BIN_SYSTEMCTL: fake(bin, 'systemctl', [
      'u=; for a in "$@"; do u=$a; done',
      'case "$1" in',
      `  restart) s=0; [ -f '${state}/restart-sleep' ] && s=$(cat '${state}/restart-sleep'); ${real('sleep')} "$s"; [ -f '${state}/restart-fail' ] && exit 1; exit 0;;`,
      'esac',
      'for a in "$@"; do',
      `  if [ "$a" = --value ]; then [ -f '${state}/show-hook' ] && sh '${state}/show-hook'; [ -f '${state}/unit-'"$u" ] && exec cat '${state}/unit-'"$u"; echo inactive; exit 0; fi`,
      'done',
      'printf "ActiveState=active\\nSubState=running\\n"',
    ].join('\n')),
  };
  const aptFake = (name, body = '') => fake(bin, name, [
    `printf '  env APT_CONFIG=%s DEBIAN_FRONTEND=%s\\n' "$APT_CONFIG" "$DEBIAN_FRONTEND" >> "$CALL_LOG"`,
    `if [ -f '${state}/${name}-fail' ]; then exit 100; fi`,
    body,
  ].join('\n'));
  const exec = patchedCopy('ops-exec', {
    ...common,
    BIN_APT_GET: aptFake('apt-get'),
    BIN_UNATTENDED_UPGRADE: aptFake('unattended-upgrade', [
      `[ ! -f '${state}/upgrade-sleep' ] || { trap 'echo term >> "${state}/child-term"; ${real('sleep')} 1; echo exit >> "${state}/child-exit"; exit 143' TERM; ${real('sleep')} 30 & wait $!; }`,
      `printf '%s\\n' '2026-11-29 06:00:00,000 INFO Packages that will be upgraded: libssl3 openssl' >> '${root}/var/log/unattended-upgrades/unattended-upgrades.log'`,
    ].join('\n')),
    SYSROOT: root,
  }, path.join(base, 'exec'));
  const systemdRun = fake(bin, 'systemd-run', [
    'unit=; for a in "$@"; do case "$a" in --unit=*) unit=${a#--unit=};; esac; done',
    'op=; for a in "$@"; do op=$a; done',
    `[ -f '${state}/systemd-run-fail' ] && exit 1`,
    `[ -f '${state}/systemd-run-delay' ] && ${real('sleep')} "$(cat '${state}/systemd-run-delay')"`,
    `echo active > '${state}/unit-'"$unit.service"`,
    `[ -f '${state}/systemd-run-hold' ] && exit 0`,
    `( /bin/sh '${exec}' "$op"; echo inactive > '${state}/unit-'"$unit.service" ) 9>&- </dev/null >/dev/null 2>&1 &`,
    'exit 0',
  ].join('\n'));
  const helper = patchedCopy('ops-helper', {
    ...common,
    BIN_ID: fake(bin, 'id', 'printf "%s\\n" "${FAKE_UID:-0}"'),
    BIN_HEAD: passthrough(bin, 'head'),
    BIN_SLEEP: fake(bin, 'sleep', `[ -f '${state}/sleep-hook' ] && sh '${state}/sleep-hook'; exec ${real('sleep')} 0.02`),
    BIN_SYSTEMD_RUN: systemdRun,
    EXEC_PATH: exec,
    SYSROOT: root,
  }, path.join(base, 'helper'));
  const registry = path.join(root, 'var/lib/cretli-agent/ops');
  const env = { PATH: path.join(base, 'empty'), CALL_LOG: log };
  return {
    base, root, state, log, helper, exec, registry, env,
    run: (args, extra = {}) => run(helper, args, { ...env, ...extra }),
    runAsync: (args) => runAsync(helper, args, env),
    record: (id) => fs.readFileSync(path.join(registry, `${id}.json`), 'utf8'),
    json: (id) => JSON.parse(fs.readFileSync(path.join(registry, `${id}.json`), 'utf8')),
    flag: (name, content = '') => writeFile(path.join(state, name), content),
    unflag: (name) => fs.rmSync(path.join(state, name), { force: true }),
    calls: (prefix) => calls(log).filter((l) => !prefix || l.startsWith(`${prefix} `)),
  };
}

function writeRecord(sys, id, fields) {
  const r = { operationId: id, instanceId: 'inst-1', verb: 'restart', arg: 'nginx.service', state: 'running', reason: '',
    startedAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), finishedAt: '', result: null, ...fields };
  const keys = ['operationId', 'instanceId', 'verb', 'arg', 'state', 'reason', 'startedAt', 'finishedAt'];
  const text = `{${keys.map((k) => `"${k}":"${r[k]}"`).join(',\n')},\n"result":${JSON.stringify(r.result)}}\n`;
  writeFile(path.join(sys.registry, `${id}.json`), text, 0o600);
}
const isoAgo = (s) => new Date(Date.now() - s * 1000).toISOString().replace(/\.\d+Z$/, 'Z');

test('ops-helper: called directly with the invalid inputs it exits 2 before running any program', () => {
  const sys = opsSystem();
  const argSets = [[], ['restart', ID1, 'i'], ['restart', ID1, 'i', 'nginx.service', 'x'], ['reboot', ID1, 'i', ''],
    ['install', ID1, 'i', 'curl'], ['Restart', ID1, 'i', 'nginx.service'], ['security-upgrade', ID1, 'i', 'extra'],
    ['security-upgrade', ID1, 'i', 'nginx.service']];
  for (const id of BAD_IDS) argSets.push(['security-upgrade', id, 'i', ''], ['restart', id, 'i', 'nginx.service']);
  for (const inst of BAD_INSTANCES) argSets.push(['security-upgrade', ID1, inst, ''], ['restart', ID1, inst, 'nginx.service']);
  for (const unit of BAD_UNITS) argSets.push(['restart', ID1, 'i', unit]);
  for (const args of argSets) {
    const p = sys.run(args);
    assert.equal(p.status, 2, JSON.stringify(args));
    assert.equal(p.stdout, '{"error":"bad-request"}\n', JSON.stringify(args));
  }
  assert.deepEqual(sys.calls(), [], 'no program ran, not even id');
  assert.ok(!fs.existsSync(sys.registry), 'no registry was created');
});

test('ops-helper: refuses when not root and security-upgrade when the APT configuration is not installed', () => {
  const sys = opsSystem();
  let p = sys.run(['restart', ID1, 'i', 'nginx.service'], { FAKE_UID: '1000' });
  assert.equal(p.status, 1);
  assert.deepEqual(JSON.parse(p.stdout), { state: 'failed', reason: 'denied' });
  fs.rmSync(path.join(sys.root, 'etc/cretli-agent/apt-ops.conf'));
  p = sys.run(['security-upgrade', ID1, 'i', '']);
  assert.equal(p.status, 1);
  assert.deepEqual(JSON.parse(p.stdout), { state: 'failed', reason: 'not-installed' });
  assert.deepEqual(sys.calls('systemd-run'), []);
  assert.ok(sys.calls('logger').every((l) => l.startsWith('logger [-t] [cretli-ops]')));
});

test('ops-helper: a new restart reads the registry only after flock, starts the unit under the lock and returns the final state', () => {
  const sys = opsSystem();
  writeRecord(sys, ID3, { state: 'done', startedAt: isoAgo(3600), finishedAt: isoAgo(3590) });
  const p = sys.run(['restart', ID1, 'inst-1', 'nginx.service']);
  assert.equal(p.status, 0, p.stderr);
  const out = JSON.parse(p.stdout);
  assert.equal(out.state, 'done');
  assert.equal(out.operationId, ID1);
  assert.equal(out.instanceId, 'inst-1');
  assert.deepEqual(out.result, { activeState: 'active', subState: 'running' });
  assert.match(out.startedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.match(out.finishedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.deepEqual(sys.json(ID1), out, 'the answer is the stored record');
  assert.equal(fs.statSync(path.join(sys.registry, `${ID1}.json`)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(sys.registry).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(sys.registry).filter((f) => f.startsWith('.record')), [], 'no temporary file is left');
  assert.equal(sys.json(ID3).state, 'done', 'the earlier record is untouched');

  // Order in the helper: lock, read registry, write record, systemd-run, unlock.
  // Log entries can span lines (awk programs), so positions are taken in the raw log.
  const raw = fs.readFileSync(sys.log, 'utf8');
  const lock = raw.indexOf('flock [-x] [9]');
  const firstRead = raw.indexOf(`/var/lib/cretli-agent/ops/${ID3}.json]`);
  const write = raw.indexOf(`[/var/lib/cretli-agent/ops/${ID1}.json]`.slice(1));
  const start = raw.indexOf('systemd-run [');
  const unlock = raw.indexOf('flock [-u] [9]');
  assert.ok(lock >= 0 && firstRead > lock, 'the registry is read only after flock');
  assert.ok(!raw.slice(0, lock).includes(`${ID3}.json`), 'nothing read the registry before the lock');
  assert.ok(write > firstRead && start > write, 'running is recorded before the unit starts');
  assert.ok(unlock > start, 'systemd-run runs while the lock is held (first unlock comes after it)');
  assert.deepEqual(sys.calls('systemd-run'), [
    `systemd-run [--quiet] [--unit=cretli-op-${ID1}] [--collect] [--property=Type=exec] [--property=KillMode=mixed] [--property=KillSignal=SIGTERM] [--property=RuntimeMaxSec=900] [--property=TimeoutStopSec=300] [${sys.exec}] [${ID1}]`,
  ]);
  assert.ok(sys.calls('systemctl').includes('systemctl [restart] [--] [nginx.service]'));
  const logs = sys.calls('logger');
  assert.ok(logs.includes(`logger [-t] [cretli-ops] [op=${ID1} instance=inst-1 verb=restart arg=nginx.service state=running]`), logs.join('\n'));
  assert.ok(logs.includes(`logger [-t] [cretli-ops] [op=${ID1} instance=inst-1 verb=restart arg=nginx.service state=done]`), logs.join('\n'));
});

test('ops-helper: the same id after completion returns the stored result without a second systemd-run', () => {
  const sys = opsSystem();
  const first = sys.run(['restart', ID1, 'inst-1', 'nginx.service']);
  const second = sys.run(['restart', ID1, 'inst-1', 'nginx.service']);
  assert.equal(second.status, 0);
  assert.equal(second.stdout, first.stdout);
  assert.equal(sys.calls('systemd-run').length, 1);
  assert.equal(sys.calls('systemctl').filter((l) => l.startsWith('systemctl [restart]')).length, 1);
  assert.equal(sys.calls('logger').filter((l) => l.includes(`op=${ID1}`)).length, 4, 'every call is logged');
});

test('ops-helper: the same id while running waits like the first call and gets the same result', () => {
  const sys = opsSystem();
  sys.flag('systemd-run-hold');
  // First call: the unit never finishes, so after the 16-minute poll budget
  // (fake sleep) the helper answers "running".
  let p = sys.run(['restart', ID1, 'inst-1', 'nginx.service']);
  assert.equal(p.status, 0, p.stderr);
  assert.equal(JSON.parse(p.stdout).state, 'running');
  assert.equal(sys.calls('sleep').length, 480, 'polls every 2 s for 16 minutes');
  // Replay while running: no second unit, it waits again and ends with the
  // result written by the (now finishing) operation.
  fs.writeFileSync(path.join(sys.state, 'sleep-hook'), `[ -f '${sys.state}/done' ] || { touch '${sys.state}/done'; /bin/sh '${sys.exec}' '${ID1}' >/dev/null 2>&1; }\n`);
  p = sys.run(['restart', ID1, 'inst-1', 'nginx.service']);
  assert.equal(p.status, 0);
  assert.equal(JSON.parse(p.stdout).state, 'done');
  assert.equal(sys.calls('systemd-run').length, 1, 'no second systemd-run');
  assert.ok(sys.calls('sleep').length > 480, 'the replay waited');
  assert.equal(sys.run(['restart', ID1, 'inst-1', 'nginx.service']).stdout, p.stdout, 'and later replays return the same result');
});

test('ops-helper: another id while an operation runs answers busy (exit 3) without starting anything', () => {
  const sys = opsSystem();
  writeRecord(sys, ID1, {});
  sys.flag(`unit-cretli-op-${ID1}.service`, 'active\n');
  const p = sys.run(['security-upgrade', ID2, 'inst-1', '']);
  assert.equal(p.status, 3);
  assert.deepEqual(JSON.parse(p.stdout), { state: 'busy', operationId: ID1 });
  assert.deepEqual(sys.calls('systemd-run'), []);
  assert.ok(!fs.existsSync(path.join(sys.registry, `${ID2}.json`)));
  assert.ok(sys.calls('logger').some((l) => l.includes(`op=${ID2}`) && l.includes('state=busy')));
});

test('ops-helper: parallel calls are serialised by the lock', async () => {
  const sys = opsSystem();
  sys.flag('systemd-run-delay', '1');
  sys.flag('restart-sleep', '2');
  const [a, b] = await Promise.all([
    sys.runAsync(['restart', ID1, 'inst-1', 'nginx.service']),
    sys.runAsync(['restart', ID2, 'inst-1', 'app@web-1.service']),
  ]);
  const results = [a, b].map((r) => (r.status === 3 ? 'busy' : JSON.parse(r.stdout).state)).sort();
  assert.deepEqual(results, ['busy', 'done'], `${a.stdout} ${b.stdout}`);
  assert.equal(sys.calls('systemd-run').length, 1, 'exactly one unit was started');

  // Same id twice in parallel: one unit, both get the same final record.
  const sys2 = opsSystem();
  sys2.flag('systemd-run-delay', '1');
  const [c, d] = await Promise.all([
    sys2.runAsync(['restart', ID3, 'inst-1', 'nginx.service']),
    sys2.runAsync(['restart', ID3, 'inst-1', 'nginx.service']),
  ]);
  assert.equal(c.status, 0);
  assert.equal(d.status, 0);
  assert.equal(c.stdout, d.stdout);
  assert.equal(JSON.parse(c.stdout).state, 'done');
  assert.equal(sys2.calls('systemd-run').length, 1);
});

test('ops-helper: a systemd-run failure is stored as failed/start-failed', () => {
  const sys = opsSystem();
  sys.flag('systemd-run-fail');
  const p = sys.run(['restart', ID1, 'inst-1', 'nginx.service']);
  assert.equal(p.status, 0);
  const out = JSON.parse(p.stdout);
  assert.equal(out.state, 'failed');
  assert.equal(out.reason, 'start-failed');
  assert.deepEqual(sys.json(ID1), out);
  assert.ok(sys.calls('logger').some((l) => l.includes('state=failed')));
  // The next operation is not blocked.
  sys.unflag('systemd-run-fail');
  assert.equal(JSON.parse(sys.run(['restart', ID2, 'inst-1', 'nginx.service']).stdout).state, 'done');
});

test('ops-helper: a running record without a unit becomes failed/lost after 60 s, a younger one is left alone', () => {
  // Older than 60 s, unit gone: another id reconciles it and then runs.
  let sys = opsSystem();
  writeRecord(sys, ID1, { startedAt: isoAgo(120), instanceId: 'inst-9', verb: 'security-upgrade', arg: '' });
  let p = sys.run(['restart', ID2, 'inst-1', 'nginx.service']);
  assert.equal(JSON.parse(p.stdout).state, 'done', p.stdout);
  const lost = sys.json(ID1);
  assert.equal(lost.state, 'failed');
  assert.equal(lost.reason, 'lost');
  assert.equal(lost.instanceId, 'inst-9', 'the stored fields are kept, not the caller\'s');
  assert.equal(lost.verb, 'security-upgrade');

  // The same id: the replay itself reconciles and returns lost.
  sys = opsSystem();
  writeRecord(sys, ID1, { startedAt: isoAgo(120) });
  p = sys.run(['restart', ID1, 'inst-1', 'nginx.service']);
  assert.equal(p.status, 0);
  assert.deepEqual([JSON.parse(p.stdout).state, JSON.parse(p.stdout).reason], ['failed', 'lost']);
  assert.deepEqual(sys.calls('systemd-run'), []);

  // Younger than 60 s: unchanged, so the host stays busy.
  sys = opsSystem();
  writeRecord(sys, ID1, { startedAt: isoAgo(10) });
  const before = sys.record(ID1);
  p = sys.run(['restart', ID2, 'inst-1', 'nginx.service']);
  assert.equal(p.status, 3);
  assert.equal(sys.record(ID1), before);

  // Older but the unit is still active: unchanged and busy.
  sys = opsSystem();
  writeRecord(sys, ID1, { startedAt: isoAgo(600) });
  sys.flag(`unit-cretli-op-${ID1}.service`, 'deactivating\n');
  p = sys.run(['restart', ID2, 'inst-1', 'nginx.service']);
  assert.equal(p.status, 3);
  assert.equal(sys.json(ID1).state, 'running');
});

test('ops-helper: a final state written between the record read and the systemd check is not overwritten', () => {
  const sys = opsSystem();
  writeRecord(sys, ID1, { startedAt: isoAgo(300) });
  // ops-exec finishing exactly while the helper asks systemd about the unit.
  const done = `{"operationId":"${ID1}",\n"instanceId":"inst-1",\n"verb":"restart",\n"arg":"nginx.service",\n"state":"done",\n"reason":"",\n"startedAt":"${isoAgo(300)}",\n"finishedAt":"${isoAgo(1)}",\n"result":{"activeState":"active","subState":"running"}}\n`;
  writeFile(path.join(sys.state, 'done-record'), done);
  sys.flag('show-hook', `cp '${path.join(sys.state, 'done-record')}' '${path.join(sys.registry, `${ID1}.json`)}'\n`);
  const p = sys.run(['restart', ID2, 'inst-1', 'nginx.service']);
  assert.equal(JSON.parse(p.stdout).state, 'done');
  assert.equal(sys.json(ID1).state, 'done', 'not turned into lost');
  assert.equal(sys.record(ID1), done);
});

test('ops-helper: retention removes finished records older than 90 days and tolerates corrupt files', () => {
  const sys = opsSystem();
  writeRecord(sys, ID1, { state: 'done', startedAt: isoAgo(100 * 86400), finishedAt: isoAgo(100 * 86400) });
  writeRecord(sys, ID3, { state: 'failed', reason: 'restart-failed', startedAt: isoAgo(10 * 86400), finishedAt: isoAgo(10 * 86400) });
  writeFile(path.join(sys.registry, 'ffffffff-ffff-4fff-bfff-ffffffffffff.json'), 'garbage {"state":"running"\n');
  const p = sys.run(['restart', ID2, 'inst-1', 'nginx.service']);
  assert.equal(JSON.parse(p.stdout).state, 'done', 'a corrupt record neither breaks the helper nor makes it busy');
  assert.ok(!fs.existsSync(path.join(sys.registry, `${ID1}.json`)), 'older than 90 days: removed');
  assert.ok(fs.existsSync(path.join(sys.registry, `${ID3}.json`)), 'younger: kept');
  assert.ok(fs.existsSync(path.join(sys.registry, 'ffffffff-ffff-4fff-bfff-ffffffffffff.json')), 'corrupt file is left alone');

  // A corrupt record for the requested id is reported, never re-run.
  writeFile(path.join(sys.registry, `${ID3}.json`), 'garbage\n');
  const q = sys.run(['restart', ID3, 'inst-1', 'nginx.service']);
  assert.equal(q.status, 1);
  assert.deepEqual(JSON.parse(q.stdout), { state: 'failed', reason: 'corrupt-record' });
  assert.equal(sys.calls('systemd-run').length, 1);
});

// ---------------------------------------------------------------------------
// ops-exec.

function execOnly(sys, id, fields) {
  fs.mkdirSync(sys.registry, { recursive: true });
  writeRecord(sys, id, fields);
  return run(sys.exec, [id], sys.env);
}

test('ops-exec: security-upgrade runs apt-get update then unattended-upgrade with APT_CONFIG and DEBIAN_FRONTEND and no -o', () => {
  const sys = opsSystem();
  fs.writeFileSync(path.join(sys.root, 'run-reboot'), '');
  writeFile(path.join(sys.root, 'run/reboot-required'), '');
  const p = execOnly(sys, ID1, { verb: 'security-upgrade', arg: '' });
  assert.equal(p.status, 0, p.stderr);
  const lines = calls(sys.log).filter((l) => /^(apt-get|unattended-upgrade| {2}env)( |$)/.test(l));
  const conf = path.join(sys.root, 'etc/cretli-agent/apt-ops.conf');
  assert.deepEqual(lines, [
    'apt-get [update]', `  env APT_CONFIG=${conf} DEBIAN_FRONTEND=noninteractive`,
    'unattended-upgrade', `  env APT_CONFIG=${conf} DEBIAN_FRONTEND=noninteractive`,
  ]);
  assert.ok(!calls(sys.log).some((l) => l.includes('[-o]')), 'no -o option anywhere');
  const rec = sys.json(ID1);
  assert.equal(rec.state, 'done');
  assert.deepEqual(rec.result, { updatedPackages: ['libssl3', 'openssl'], rebootRequired: true }, 'only log lines written during the run count');
  assert.ok(sys.calls('logger').includes(`logger [-t] [cretli-ops] [op=${ID1} instance=inst-1 verb=security-upgrade arg= state=done]`));
});

test('ops-exec: generates apt-ops-main.conf from the template, with #include only when /etc/apt/apt.conf exists', () => {
  const template = fs.readFileSync(path.join(scriptsDir, 'apt-ops-main.conf.in'), 'utf8');
  const debianLine = 'Unattended-Upgrade::Origins-Pattern { "origin=Debian,codename=${distro_codename}-security,label=Debian-Security"; };';
  const ubuntuLine = 'Unattended-Upgrade::Allowed-Origins { "${distro_id}:${distro_codename}-security"; };';
  for (const [os, hostAptConf, line] of [['debian', false, debianLine], ['debian', true, debianLine], ['ubuntu', false, ubuntuLine]]) {
    const sys = opsSystem({ os, hostAptConf });
    assert.equal(execOnly(sys, ID1, { verb: 'security-upgrade', arg: '' }).status, 0);
    const file = path.join(sys.root, 'run/cretli-agent/apt-ops-main.conf');
    const text = fs.readFileSync(file, 'utf8');
    const expected = (hostAptConf ? '#include "/etc/apt/apt.conf";\n' : '') + template.replace('\n@SECURITY_ORIGINS@\n', `\n${line}\n`);
    assert.equal(text, expected, `${os} hostAptConf=${hostAptConf}`);
    assert.match(text, /Automatic-Reboot "false"/);
    assert.match(text, /#clear Unattended-Upgrade::Allowed-Origins;/);
    assert.match(text, /#clear Unattended-Upgrade::Origins-Pattern;/);
    assert.equal(fs.statSync(file).mode & 0o777, 0o644);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o755);
  }
});

test('ops-exec: a configuration error fails before apt runs; apt failures are recorded', () => {
  for (const [opts, reason] of [[{ template: false }, 'apt-config'], [{ os: 'fedora' }, 'apt-config']]) {
    const sys = opsSystem(opts);
    assert.notEqual(execOnly(sys, ID1, { verb: 'security-upgrade', arg: '' }).status, 0);
    assert.deepEqual([sys.json(ID1).state, sys.json(ID1).reason], ['failed', reason]);
    assert.deepEqual(calls(sys.log).filter((l) => /^(apt-get|unattended-upgrade)/.test(l)), [], 'apt never ran');
  }
  let sys = opsSystem();
  sys.flag('apt-get-fail');
  execOnly(sys, ID1, { verb: 'security-upgrade', arg: '' });
  assert.deepEqual([sys.json(ID1).state, sys.json(ID1).reason], ['failed', 'apt-update']);
  assert.deepEqual(sys.calls('unattended-upgrade'), []);
  sys = opsSystem();
  sys.flag('restart-fail');
  execOnly(sys, ID1, {});
  assert.deepEqual([sys.json(ID1).state, sys.json(ID1).reason], ['failed', 'restart-failed']);
});

test('ops-exec: SIGTERM is forwarded to the child, the child is awaited and the state is timeout', async () => {
  const sys = opsSystem();
  sys.flag('upgrade-sleep');
  fs.mkdirSync(sys.registry, { recursive: true });
  writeRecord(sys, ID1, { verb: 'security-upgrade', arg: '' });
  const child = spawn('/bin/sh', [sys.exec, ID1], { env: sys.env });
  const exited = new Promise((resolve) => child.on('close', (code) => resolve(code)));
  // Wait until unattended-upgrade (the child) is running.
  for (let i = 0; i < 200 && !sys.calls('unattended-upgrade').length; i++) await new Promise((r) => setTimeout(r, 25));
  await new Promise((r) => setTimeout(r, 200));
  child.kill('SIGTERM');
  const code = await exited;
  assert.notEqual(code, 0);
  assert.ok(fs.existsSync(path.join(sys.state, 'child-term')), 'the child received SIGTERM');
  assert.ok(fs.existsSync(path.join(sys.state, 'child-exit')), 'ops-exec waited for the child to exit');
  const rec = sys.json(ID1);
  assert.equal(rec.state, 'timeout');
  assert.equal(rec.reason, 'timeout');
  assert.ok(rec.finishedAt);
});

test('ops-exec: only acts on a running record of its own id', () => {
  const sys = opsSystem();
  writeFile(path.join(sys.registry, '.keep'), '');
  assert.equal(run(sys.exec, ['bad'], sys.env).status, 2);
  assert.equal(run(sys.exec, [ID1], sys.env).status, 1, 'no record');
  writeRecord(sys, ID1, { state: 'done', finishedAt: isoAgo(1) });
  const before = sys.record(ID1);
  assert.equal(run(sys.exec, [ID1], sys.env).status, 1);
  assert.equal(sys.record(ID1), before);
  assert.deepEqual(sys.calls('systemctl'), []);
});

test('ops-helper and ops-exec behave the same with mawk (the default awk on Debian/Ubuntu)', (t) => {
  const r = spawnSync('/bin/sh', ['-c', 'command -v mawk'], { encoding: 'utf8', env: { PATH: SYSTEM_PATH } });
  if (r.status !== 0) {
    console.warn('warning: mawk not found; skipping the mawk portability check');
    t.skip('mawk not installed');
    return;
  }
  const sys = opsSystem({ awk: 'mawk' });
  writeRecord(sys, ID3, { startedAt: isoAgo(120) });
  const p = sys.run(['security-upgrade', ID1, 'inst-1', '']);
  assert.equal(p.status, 0, p.stderr);
  const out = JSON.parse(p.stdout);
  assert.equal(out.state, 'done');
  assert.deepEqual(out.result, { updatedPackages: ['libssl3', 'openssl'], rebootRequired: false });
  assert.deepEqual([sys.json(ID3).state, sys.json(ID3).reason], ['failed', 'lost']);
  assert.match(fs.readFileSync(path.join(sys.root, 'run/cretli-agent/apt-ops-main.conf'), 'utf8'), /Origins-Pattern \{ "origin=Debian,codename=\$\{distro_codename\}-security,label=Debian-Security"; \};/);
  assert.equal(sys.run(['security-upgrade', ID1, 'inst-1', '']).stdout, p.stdout);
});
