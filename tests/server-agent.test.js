// Tests for scripts/server-agent: the cretli-agent forced-command wrapper, the
// root helper, the installer template and the uninstaller.
//
// Every script keeps its program and file locations in one `# BEGIN BIN` /
// `# END BIN` block. The tests copy a script into a temporary directory, swap
// only that block for fake binaries that record their argv, and run the copy
// with /bin/sh. Fixtures are read in place and never written.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validate } from './fixtures/server-agent/schema-validator.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scriptsDir = path.join(repoRoot, 'scripts/server-agent');
const fixturesDir = path.join(repoRoot, 'tests/fixtures/server-agent');
const SYSTEM_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const HELPER_PATH = '/usr/local/lib/cretli-agent/root-helper';

const tempDirs = [];
test.after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = 'cretli-agent-test-') {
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

/** Write an executable fake that appends "<name> [arg]... as=<user>" to $CALL_LOG. */
function fake(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, [
    '#!/bin/sh',
    `{ printf '%s' '${name}'; for a in "$@"; do printf ' [%s]' "$a"; done; printf ' as=%s\\n' "\${RUNUSER_AS:-root}"; } >> "$CALL_LOG"`,
    body,
    '',
  ].join('\n'), { mode: 0o755 });
  return file;
}

function passthrough(dir, name) {
  return fake(dir, name, `exec ${real(name)} "$@"`);
}

function readBlock(text) {
  const m = text.match(/# BEGIN BIN\n([\s\S]*?)# END BIN/);
  assert.ok(m, 'BIN block present');
  return m[1];
}

function blockAssignments(text) {
  const out = {};
  for (const line of readBlock(text).split('\n').filter(Boolean)) {
    const m = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
    assert.ok(m, `BIN block line is an assignment: ${line}`);
    out[m[1]] = m[2];
  }
  return out;
}

/** Copy a script with only its BIN block replaced. */
function patchedCopy(name, values, { dir = tempDir(), sourceText } = {}) {
  const text = sourceText ?? fs.readFileSync(path.join(scriptsDir, name), 'utf8');
  const original = blockAssignments(text);
  for (const key of Object.keys(values)) assert.ok(key in original, `${key} exists in the ${name} BIN block`);
  const lines = Object.keys(original).map((key) => `${key}=${key in values ? values[key] : original[key]}`);
  const patched = text.replace(/# BEGIN BIN\n[\s\S]*?# END BIN/, `# BEGIN BIN\n${lines.join('\n')}\n# END BIN`);
  const target = path.join(dir, name.replace(/\.tmpl$/, ''));
  fs.writeFileSync(target, patched, { mode: 0o755 });
  return target;
}

function run(script, args, env) {
  const started = Date.now();
  const p = spawnSync('/bin/sh', [script, ...args], { env, encoding: 'utf8', timeout: 60000 });
  return { status: p.status, stdout: p.stdout, stderr: p.stderr, ms: Date.now() - started };
}

function calls(log) {
  if (!fs.existsSync(log)) return [];
  return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
}

// ---------------------------------------------------------------------------
const snapshotSchema = JSON.parse(fs.readFileSync(path.join(scriptsDir, 'snapshot.schema.json'), 'utf8'));

// ---------------------------------------------------------------------------
// Static checks: fixed binaries, no bare programs, no environment reads.

const SHELL_BUILTINS = new Set([':', '[', 'printf', 'read', 'set', 'shift', 'exit', 'return', 'trap', 'umask', 'export', 'break', 'continue', 'true', 'false', 'kill', 'wait']);
const SHELL_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '!', '{', '}']);

/** Reduce a shell script to code tokens: quotes, comments and literal text removed. */
function sanitizeShell(src) {
  if (src.includes('`')) throw new Error('backticks are not allowed');
  const s = src.replace(/# BEGIN BIN\n[\s\S]*?# END BIN/, '').replace(/\\\n/g, ' ');
  let i = 0;
  const varRefs = (raw) => [...raw.matchAll(/\$\{?#?([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => `$${m[1]}`).join('%');
  function param() {
    const start = i;
    let depth = 0;
    for (; i < s.length; i++) {
      if (s[i] === '{') depth++;
      else if (s[i] === '}' && --depth === 0) { i++; break; }
    }
    const raw = s.slice(start, i);
    return `%${varRefs(raw)}%`;
  }
  // $(( ... )): bare names inside arithmetic are variable reads too.
  function arith() {
    const start = i;
    let depth = 0;
    for (i += 1; i < s.length; i++) {
      if (s[i] === '(') depth++;
      else if (s[i] === ')' && --depth === 0) { i++; break; }
    }
    const names = [...s.slice(start + 3, i - 2).matchAll(/\$?([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => `$${m[1]}`);
    return `%${names.join('%')}%`;
  }
  function dq() {
    let out = '';
    while (i < s.length) {
      const c = s[i];
      if (c === '"') { i++; return out || '%'; }
      if (c === '\\') { i += 2; out += '%'; continue; }
      if (c === "$" && s.startsWith("((", i + 1)) { out += arith(); continue; }
      if (c === "$" && s[i + 1] === "(") { i += 2; out += `\u0001 ${code(true)} \u0002`; continue; }
      if (c === '$' && s[i + 1] === '{') { out += param(); continue; }
      if (c === '$' && /[A-Za-z_]/.test(s[i + 1] ?? '')) {
        const m = s.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*/);
        out += m[0]; i += m[0].length; continue;
      }
      out += '%'; i++;
    }
    throw new Error('unterminated double quote');
  }
  function code(inSubst) {
    let out = '';
    let depth = 0;
    while (i < s.length) {
      const c = s[i];
      if (c === ')') {
        if (inSubst && depth === 0) { i++; return out; }
        depth--;
      }
      if (c === '(') depth++;
      if (c === "'") { const end = s.indexOf("'", i + 1); if (end < 0) throw new Error('unterminated single quote'); out += '%'; i = end + 1; continue; }
      if (c === '"') { i++; out += dq(); continue; }
      if (c === '\\') { out += '%'; i += 2; continue; }
      if (c === '#' && (i === 0 || /[\s;]/.test(s[i - 1]))) { while (i < s.length && s[i] !== '\n') i++; continue; }
      if (c === "$" && s.startsWith("((", i + 1)) { out += arith(); continue; }
      if (c === "$" && s[i + 1] === "(") { i += 2; out += `\u0001 ${code(true)} \u0002`; continue; }
      if (c === '$' && s[i + 1] === '{') { out += param(); continue; }
      out += c; i++;
    }
    return out;
  }
  return code(false);
}

/** Return every command word that is neither "$BIN_*", a builtin nor a script function. */
function findBareCommands(src) {
  const code = sanitizeShell(src);
  const functions = new Set([...code.matchAll(/(?:^|\n)\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*\)/g)].map((m) => m[1]));
  // eslint-disable-next-line no-control-regex -- \u0001/\u0002 are sanitizeShell sentinels
  const tokens = code.match(/;;|&&|\|\||\d*[<>]+&?\d*-?|[\u0001\u0002;|&(){}\n]|[^\s\u0001\u0002;|&(){}<>]+/g) ?? [];
  const violations = [];
  let cmdPos = true;
  let mode = 'code';
  const caseStack = [];
  let execNext = false;
  let skipRedirectTarget = false;
  for (const tok of tokens) {
    if (mode === 'for') { if (tok === 'do') { mode = 'code'; cmdPos = true; } continue; }
    if (mode === 'case-word') { if (tok === 'in') mode = 'pattern'; continue; }
    if (mode === 'pattern') {
      if (tok === 'esac') { caseStack.pop(); mode = 'code'; cmdPos = false; continue; }
      if (tok === ')') { mode = 'code'; cmdPos = true; }
      continue;
    }
    if (tok === ';;') { mode = 'pattern'; continue; }
    if (tok === '\u0001') { cmdPos = true; continue; }
    if (tok === '\u0002') { cmdPos = false; continue; }
    // A separator ends the current command, including a redirect-only `exec 9>f`.
    if (['\n', ';', '&&', '||', '|', '&', '(', ')', '{', '}'].includes(tok)) { cmdPos = true; execNext = false; continue; }
    if (skipRedirectTarget) { skipRedirectTarget = false; continue; }
    if (!cmdPos) continue;
    // Redirections may precede the command word (`<"$f" cmd`) or follow a keyword (`done 3< "$f"`).
    if (/^\d*[<>]/.test(tok)) { skipRedirectTarget = /^\d*[<>]+&?$/.test(tok); continue; }
    if (tok === 'done' || tok === 'fi') { cmdPos = false; continue; }
    if (tok === 'esac') { caseStack.pop(); cmdPos = false; continue; }
    if (tok === 'case') { caseStack.push(1); mode = 'case-word'; continue; }
    if (tok === 'for') { mode = 'for'; continue; }
    if (SHELL_KEYWORDS.has(tok)) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue;
    if (tok === 'exec') { execNext = true; continue; }
    if (/^\$\{?BIN_[A-Z0-9_]+\}?$/.test(tok) || (!execNext && (SHELL_BUILTINS.has(tok) || functions.has(tok)))) {
      execNext = false; cmdPos = false; continue;
    }
    violations.push(tok);
    execNext = false;
    cmdPos = false;
  }
  return violations;
}

/** Variables read by the script that it never assigns (i.e. environment reads). */
function environmentReads(src) {
  const code = sanitizeShell(src);
  const assigned = new Set(Object.keys(blockAssignments(src)));
  for (const m of code.matchAll(/(?:^|[\s;(])([A-Za-z_][A-Za-z0-9_]*)=/g)) assigned.add(m[1]);
  for (const m of code.matchAll(/\bfor\s+([A-Za-z_][A-Za-z0-9_]*)/g)) assigned.add(m[1]);
  for (const m of code.matchAll(/\bread\s+(?:-r\s+)?([A-Za-z_][A-Za-z0-9_ ]*)/g)) m[1].split(/\s+/).filter(Boolean).forEach((n) => assigned.add(n));
  const refs = new Set([...code.matchAll(/\$\{?#?([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]));
  return [...refs].filter((name) => !assigned.has(name)).sort();
}

const EXPECTED_BLOCKS = {
  'cretli-agent': {
    BIN_SUDO: '/usr/bin/sudo',
    HELPER: '/usr/local/lib/cretli-agent/root-helper',
    LOG_UNITS: '/etc/cretli-agent/log-units',
  },
  'root-helper': {
    BIN_APT_GET: '/usr/bin/apt-get', BIN_AWK: '/usr/bin/awk', BIN_DATE: '/usr/bin/date', BIN_DPKG_QUERY: '/usr/bin/dpkg-query',
    BIN_FAIL2BAN_CLIENT: '/usr/bin/fail2ban-client', BIN_GETENT: '/usr/bin/getent', BIN_HEAD: '/usr/bin/head',
    BIN_ID: '/usr/bin/id', BIN_JOURNALCTL: '/usr/bin/journalctl', BIN_LAST: '/usr/bin/last', BIN_MKTEMP: '/usr/bin/mktemp',
    BIN_NFT: '/usr/sbin/nft', BIN_RM: '/usr/bin/rm', BIN_RUNUSER: '/usr/sbin/runuser', BIN_SED: '/usr/bin/sed',
    BIN_SHA256SUM: '/usr/bin/sha256sum', BIN_SS: '/usr/bin/ss', BIN_SSHD: '/usr/sbin/sshd', BIN_SSH_KEYGEN: '/usr/bin/ssh-keygen',
    BIN_STAT: '/usr/bin/stat', BIN_TEST: '/usr/bin/test', BIN_TIMEOUT: '/usr/bin/timeout', BIN_SYSTEMCTL: '/usr/bin/systemctl', BIN_UFW: '/usr/sbin/ufw',
    BIN_UNAME: '/usr/bin/uname', BIN_WC: '/usr/bin/wc', SELF: HELPER_PATH, OPS_DIR: '/var/lib/cretli-agent/ops', RESTART_UNITS: '/etc/cretli-agent/restart-units', OPS_HELPER: '/usr/local/lib/cretli-agent/ops-helper', SYSROOT: '',
  },
  'cretli-ops': {
    BIN_SUDO: '/usr/bin/sudo',
    HELPER: '/usr/local/lib/cretli-agent/ops-helper',
    RESTART_UNITS: '/etc/cretli-agent/restart-units',
  },
  'ops-helper': {
    BIN_AWK: '/usr/bin/awk', BIN_CHMOD: '/usr/bin/chmod', BIN_DATE: '/usr/bin/date', BIN_FLOCK: '/usr/bin/flock',
    BIN_HEAD: '/usr/bin/head', BIN_ID: '/usr/bin/id', BIN_LOGGER: '/usr/bin/logger', BIN_MKDIR: '/usr/bin/mkdir',
    BIN_MKTEMP: '/usr/bin/mktemp', BIN_MV: '/usr/bin/mv', BIN_RM: '/usr/bin/rm', BIN_SLEEP: '/usr/bin/sleep',
    BIN_SYSTEMCTL: '/usr/bin/systemctl', BIN_SYSTEMD_RUN: '/usr/bin/systemd-run',
    EXEC_PATH: '/usr/local/lib/cretli-agent/ops-exec', OPS_DIR: '/var/lib/cretli-agent/ops',
    RESTART_UNITS: '/etc/cretli-agent/restart-units', APT_OPS_CONF: '/etc/cretli-agent/apt-ops.conf', SYSROOT: '',
  },
  'ops-exec': {
    BIN_APT_GET: '/usr/bin/apt-get', BIN_AWK: '/usr/bin/awk', BIN_CHMOD: '/usr/bin/chmod', BIN_DATE: '/usr/bin/date',
    BIN_FLOCK: '/usr/bin/flock', BIN_LOGGER: '/usr/bin/logger', BIN_MKDIR: '/usr/bin/mkdir', BIN_MKTEMP: '/usr/bin/mktemp',
    BIN_MV: '/usr/bin/mv', BIN_RM: '/usr/bin/rm', BIN_SYSTEMCTL: '/usr/bin/systemctl',
    BIN_UNATTENDED_UPGRADE: '/usr/bin/unattended-upgrade', OPS_DIR: '/var/lib/cretli-agent/ops',
    APT_OPS_CONF: '/etc/cretli-agent/apt-ops.conf', APT_MAIN_TEMPLATE: '/etc/cretli-agent/apt-ops-main.conf.in',
    APT_MAIN_DIR: '/run/cretli-agent', APT_MAIN: '/run/cretli-agent/apt-ops-main.conf', HOST_APT_CONF: '/etc/apt/apt.conf',
    OS_RELEASE: '/etc/os-release', UU_LOG: '/var/log/unattended-upgrades/unattended-upgrades.log',
    REBOOT_REQUIRED: '/run/reboot-required', SYSROOT: '',
  },
  'install.sh.tmpl': {
    BIN_AWK: '/usr/bin/awk', BIN_CHMOD: '/usr/bin/chmod', BIN_CHOWN: '/usr/bin/chown', BIN_CMP: '/usr/bin/cmp', BIN_CP: '/usr/bin/cp',
    BIN_GETENT: '/usr/bin/getent', BIN_ID: '/usr/bin/id', BIN_INSTALL: '/usr/bin/install', BIN_MKDIR: '/usr/bin/mkdir',
    BIN_MKTEMP: '/usr/bin/mktemp', BIN_MV: '/usr/bin/mv', BIN_PASSWD: '/usr/bin/passwd', BIN_RM: '/usr/bin/rm',
    BIN_SSHD: '/usr/sbin/sshd', BIN_STAT: '/usr/bin/stat', BIN_SYSTEMCTL: '/usr/bin/systemctl', BIN_USERADD: '/usr/sbin/useradd',
    BIN_VISUDO: '/usr/sbin/visudo', SYSROOT: '',
  },
  'uninstall.sh': {
    BIN_AWK: '/usr/bin/awk', BIN_CP: '/usr/bin/cp', BIN_GETENT: '/usr/bin/getent', BIN_ID: '/usr/bin/id', BIN_MKTEMP: '/usr/bin/mktemp',
    BIN_RM: '/usr/bin/rm', BIN_SSHD: '/usr/sbin/sshd', BIN_SYSTEMCTL: '/usr/bin/systemctl', BIN_USERDEL: '/usr/sbin/userdel', SYSROOT: '',
  },
};

test('static: each script has exactly one BIN block with the expected absolute paths', () => {
  for (const [name, expected] of Object.entries(EXPECTED_BLOCKS)) {
    const text = fs.readFileSync(path.join(scriptsDir, name), 'utf8');
    assert.equal((text.match(/# BEGIN BIN/g) || []).length, 1, name);
    assert.equal((text.match(/# END BIN/g) || []).length, 1, name);
    const block = blockAssignments(text);
    assert.deepEqual(block, expected, name);
    for (const [key, value] of Object.entries(block)) {
      if (key === 'SYSROOT') continue;
      assert.match(value, /^\/[A-Za-z0-9_./-]+$/, `${name} ${key} is an absolute path`);
    }
  }
});

test('static: no program is called outside the BIN block by a bare name', () => {
  for (const name of Object.keys(EXPECTED_BLOCKS)) {
    const text = fs.readFileSync(path.join(scriptsDir, name), 'utf8');
    assert.deepEqual(findBareCommands(text), [], name);
    assert.doesNotMatch(sanitizeShell(text), /(^|[\s;])(eval|source)\s/, `${name} uses no eval/source`);
  }
});

test('static: the checker itself flags bare programs and environment reads', () => {
  const sample = (body) => `#!/bin/sh\n# BEGIN BIN\nBIN_AWK=/usr/bin/awk\n# END BIN\n${body}\n`;
  assert.deepEqual(findBareCommands(sample('cat /etc/passwd')), ['cat']);
  assert.deepEqual(findBareCommands(sample('x=$(id -u)')), ['id']);
  assert.deepEqual(findBareCommands(sample('"$BIN_AWK" 1 f | sort')), ['sort']);
  assert.deepEqual(findBareCommands(sample('case "$1" in a|grep) ls;; esac')), ['ls']);
  assert.deepEqual(findBareCommands(sample('if [ -n "$x" ]; then "$BIN_AWK" 1; fi')), []);
  assert.deepEqual(findBareCommands(sample('while read -r l; do :; done < "$f"\nwc -l f')), ['wc']);
  assert.deepEqual(findBareCommands(sample('</dev/null sort f')), ['sort']);
  assert.deepEqual(findBareCommands(sample('f() { :; }\nexec 9>>/x || f\nexec 9>/x\nprintf x')), []);
  assert.deepEqual(findBareCommands(sample('exec printf x')), ['printf']);
  assert.deepEqual(environmentReads(sample('printf "%s" "$HOME"')), ['HOME']);
  assert.deepEqual(environmentReads(sample('y=1\nprintf "%s" "${y}"')), []);
  assert.throws(() => sanitizeShell('x=`id`'), /backticks/);
});

test('static: the wrapper reads only SSH_ORIGINAL_COMMAND and the helper and installers read no environment', () => {
  for (const name of Object.keys(EXPECTED_BLOCKS)) {
    const text = fs.readFileSync(path.join(scriptsDir, name), 'utf8');
    assert.deepEqual(environmentReads(text), ['cretli-agent', 'cretli-ops'].includes(name) ? ['SSH_ORIGINAL_COMMAND'] : [], name);
  }
});

test('static: the installer and the helper share the exact sshd drop-in text', () => {
  const extract = (name) => fs.readFileSync(path.join(scriptsDir, name), 'utf8').match(/AUDIT_JUMP_CONF='([^']*)'/)[1];
  assert.equal(extract('install.sh.tmpl'), extract('root-helper'));
  assert.equal(`${extract('root-helper')}\n`, fs.readFileSync(path.join(fixturesDir, 'debian12/root/etc/ssh/sshd_config.d/50-cretli-audit.conf'), 'utf8'));
});

test('shellcheck passes on every server-agent script', (t) => {
  const r = spawnSync('/bin/sh', ['-c', 'command -v shellcheck'], { encoding: 'utf8', env: { PATH: SYSTEM_PATH } });
  if (r.status !== 0) {
    console.warn('warning: shellcheck not found; skipping the shellcheck check for scripts/server-agent');
    t.skip('shellcheck not installed');
    return;
  }
  const files = Object.keys(EXPECTED_BLOCKS).map((name) => path.join(scriptsDir, name));
  const p = spawnSync(r.stdout.trim(), ['-s', 'sh', '-S', 'warning', ...files], { encoding: 'utf8' });
  assert.equal(p.status, 0, p.stdout + p.stderr);
});

// ---------------------------------------------------------------------------
// cretli-agent wrapper.

const MALICIOUS = ['x;id', 'x|id', 'x&id', '$(id)', '`id`', 'x>f', 'x<f', 'x*', '-flag', 'x\ny', 'a'.repeat(65),
  'x$y', "x'y", 'x"y', 'x\ty', 'a/b', 'x\\y', 'x(y)', 'x{a,b}', 'x#y', 'x?', 'x~'];

function wrapperEnv(command, extra = {}) {
  const dir = tempDir('cretli-wrapper-');
  const log = path.join(dir, 'calls');
  const units = path.join(dir, 'log-units');
  fs.writeFileSync(units, 'app@web-1.service\nFoo@Bar.service\n');
  const sudo = fake(dir, 'sudo', 'printf "%s\\n" "sudo-ok"');
  const script = patchedCopy('cretli-agent', { BIN_SUDO: sudo, LOG_UNITS: units }, { dir });
  const env = { PATH: path.join(dir, 'empty'), CALL_LOG: log, ...extra };
  if (command !== undefined) env.SSH_ORIGINAL_COMMAND = command;
  return { script, env, log };
}

test('wrapper: shell metacharacters, leading dash, newline and long words give exit 2 without running anything', () => {
  for (const bad of MALICIOUS) {
    for (const command of [bad, `logs ${bad} 1h 10`, `logs auth ${bad} 10`, `logs auth 1h ${bad}`, `snapshot ${bad}`, `version ${bad}`]) {
      const { script, env, log } = wrapperEnv(command);
      const p = run(script, [], env);
      assert.equal(p.status, 2, JSON.stringify(command));
      assert.equal(p.stdout, '{"error":"bad-request"}\n', JSON.stringify(command));
      assert.deepEqual(calls(log), [], `no program ran for ${JSON.stringify(command)}`);
    }
  }
});

test('wrapper: logs outside the source list, since > 7d and lines > 500 give exit 2', () => {
  const rejected = ['logs nosuch 1h 1', 'logs auth 8d 1', 'logs auth 169h 1', 'logs auth 0h 1', 'logs auth 01h 1',
    'logs auth 1h 501', 'logs auth 1h 0', 'logs auth 1h 0500', 'logs auth 1m 1', 'logs auth 1h', 'logs auth 1h 1 x',
    'logs unit:nginx.service 1h 10', 'logs unit: 1h 10', 'logs AUTH 1h 1', 'LOGS auth 1h 1', 'version 1', 'snapshot now',
    'status', '', '   '];
  for (const command of rejected) {
    const { script, env, log } = wrapperEnv(command);
    const p = run(script, [], env);
    assert.equal(p.status, 2, JSON.stringify(command));
    assert.deepEqual(calls(log), [], JSON.stringify(command));
  }
  const { script, env, log } = wrapperEnv(undefined);
  assert.equal(run(script, [], env).status, 2, 'missing SSH_ORIGINAL_COMMAND');
  assert.deepEqual(calls(log), []);
});

test('wrapper: valid requests dispatch only to the fixed helper path through sudo -n', () => {
  let w = wrapperEnv('version');
  let p = run(w.script, [], w.env);
  assert.equal(p.status, 0);
  assert.deepEqual(JSON.parse(p.stdout), { version: '1' });
  assert.deepEqual(calls(w.log), []);

  w = wrapperEnv('snapshot');
  p = run(w.script, [], w.env);
  assert.equal(p.status, 0);
  assert.deepEqual(calls(w.log), [`sudo [-n] [--] [${HELPER_PATH}] [snapshot] as=root`]);

  for (const [command, args] of [
    ['logs sshd 2h 10', 'sshd] [2h] [10'],
    ['  logs   auth 7d 500 ', 'auth] [7d] [500'],
    ['logs fail2ban 168h 1', 'fail2ban] [168h] [1'],
    ['logs unit:app@web-1.service 1d 5', 'unit:app@web-1.service] [1d] [5'],
    ['logs unit:Foo@Bar.service 1d 5', 'unit:Foo@Bar.service] [1d] [5'],
  ]) {
    w = wrapperEnv(command);
    p = run(w.script, [], w.env);
    assert.equal(p.status, 0, command);
    assert.deepEqual(calls(w.log), [`sudo [-n] [--] [${HELPER_PATH}] [journal] [${args}] as=root`], command);
  }
});

// ---------------------------------------------------------------------------
// Root helper harness.

function writeFile(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (mode !== undefined) fs.chmodSync(file, mode);
}

/**
 * Build fake binaries for the root helper. Command outputs come from
 * `<cmdDir>/<name>`; a missing output file maps the BIN entry to a path that
 * does not exist, so the helper reports the tool as absent.
 */
function helperSetup({ cmdDir, sysroot, headBody, getentFails = false, binOverrides = {} }) {
  const dir = tempDir('cretli-helper-');
  const log = path.join(dir, 'calls');
  const missing = path.join(dir, 'missing');
  const out = (name) => path.join(cmdDir, name);
  const has = (name) => fs.existsSync(out(name));
  const bins = {
    BIN_ID: fake(dir, 'id', 'printf "%s\\n" "${FAKE_UID:-0}"'),
    BIN_STAT: fake(dir, 'stat', [
      'target=; for a in "$@"; do target=$a; done',
      'if [ -n "$STAT_OVERRIDES" ] && [ -f "$STAT_OVERRIDES" ]; then',
      '  while IFS="|" read -r p v; do [ "$p" = "$target" ] && { printf "%s\\n" "$v"; exit 0; }; done < "$STAT_OVERRIDES"',
      'fi',
      'printf "%s\\n" "0:755:directory"',
    ].join('\n')),
    BIN_RUNUSER: fake(dir, 'runuser', [
      'user=',
      'while [ "$#" -gt 0 ]; do case "$1" in -u) user=$2; shift 2;; --) shift; break;; *) shift;; esac; done',
      'case "$1" in */head)',
      '  if [ -n "$DENY_FILE" ] && [ -f "$DENY_FILE" ]; then',
      '    for a in "$@"; do r=$(readlink -f -- "$a" 2>/dev/null) || continue',
      '      while read -r d; do [ "$r" = "$d" ] && { echo "Permission denied" >&2; exit 1; }; done < "$DENY_FILE"; done',
      '  fi;;',
      'esac',
      'RUNUSER_AS=$user; export RUNUSER_AS',
      'exec "$@"',
    ].join('\n')),
    BIN_HEAD: headBody ? fake(dir, 'head', headBody) : passthrough(dir, 'head'),
    BIN_TEST: passthrough(dir, 'test'),
    BIN_TIMEOUT: passthrough(dir, 'timeout'),
    BIN_SSH_KEYGEN: passthrough(dir, 'ssh-keygen'),
    BIN_AWK: passthrough(dir, 'awk'),
    BIN_SED: passthrough(dir, 'sed'),
    BIN_SHA256SUM: passthrough(dir, 'sha256sum'),
    BIN_WC: passthrough(dir, 'wc'),
    BIN_MKTEMP: passthrough(dir, 'mktemp'),
    BIN_RM: passthrough(dir, 'rm'),
    BIN_DATE: passthrough(dir, 'date'),
    // ActiveState of transient units comes from $UNIT_STATES ("<unit> <state>" lines).
    BIN_SYSTEMCTL: fake(dir, 'systemctl', [
      'u=; for a in "$@"; do u=$a; done',
      'if [ -n "$UNIT_STATES" ] && [ -f "$UNIT_STATES" ]; then',
      '  while read -r n v; do [ "$n" = "$u" ] && { printf "%s\\n" "$v"; exit 0; }; done < "$UNIT_STATES"',
      'fi',
      'printf "%s\\n" inactive',
    ].join('\n')),
    BIN_GETENT: fake(dir, 'getent', getentFails ? 'exit 2' : [
      `case "$1" in passwd) f='${out('getent-passwd')}';; group) f='${out('getent-group')}';; *) exit 2;; esac`,
      '[ -f "$f" ] || exit 2',
      'exec cat "$f"',
    ].join('\n')),
    BIN_SSHD: has('sshd-T') ? fake(dir, 'sshd', `exec cat '${out('sshd-T')}'`) : missing,
    BIN_SS: has('ss') ? fake(dir, 'ss', `exec cat '${out('ss')}'`) : missing,
    BIN_APT_GET: has('apt-get') ? fake(dir, 'apt-get', `exec cat '${out('apt-get')}'`) : missing,
    BIN_UNAME: has('uname') ? fake(dir, 'uname', `exec cat '${out('uname')}'`) : missing,
    BIN_LAST: has('last') ? fake(dir, 'last', `exec cat '${out('last')}'`) : missing,
    BIN_UFW: has('ufw') ? fake(dir, 'ufw', `exec cat '${out('ufw')}'`) : missing,
    BIN_NFT: has('nft') ? fake(dir, 'nft', `exec cat '${out('nft')}'`) : missing,
    BIN_DPKG_QUERY: has('dpkg') ? fake(dir, 'dpkg-query', [
      'pkg=; for a in "$@"; do pkg=$a; done',
      `exec awk -F'|' -v p="$pkg" '$1 == p { print $2 "|" $3; f = 1 } END { exit !f }' '${out('dpkg')}'`,
    ].join('\n')) : missing,
    BIN_JOURNALCTL: fake(dir, 'journalctl', [
      'for a in "$@"; do [ "$a" = cat ] && { [ -f "' + out('journal-failed') + '" ] && exec cat "' + out('journal-failed') + '"; exit 0; }; done',
      `[ -f '${out('journal-logs')}' ] && exec cat '${out('journal-logs')}'`,
      'exit 0',
    ].join('\n')),
    BIN_FAIL2BAN_CLIENT: has('fail2ban-status') ? fake(dir, 'fail2ban-client', [
      `[ "$#" -eq 1 ] && exec cat '${out('fail2ban-status')}'`,
      `[ -f '${cmdDir}/fail2ban-'"$2" ] && exec cat '${cmdDir}/fail2ban-'"$2"`,
      'exit 1',
    ].join('\n')) : missing,
    SYSROOT: sysroot,
    ...binOverrides,
  };
  const script = patchedCopy('root-helper', bins, { dir });
  const statOverrides = path.join(dir, 'stat-overrides');
  const denyFile = path.join(dir, 'deny');
  const unitStates = path.join(dir, 'unit-states');
  const env = { PATH: path.join(dir, 'empty'), CALL_LOG: log, STAT_OVERRIDES: statOverrides, DENY_FILE: denyFile, UNIT_STATES: unitStates };
  return { dir, script, env, log, statOverrides, denyFile, bins, unitStates };
}

function runHelper(setup, args, extraEnv = {}) {
  return run(setup.script, args, { ...setup.env, ...extraEnv });
}

function fixtureSetup(name, options = {}) {
  return helperSetup({ cmdDir: path.join(fixturesDir, name, 'cmd'), sysroot: path.join(fixturesDir, name, 'root'), ...options });
}

test('helper: called directly with malicious arguments it exits 2 before running any program', () => {
  const setup = fixtureSetup('debian12');
  const argSets = [[], ['snapshot', 'x', 'y', 'z', 'w'], ['nosuch'], ['SNAPSHOT'], ['snapshot', 'extra'],
    ['journal', 'auth', '8d', '1'], ['journal', 'auth', '169h', '1'], ['journal', 'auth', '1h', '501'],
    ['journal', 'auth', '1h', '0'], ['journal', 'auth', '1h'], ['journal', 'nosuch', '1h', '1'], ['journal', 'unit:', '1h', '1']];
  for (const bad of MALICIOUS) {
    argSets.push([bad], ['snapshot', bad], ['journal', bad, '1h', '1'], ['journal', 'auth', bad, '1'], ['journal', 'auth', '1h', bad],
      ['journal', `unit:${bad}`, '1h', '1'], ['authorized-keys', bad]);
  }
  for (const args of argSets) {
    fs.rmSync(setup.log, { force: true });
    const p = runHelper(setup, args);
    assert.equal(p.status, 2, JSON.stringify(args));
    assert.equal(p.stdout, '{"error":"bad-request"}\n', JSON.stringify(args));
    assert.deepEqual(calls(setup.log), [], `no program ran for ${JSON.stringify(args)}`);
  }
});

test('helper: refuses to run when not root or when its path is unsafe', () => {
  const setup = fixtureSetup('debian12');
  let p = runHelper(setup, ['ports'], { FAKE_UID: '1000' });
  assert.equal(p.status, 1);
  assert.deepEqual(JSON.parse(p.stdout), { error: 'denied' });

  const unsafe = [
    ['/usr/local/lib/cretli-agent', '0:775:directory'],
    ['/usr/local/lib', '0:757:directory'],
    ['/usr', '0:1777:directory'],
    ['/usr/local/lib/cretli-agent', '1000:755:directory'],
    [HELPER_PATH, '0:755:symbolic link'],
    [HELPER_PATH, '0:4775:regular file'],
  ];
  for (const [p0, value] of unsafe) {
    fs.writeFileSync(setup.statOverrides, `${p0}|${value}\n`);
    fs.rmSync(setup.log, { force: true });
    p = runHelper(setup, ['ports']);
    assert.equal(p.status, 1, `${p0} ${value}`);
    assert.deepEqual(JSON.parse(p.stdout), { error: 'unsafe-path' }, `${p0} ${value}`);
    assert.ok(calls(setup.log).every((line) => /^(id|stat) /.test(line)), 'only id/stat ran');
  }
  fs.writeFileSync(setup.statOverrides, `${HELPER_PATH}|0:755:regular file\n/usr/local/lib/cretli-agent|0:755:directory\n`);
  p = runHelper(setup, ['ports']);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.equal(JSON.parse(p.stdout).status, 'ok');
});

test('helper journal: fixed journalctl arguments, unit allowlist and Invalid user masking', () => {
  const setup = fixtureSetup('debian12');
  let p = runHelper(setup, ['journal', 'sshd', '2h', '10']);
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, /Invalid user <invalid-user> from 198\.51\.100\.23/);
  assert.match(p.stdout, /Failed password for invalid user <invalid-user> from/);
  assert.doesNotMatch(p.stdout, /admin123|Hunter2Secret/);
  assert.match(p.stdout, /Accepted publickey for alice/);
  const journal = calls(setup.log).filter((line) => line.startsWith('journalctl '));
  assert.deepEqual(journal, ['journalctl [--no-pager] [-o] [short-iso] [-q] [--since=-2h] [-n] [10] [-u] [ssh.service] [-t] [sshd] as=root']);

  fs.rmSync(setup.log);
  p = runHelper(setup, ['journal', 'auth', '7d', '500']);
  assert.equal(p.status, 0);
  assert.ok(calls(setup.log).includes('journalctl [--no-pager] [-o] [short-iso] [-q] [--since=-7d] [-n] [500] [SYSLOG_FACILITY=4] [SYSLOG_FACILITY=10] as=root'));

  fs.rmSync(setup.log);
  p = runHelper(setup, ['journal', 'unit:nginx.service', '1h', '5']);
  assert.equal(p.status, 2, 'debian12 log-units is empty');
  assert.ok(!calls(setup.log).some((line) => line.startsWith('journalctl')));

  const ubuntu = fixtureSetup('ubuntu2404');
  p = runHelper(ubuntu, ['journal', 'unit:nginx.service', '1h', '5']);
  assert.equal(p.status, 0, p.stdout);
  assert.ok(calls(ubuntu.log).some((line) => line.includes('[-u] [nginx.service]')));
  assert.match(p.stdout, /closed by invalid user <invalid-user> 10\.20\.30\.40/);
  assert.doesNotMatch(p.stdout, /p@ssw0rd/);

  fs.writeFileSync(ubuntu.statOverrides, `${path.join(fixturesDir, 'ubuntu2404/root/etc/cretli-agent/log-units')}|0:664:regular file\n`);
  fs.rmSync(ubuntu.log);
  p = runHelper(ubuntu, ['journal', 'unit:nginx.service', '1h', '5']);
  assert.equal(p.status, 2, 'group-writable log-units is ignored');
  assert.ok(!calls(ubuntu.log).some((line) => line.startsWith('journalctl')));
});

// --- authorized-keys on a generated system root. ---

const KEY_A = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPvGiiBvM7KUkuPpl2KQzGdfruRtWsRlTZk2tfI6zJtz';
const KEY_B = 'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBGdvTZv/F9tb5Dq1TuK9dSIVVgCTT2dZZGYITBgwLbECeXqv+Cwd31ZyGI9Zhf+c84nigY87qD6dF8YK/uOiMus=';
const KEY_C = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIN911BfbN7Nb/xmfx9LqCeUGEi/V3jlw7d0dbQdwkGDt';

function fingerprint(key) {
  const dir = tempDir('cretli-fp-');
  fs.writeFileSync(path.join(dir, 'k.pub'), `${key} c\n`);
  const p = spawnSync(real('ssh-keygen'), ['-l', '-E', 'sha256', '-f', path.join(dir, 'k.pub')], { encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr);
  return p.stdout.split(' ')[1];
}

const SSHD_T_BASE = 'port 22\npasswordauthentication no\npermitrootlogin prohibit-password\npubkeyauthentication yes\nkbdinteractiveauthentication no\n';

function keysSystem({ akf = '.ssh/authorized_keys .ssh/authorized_keys2', sshdExtra = 'authorizedkeyscommand none\n', withPasswdFile = false } = {}) {
  const base = tempDir('cretli-ak-');
  const sysroot = path.join(base, 'root');
  const cmd = path.join(base, 'cmd');
  fs.mkdirSync(cmd, { recursive: true });
  writeFile(path.join(cmd, 'sshd-T'), `${SSHD_T_BASE}authorizedkeysfile ${akf}\n${sshdExtra}`);
  const passwd = [
    'root:x:0:0:root:/root:/bin/bash',
    'alice:x:1000:1000::/home/alice:/bin/bash',
    'svc:x:998:998::/home/svc:/usr/sbin/nologin',
    'bob:x:1001:1001::/home/bob:/bin/bash',
    'carol:x:1002:1002::/home/carol:/bin/bash',
    'dave:x:1003:1003::/home/dave:/bin/bash',
    'erin:x:1004:1004::/home/erin:/usr/bin/false',
    'x;rm:x:1005:1005::/home/x:/bin/sh',
    '',
  ].join('\n');
  writeFile(path.join(cmd, 'getent-passwd'), passwd);
  if (withPasswdFile) writeFile(path.join(sysroot, 'etc/passwd'), passwd);
  writeFile(path.join(sysroot, 'etc/ssh/sshd_config'), 'Include /etc/ssh/sshd_config.d/*.conf\nPasswordAuthentication no\n');
  fs.mkdirSync(path.join(sysroot, 'etc/ssh/sshd_config.d'), { recursive: true });
  const ak = (user) => path.join(sysroot, user === 'root' ? 'root' : `home/${user}`, '.ssh/authorized_keys');
  writeFile(ak('root'), `${KEY_C} root@admin\n`);
  writeFile(ak('alice'), [
    '# comment lines are ignored',
    `${KEY_A} alice@laptop`,
    `restrict,from="203.0.113.0/24",command="/usr/bin/rsync --server",no-pty,permitopen="db:5432" ${KEY_B} ${'c'.repeat(80)}`,
    'garbage line with SECRET-NOT-A-KEY',
    'ssh-ed25519 not-base64!',
    '',
  ].join('\n'));
  writeFile(ak('svc'), `${KEY_B} svc-deploy\n`);
  writeFile(path.join(sysroot, 'secret/shadow'), 'root:SECRET-SHADOW-CONTENT:1:::::\n');
  fs.mkdirSync(path.dirname(ak('bob')), { recursive: true });
  fs.symlinkSync(path.join(sysroot, 'secret/shadow'), ak('bob'));
  fs.mkdirSync(path.dirname(ak('carol')), { recursive: true });
  const fifo = spawnSync(real('mkfifo'), [ak('carol')]);
  assert.equal(fifo.status, 0);
  writeFile(ak('dave'), `${KEY_A} big\n${'#'.repeat(300 * 1024)}\n`);
  writeFile(path.join(sysroot, 'home/alice/.ssh/keys2'), `${KEY_C} keys2\n`);
  writeFile(path.join(sysroot, 'home/alice/alice'), `${KEY_B} by-user-token\n`);
  return { base, sysroot, cmd, ak };
}

function accountsByUser(json) {
  return Object.fromEntries(json.accounts.map((a) => [a.user, a]));
}

test('helper authorized-keys: every account, reads as the owner via runuser, fingerprints only', () => {
  const sys = keysSystem();
  const setup = helperSetup({ cmdDir: sys.cmd, sysroot: sys.sysroot });
  fs.writeFileSync(setup.denyFile, `${fs.realpathSync(path.join(sys.sysroot, 'secret/shadow'))}\n`);
  const p = runHelper(setup, ['authorized-keys']);
  assert.equal(p.status, 0, p.stderr);
  const out = JSON.parse(p.stdout);
  assert.deepEqual(validate({ $ref: '#/$defs/authorizedKeys' }, out, snapshotSchema), []);
  const acc = accountsByUser(out);
  assert.deepEqual(Object.keys(acc).sort(), ['alice', 'bob', 'carol', 'dave', 'erin', 'root', 'svc'], 'all valid accounts incl. nologin/false; invalid names skipped');
  assert.equal(out.accountsSource, 'nss');
  assert.deepEqual(out.altAuthSources, []);
  assert.equal(out.matchBlocks, false);
  assert.equal(out.auditJumpConfig, 'absent');

  const file = (user, i = 0) => acc[user].files[i];
  assert.equal(file('alice').path, '/home/alice/.ssh/authorized_keys');
  assert.equal(file('alice', 1).path, '/home/alice/.ssh/authorized_keys2');
  assert.equal(file('alice', 1).status, 'absent');
  assert.equal(file('alice').status, 'ok');
  assert.equal(file('alice').invalidLines, 2, 'non-key lines are only counted');
  const [k1, k2] = file('alice').keys;
  assert.deepEqual(k1, { fingerprint: fingerprint(KEY_A), type: 'ssh-ed25519', comment: 'alice@laptop', options: { other: [] } });
  assert.equal(k2.fingerprint, fingerprint(KEY_B));
  assert.equal(k2.comment, 'c'.repeat(64), 'comment truncated to 64 characters');
  assert.deepEqual(k2.options, { command: '/usr/bin/rsync --server', from: '203.0.113.0/24', restrict: true, other: ['no-pty', 'permitopen'] });
  assert.equal(file('svc').status, 'ok', 'nologin account is covered');
  assert.equal(file('svc').keys[0].fingerprint, fingerprint(KEY_B));
  assert.equal(file('root').keys[0].fingerprint, fingerprint(KEY_C));
  assert.equal(file('bob').status, 'unreadable', 'symlink to a file the user cannot read gives no content');
  assert.equal(file('carol').status, 'not-regular', 'FIFO is rejected by test -f');
  assert.equal(file('dave').status, 'too-large');
  assert.equal(file('dave').keys, undefined);
  assert.equal(file('erin').status, 'absent');

  for (const secret of ['SECRET-NOT-A-KEY', 'SECRET-SHADOW-CONTENT', 'not-base64', KEY_A.split(' ')[1], KEY_B.split(' ')[1], KEY_C.split(' ')[1]]) {
    assert.ok(!p.stdout.includes(secret), `output does not contain ${secret}`);
  }

  const log = calls(setup.log);
  const homeOf = (line) => (line.match(/\/home\/([a-z]+)\//) || [])[1];
  const reads = log.filter((line) => /^(head|test) /.test(line));
  assert.ok(reads.length > 0);
  for (const line of reads) {
    const owner = homeOf(line);
    if (owner) assert.ok(line.endsWith(` as=${owner}`), `non-root file is read as its owner: ${line}`);
    else assert.ok(line.includes('/root/.ssh/') && line.endsWith(' as=root'), `only root files are read as root: ${line}`);
  }
  assert.ok(log.some((line) => line.startsWith('runuser [-u] [alice] [--] [') && line.includes('[-f] [') && line.includes('/home/alice/.ssh/authorized_keys]')));
  assert.ok(log.some((line) => line.startsWith('runuser [-u] [svc] [--] [') && line.includes('[-c] [262145] [--] [')));
  assert.ok(!log.some((line) => line.startsWith('runuser [-u] [root]')), 'root is never reached through runuser');
  assert.ok(!log.some((line) => line.startsWith('head ') && line.includes('/home/carol/')), 'the FIFO is never opened');
  assert.ok(log.some((line) => line.startsWith('timeout [-k] [1] [5] [') && line.includes('runuser')), 'user reads are bounded by timeout');
});

test('helper authorized-keys: AuthorizedKeysFile tokens, alternative sources, Match/Include and hashes', () => {
  let sys = keysSystem({ akf: '%h/.ssh/keys2 %u /etc/ssh/keys/%u/%%x %r/keys', sshdExtra: 'authorizedkeyscommand /usr/bin/fetch %u\nauthorizedprincipalsfile none\ntrustedusercakeys /etc/ssh/ca.pub\n' });
  let setup = helperSetup({ cmdDir: sys.cmd, sysroot: sys.sysroot });
  let p = runHelper(setup, ['authorized-keys']);
  assert.equal(p.status, 0, p.stderr);
  let out = JSON.parse(p.stdout);
  const alice = accountsByUser(out).alice;
  assert.deepEqual(alice.files.map((f) => f.path ?? f.status), ['/home/alice/.ssh/keys2', '/home/alice/alice', '/etc/ssh/keys/alice/%x', 'unsupported-token']);
  assert.equal(alice.files[0].keys[0].fingerprint, fingerprint(KEY_C));
  assert.equal(alice.files[1].keys[0].fingerprint, fingerprint(KEY_B));
  assert.deepEqual(out.altAuthSources, [
    { name: 'authorizedkeyscommand', value: '/usr/bin/fetch %u' },
    { name: 'trustedusercakeys', value: '/etc/ssh/ca.pub' },
  ]);
  const hashBefore = out.sshdConfigFilesHash;
  assert.match(hashBefore, /^[0-9a-f]{64}$/);

  writeFile(path.join(sys.sysroot, 'etc/ssh/sshd_config.d/20-match.conf'), 'Match User alice\n    AuthorizedKeysFile /srv/keys/%u\n');
  p = runHelper(setup, ['authorized-keys']);
  out = JSON.parse(p.stdout);
  assert.equal(out.matchBlocks, true);
  const hashMatch = out.sshdConfigFilesHash;
  assert.notEqual(hashMatch, hashBefore);
  writeFile(path.join(sys.sysroot, 'etc/ssh/sshd_config.d/20-match.conf'), 'Match User alice\n    AuthorizedKeysFile /other/%u\n');
  assert.notEqual(JSON.parse(runHelper(setup, ['authorized-keys']).stdout).sshdConfigFilesHash, hashMatch, 'edits inside Match change the hash');

  // Nested Include with a relative glob, and an Include that cannot be expanded.
  sys = keysSystem();
  setup = helperSetup({ cmdDir: sys.cmd, sysroot: sys.sysroot });
  writeFile(path.join(sys.sysroot, 'etc/ssh/sshd_config.d/10-a.conf'), 'Include extra/*.conf\n');
  writeFile(path.join(sys.sysroot, 'etc/ssh/extra/x.conf'), 'match group admins\n  PasswordAuthentication yes\n');
  assert.equal(JSON.parse(runHelper(setup, ['authorized-keys']).stdout).matchBlocks, true, 'Match inside a nested relative Include');
  writeFile(path.join(sys.sysroot, 'etc/ssh/extra/x.conf'), 'Include /etc/ssh/$(weird)\n');
  assert.equal(JSON.parse(runHelper(setup, ['authorized-keys']).stdout).matchBlocks, 'unknown');

  // The Cretli bastion drop-in is skipped only while byte-identical.
  sys = keysSystem();
  setup = helperSetup({ cmdDir: sys.cmd, sysroot: sys.sysroot });
  const dropin = path.join(sys.sysroot, 'etc/ssh/sshd_config.d/50-cretli-audit.conf');
  const plain = JSON.parse(runHelper(setup, ['authorized-keys']).stdout);
  fs.copyFileSync(path.join(fixturesDir, 'debian12/root/etc/ssh/sshd_config.d/50-cretli-audit.conf'), dropin);
  out = JSON.parse(runHelper(setup, ['authorized-keys']).stdout);
  assert.equal(out.matchBlocks, false);
  assert.equal(out.auditJumpConfig, 'present');
  assert.equal(out.sshdConfigFilesHash, plain.sshdConfigFilesHash);
  fs.appendFileSync(dropin, '    PermitOpen any\n');
  out = JSON.parse(runHelper(setup, ['authorized-keys']).stdout);
  assert.equal(out.auditJumpConfig, 'modified');
  assert.equal(out.matchBlocks, true);
});

test('helper authorized-keys: falls back to /etc/passwd when getent fails', () => {
  const sys = keysSystem({ withPasswdFile: true });
  const setup = helperSetup({ cmdDir: sys.cmd, sysroot: sys.sysroot, getentFails: true });
  const out = JSON.parse(runHelper(setup, ['authorized-keys']).stdout);
  assert.equal(out.accountsSource, 'passwd-only');
  assert.ok(accountsByUser(out).svc);
});

test('helper authorized-keys: a hanging read ends within 6 s with status timeout', () => {
  const sys = keysSystem();
  // Keep a single account so only one read hangs.
  writeFile(path.join(sys.cmd, 'getent-passwd'), 'alice:x:1000:1000::/home/alice:/bin/bash\n');
  const setup = helperSetup({ cmdDir: sys.cmd, sysroot: sys.sysroot, headBody: 'exec sleep 30' });
  const p = runHelper(setup, ['authorized-keys']);
  assert.equal(p.status, 0, p.stderr);
  const alice = accountsByUser(JSON.parse(p.stdout)).alice;
  assert.equal(alice.files[0].status, 'timeout');
  assert.ok(p.ms <= 6500, `finished in ${p.ms} ms`);
});

// --- snapshot on fixtures. ---

function snapshotOf(name) {
  const before = listFiles(path.join(fixturesDir, name));
  const setup = fixtureSetup(name);
  const p = runHelper(setup, ['snapshot']);
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(listFiles(path.join(fixturesDir, name)), before, 'fixtures are not modified');
  const json = JSON.parse(p.stdout);
  assert.deepEqual(validate(snapshotSchema, json), [], `${name} snapshot matches the schema`);
  return { json, raw: p.stdout, setup };
}

function listFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(`${path.relative(dir, full)}:${fs.statSync(full).size}`);
    }
  };
  walk(dir);
  return out.sort();
}

test('snapshot: Debian 12 fixture matches the schema and keeps private data out', () => {
  const { json, raw } = snapshotOf('debian12');
  assert.equal(json.status, 'ok');
  assert.deepEqual(json.os, { id: 'debian', versionId: '12', prettyName: 'Debian GNU/Linux 12 (bookworm)', codename: 'bookworm' });
  assert.equal(json.kernel, '6.1.0-27-amd64');
  assert.equal(json.uptimeSeconds, 864123);
  assert.equal(json.rebootRequired, false);
  assert.deepEqual([json.updates.all, json.updates.security], [3, 2]);
  assert.deepEqual(json.updates.packages.map((p) => `${p.name}:${p.security}`), ['libssl3:true', 'openssl:true', 'tzdata:false']);
  assert.deepEqual(json.unattendedUpgrades, { status: 'present', enabled: true });
  assert.equal(json.opensshServerVersion, '1:9.2p1-2+deb12u3');
  const users = Object.fromEntries(json.users.map((u) => [u.name, u]));
  assert.deepEqual(users.alice.privilegedGroups, ['sudo', 'adm']);
  assert.equal(users.alice.passwordState, 'set');
  assert.equal(users.svc.passwordState, 'locked');
  assert.equal(users.svc.interactiveShell, false);
  assert.equal(users.root.uid0, true);
  assert.equal(json.sshd.status, 'ok');
  assert.equal(json.sshd.fields.passwordauthentication, 'no');
  assert.deepEqual(json.sshd.fields.port, ['22']);
  assert.equal(json.sshd.matchBlocks, false, 'the Cretli drop-in is not reported as a Match block');
  assert.equal(json.sshd.auditJumpConfig, 'present');
  assert.equal(json.authorizedKeys.matchBlocks, false);
  const alice = json.authorizedKeys.accounts.find((a) => a.user === 'alice');
  assert.equal(alice.files[0].keys.length, 2);
  assert.equal(alice.files[0].invalidLines, 1);
  assert.deepEqual(json.ports.listening.map((l) => `${l.proto}/${l.address}:${l.port}/${l.process}`),
    ['tcp/0.0.0.0:22/sshd', 'tcp/:::22/sshd', 'tcp/127.0.0.1:5432/postgres', 'udp/0.0.0.0:68/dhclient']);
  assert.deepEqual(json.firewall, { ufw: { status: 'absent' }, nftables: { status: 'present', active: true, rules: 3 } });
  assert.deepEqual(json.fail2ban, { status: 'present', active: true, jails: [{ name: 'sshd', currentlyBanned: 1, totalBanned: 5, currentlyFailed: 2 }] });
  assert.deepEqual(json.logins.successful.entries.map((e) => `${e.user}@${e.network}`), ['alice@203.0.113.0/24', 'alice@2001:db8:abcd::/48']);
  assert.deepEqual(json.logins.failed24h.networks, [
    { network: '198.51.100.0/24', failed: 2, invalidUser: 1, users: [] },
    { network: '192.0.2.0/24', failed: 1, invalidUser: 0, users: ['alice'] },
    { network: '2001:db8:1::/48', failed: 1, invalidUser: 0, users: ['root'] },
  ]);
  for (const secret of ['admin123', 'Hunter2Secret', '198.51.100.23', '198.51.100.99', '192.0.2.77', '2001:db8:1:2:3:4:5:6',
    '203.0.113.45', 'fixturehashnotreal', 'SECRET-NOT-A-KEY', 'AAAAC3NzaC1lZDI1NTE5AAAAIPvGiiBvM7KUkuPpl2KQzGdfruRtWsRlTZk2tfI6zJtz']) {
    assert.ok(!raw.includes(secret), `snapshot does not contain ${secret}`);
  }
});

test('snapshot: Ubuntu 24.04 fixture matches the schema', () => {
  const { json, raw } = snapshotOf('ubuntu2404');
  assert.equal(json.os.id, 'ubuntu');
  assert.equal(json.os.versionId, '24.04');
  assert.equal(json.rebootRequired, true);
  assert.deepEqual([json.updates.all, json.updates.security], [2, 1]);
  assert.deepEqual(json.unattendedUpgrades, { status: 'absent', enabled: false });
  assert.equal(json.sshd.matchBlocks, true, 'Match in a nested Include is detected');
  assert.deepEqual(json.sshd.fields.port, ['22', '2222']);
  assert.deepEqual(json.sshd.fields.allowusers, ['ubuntu', 'alice']);
  assert.deepEqual(json.sshd.altAuthSources, [{ name: 'authorizedkeyscommand', value: '/usr/local/bin/fetch-keys %u' }]);
  assert.equal(json.sshd.auditJumpConfig, 'absent');
  const users = Object.fromEntries(json.users.map((u) => [u.name, u]));
  assert.equal(users.alice.passwordState, 'empty');
  assert.deepEqual(users.ubuntu.privilegedGroups, ['sudo', 'adm']);
  const ubuntuKeys = json.authorizedKeys.accounts.find((a) => a.user === 'ubuntu').files[0];
  assert.equal(ubuntuKeys.keys[0].fingerprint, fingerprint(KEY_C));
  assert.deepEqual(json.ports.listening.map((l) => `${l.address}:${l.port}/${l.process}`), ['127.0.0.53:53/systemd-resolve', '*:22/sshd', '0.0.0.0:80/nginx']);
  assert.deepEqual(json.firewall, { ufw: { status: 'present', active: true, rules: 3 }, nftables: { status: 'absent' } });
  assert.deepEqual(json.fail2ban, { status: 'absent' });
  assert.deepEqual(json.logins.successful.entries, [{ user: 'ubuntu', time: '2026-11-28T07:00:00+00:00', network: '2001:db8:0::/48' }],
    'unknown account names from wtmp are dropped');
  assert.deepEqual(json.logins.failed24h.networks, [
    { network: '10.20.30.0/24', failed: 1, invalidUser: 1, users: [] },
    { network: '172.16.5.0/24', failed: 1, invalidUser: 0, users: ['ubuntu'] },
  ]);
  for (const secret of ['oracle', 'ghost', '10.20.30.40', '172.16.5.9', '2001:db8::1']) assert.ok(!raw.includes(secret), secret);
});

test('snapshot: an unsupported system reports unsupported and collects nothing', () => {
  const base = tempDir('cretli-unsupported-');
  writeFile(path.join(base, 'root/etc/os-release'), 'ID=fedora\nVERSION_ID=40\nPRETTY_NAME="Fedora Linux 40"\n');
  const setup = helperSetup({ cmdDir: path.join(fixturesDir, 'debian12/cmd'), sysroot: path.join(base, 'root') });
  const p = runHelper(setup, ['snapshot']);
  assert.equal(p.status, 0);
  const json = JSON.parse(p.stdout);
  assert.deepEqual(validate(snapshotSchema, json), []);
  assert.equal(json.status, 'unsupported');
  assert.equal(json.os.id, 'fedora');
  assert.ok(!calls(setup.log).some((line) => /^(sshd|runuser|getent|apt-get) /.test(line)));
});

test('helper output is identical with mawk (the default awk on Debian/Ubuntu)', (t) => {
  const r = spawnSync('/bin/sh', ['-c', 'command -v mawk'], { encoding: 'utf8', env: { PATH: SYSTEM_PATH } });
  if (r.status !== 0) {
    console.warn('warning: mawk not found; skipping the mawk portability check');
    t.skip('mawk not installed');
    return;
  }
  const mawk = r.stdout.trim();
  for (const name of ['debian12', 'ubuntu2404']) {
    const reference = runHelper(fixtureSetup(name), ['snapshot']);
    const withMawk = runHelper(fixtureSetup(name, { binOverrides: { BIN_AWK: mawk } }), ['snapshot']);
    assert.equal(withMawk.status, 0, withMawk.stderr);
    assert.deepEqual(JSON.parse(withMawk.stdout), JSON.parse(reference.stdout), name);
  }
  const opsRef = runHelper(helperSetup({ cmdDir: path.join(fixturesDir, 'debian12/cmd'), sysroot: path.join(fixturesDir, 'ops/root') }), ['ops-history', '0']);
  const opsMawk = runHelper(helperSetup({ cmdDir: path.join(fixturesDir, 'debian12/cmd'), sysroot: path.join(fixturesDir, 'ops/root'), binOverrides: { BIN_AWK: mawk } }), ['ops-history', '0']);
  assert.equal(opsMawk.status, 0, opsMawk.stderr);
  assert.equal(JSON.parse(opsMawk.stdout).length, 5);
  assert.deepEqual(JSON.parse(opsMawk.stdout), JSON.parse(opsRef.stdout), 'ops-history');
  const sys = keysSystem({ akf: '%h/.ssh/keys2 %u .ssh/authorized_keys' });
  const reference = runHelper(helperSetup({ cmdDir: sys.cmd, sysroot: sys.sysroot }), ['authorized-keys']);
  const withMawk = runHelper(helperSetup({ cmdDir: sys.cmd, sysroot: sys.sysroot, binOverrides: { BIN_AWK: mawk } }), ['authorized-keys']);
  assert.deepEqual(JSON.parse(withMawk.stdout), JSON.parse(reference.stdout));
});

test('helper verbs sshd-config, ports and fail2ban return structured JSON', () => {
  const setup = fixtureSetup('debian12');
  const sshd = JSON.parse(runHelper(setup, ['sshd-config']).stdout);
  assert.deepEqual(validate(snapshotSchema.properties.sshd, sshd, snapshotSchema), []);
  assert.equal(sshd.fields.permitrootlogin, 'without-password');
  assert.equal(sshd.fields.authorizedkeysfile, '.ssh/authorized_keys .ssh/authorized_keys2');
  const sha = spawnSync(real('sha256sum'), [path.join(fixturesDir, 'debian12/cmd/sshd-T')], { encoding: 'utf8' }).stdout.split(' ')[0];
  assert.equal(sshd.sshdConfigHash, sha, 'SHA-256 of the complete sshd -T output');
  assert.deepEqual(validate(snapshotSchema.properties.ports, JSON.parse(runHelper(setup, ['ports']).stdout), snapshotSchema), []);
  assert.deepEqual(validate(snapshotSchema.properties.fail2ban, JSON.parse(runHelper(setup, ['fail2ban']).stdout), snapshotSchema), []);
  assert.ok(calls(setup.log).some((line) => line === 'ss [-tlnupH] as=root'));
});

// ---------------------------------------------------------------------------
// Installer.

const INSTALL_KEY = KEY_A;

function installerSystem({ include = true, sshdT = '', sshdC, sshdTestRc = 0, visudoRc = 0, existingAccount = false, uid = '0' } = {}) {
  const base = tempDir('cretli-install-');
  const sysroot = path.join(base, 'root');
  const state = path.join(base, 'state');
  const bin = path.join(base, 'bin');
  const work = path.join(base, 'pkg');
  for (const d of [state, bin, work, path.join(sysroot, 'etc/ssh/sshd_config.d'), path.join(sysroot, 'var/lib')]) fs.mkdirSync(d, { recursive: true });
  writeFile(path.join(sysroot, 'etc/ssh/sshd_config'), `${include ? 'Include /etc/ssh/sshd_config.d/*.conf\n' : ''}PasswordAuthentication no\n`);
  writeFile(path.join(state, 'passwd'), existingAccount ? 'cretli-audit:x:997:997::/var/lib/cretli-audit:/bin/sh\n' : '');
  if (existingAccount) fs.mkdirSync(path.join(sysroot, 'var/lib/cretli-audit'), { recursive: true });
  writeFile(path.join(state, 'sshd-T'), sshdT);
  writeFile(path.join(state, 'sshd-C'), sshdC ?? 'user cretli-audit\nallowtcpforwarding local\npermitlisten none\nallowstreamlocalforwarding no\n');
  writeFile(path.join(state, 'sshd-t-rc'), String(sshdTestRc));
  writeFile(path.join(state, 'visudo-rc'), String(visudoRc));
  const bins = {
    BIN_ID: fake(bin, 'id', `printf '%s\\n' '${uid}'`),
    BIN_STAT: fake(bin, 'stat', [
      'target=; for a in "$@"; do target=$a; done',
      `while IFS="|" read -r p v; do [ "$p" = "$target" ] && { printf "%s\\n" "$v"; exit 0; }; done < '${state}/stat-overrides'`,
      'printf "%s\\n" "0:755:directory"',
    ].join('\n')),
    BIN_GETENT: fake(bin, 'getent', `exec awk -F: -v u="$2" '$1 == u { print; f = 1 } END { exit !f }' '${state}/passwd'`),
    BIN_USERADD: fake(bin, 'useradd', [
      'home=; name=; while [ "$#" -gt 0 ]; do case "$1" in --home-dir|--shell|--comment) [ "$1" = --home-dir ] && home=$2; shift 2;; *) name=$1; shift;; esac; done',
      'uid=997; [ "$name" = cretli-ops ] && uid=996',
      `printf '%s:x:%s:%s:Cretli:%s:/bin/sh\\n' "$name" "$uid" "$uid" "$home" >> '${state}/passwd'`,
      `mkdir -p '${sysroot}'"$home"`,
    ].join('\n')),
    BIN_PASSWD: fake(bin, 'passwd', 'exit 0'),
    BIN_SSHD: fake(bin, 'sshd', [
      `case "$1" in -t) exit "$(cat '${state}/sshd-t-rc')";; esac`,
      `[ "$2" = -C ] && exec cat '${state}/sshd-C'`,
      `exec cat '${state}/sshd-T'`,
    ].join('\n')),
    BIN_VISUDO: fake(bin, 'visudo', `exit "$(cat '${state}/visudo-rc')"`),
    BIN_SYSTEMCTL: fake(bin, 'systemctl', 'exit 0'),
    BIN_CHOWN: fake(bin, 'chown', 'exit 0'),
    BIN_INSTALL: fake(bin, 'install', [
      'mode=; while [ "$#" -gt 2 ]; do case "$1" in -m) mode=$2; shift 2;; -o|-g) shift 2;; *) shift;; esac; done',
      `exec ${real('install')} -m "$mode" "$1" "$2"`,
    ].join('\n')),
    BIN_AWK: passthrough(bin, 'awk'),
    BIN_CHMOD: passthrough(bin, 'chmod'),
    BIN_CMP: passthrough(bin, 'cmp'),
    BIN_CP: passthrough(bin, 'cp'),
    BIN_MKDIR: passthrough(bin, 'mkdir'),
    BIN_MKTEMP: passthrough(bin, 'mktemp'),
    BIN_MV: passthrough(bin, 'mv'),
    BIN_RM: passthrough(bin, 'rm'),
    SYSROOT: sysroot,
  };
  writeFile(path.join(state, 'stat-overrides'), '');
  const tmpl = fs.readFileSync(path.join(scriptsDir, 'install.sh.tmpl'), 'utf8')
    .replaceAll('@PUBLIC_KEY@', INSTALL_KEY).replaceAll('@INSTANCE_ID@', 'inst-1');
  const script = patchedCopy('install.sh.tmpl', bins, { dir: work, sourceText: tmpl });
  fs.copyFileSync(path.join(scriptsDir, 'cretli-agent'), path.join(work, 'cretli-agent'));
  fs.copyFileSync(path.join(scriptsDir, 'root-helper'), path.join(work, 'root-helper'));
  for (const f of ['cretli-ops', 'ops-helper', 'ops-exec', 'apt-ops-main.conf.in']) fs.copyFileSync(path.join(scriptsDir, f), path.join(work, f));
  const opsKey = path.join(base, 'ops.pub');
  writeFile(opsKey, `${KEY_C} cretli-ops@example\n`);
  const log = path.join(base, 'calls');
  const env = { PATH: path.join(base, 'empty'), CALL_LOG: log };
  const ak = path.join(sysroot, 'var/lib/cretli-audit/.ssh/authorized_keys');
  const dropin = path.join(sysroot, 'etc/ssh/sshd_config.d/50-cretli-audit.conf');
  const sudoers = path.join(sysroot, 'etc/sudoers.d/cretli-agent');
  const opsAk = path.join(sysroot, 'var/lib/cretli-ops/.ssh/authorized_keys');
  return { base, sysroot, state, bin, bins, work, script, env, log, ak, dropin, sudoers, opsKey, opsAk };
}

function install(sys, args) {
  return run(sys.script, args, sys.env);
}

function sysCalls(sys, prefix) {
  return calls(sys.log).filter((line) => line.startsWith(`${prefix} `));
}

test('installer: refuses an empty or malformed from=, a missing role and an unrendered template', () => {
  for (const args of [['--target'], ['--target', '--from'], ['--target', '--from', ''], ['--target', '--from', '1.2.3.4;rm'],
    ['--target', '--from', '300.1.1.1'], ['--target', '--from', '10.0.0.0/33'], ['--target', '--from', 'example.com'],
    ['--target', '--from', '1.2.3.4,5.6.7.8'], ['--from', '1.2.3.4'], ['--bastion-for', 'host;x:22', '--from', '1.2.3.4'],
    ['--bastion-for', 'host:0', '--from', '1.2.3.4'], ['--bastion-for', 'host', '--from', '1.2.3.4'], ['--target', '--from', '1.2.3.4', '--bogus']]) {
    const sys = installerSystem();
    const p = install(sys, args);
    assert.equal(p.status, 2, JSON.stringify(args));
    assert.deepEqual(sysCalls(sys, 'useradd'), [], JSON.stringify(args));
    assert.ok(!fs.existsSync(sys.ak));
  }
  const sys = installerSystem();
  assert.match(install(sys, ['--target']).stderr, /empty from=/);

  const raw = installerSystem();
  const unrendered = patchedCopy('install.sh.tmpl', raw.bins, { dir: tempDir() });
  const p = run(unrendered, ['--target', '--from', '1.2.3.4'], raw.env);
  assert.equal(p.status, 2);
  assert.match(p.stderr, /not rendered/);
});

test('installer: target role installs one sudoers rule, the agent and a restricted managed key line', () => {
  const sys = installerSystem();
  const p = install(sys, ['--target', '--from', '198.51.100.7', '--from', '203.0.113.0/24', '--from', '198.51.100.7']);
  assert.equal(p.status, 0, p.stderr);
  assert.equal(fs.readFileSync(sys.sudoers, 'utf8'), 'cretli-audit ALL=(root) NOPASSWD: /usr/local/lib/cretli-agent/root-helper\n');
  assert.deepEqual(fs.readdirSync(path.join(sys.sysroot, 'etc/sudoers.d')), ['cretli-agent'], 'no temporary sudoers file is left');
  const order = calls(sys.log).filter((line) => /^(visudo|mv) /.test(line));
  assert.match(order[0], /^visudo \[-cf\] \[.*\/etc\/sudoers\.d\/\.cretli-agent\.[A-Za-z0-9]+\] /, 'visudo validates the temporary file first');
  assert.ok(order.some((line) => line.includes('/etc/sudoers.d/cretli-agent]')), 'then the file is moved into place');
  const useradd = sysCalls(sys, 'useradd')[0];
  assert.ok(useradd.includes('[--system]') && useradd.includes('[--shell] [/bin/sh]'));
  assert.ok(!useradd.includes('disabled-password'), 'no adduser-only options');
  assert.ok(sysCalls(sys, 'passwd').some((line) => line.startsWith('passwd [-l] [cretli-audit]')));
  assert.equal(fs.readFileSync(path.join(sys.sysroot, 'usr/local/bin/cretli-agent'), 'utf8'), fs.readFileSync(path.join(scriptsDir, 'cretli-agent'), 'utf8'));
  assert.equal(fs.readFileSync(path.join(sys.sysroot, 'usr/local/lib/cretli-agent/root-helper'), 'utf8'), fs.readFileSync(path.join(scriptsDir, 'root-helper'), 'utf8'));
  assert.equal(fs.readFileSync(path.join(sys.sysroot, 'etc/cretli-agent/log-units'), 'utf8'), '');
  const lines = fs.readFileSync(sys.ak, 'utf8').split('\n').filter(Boolean);
  assert.deepEqual(lines, [`restrict,from="198.51.100.7,203.0.113.0/24",command="/usr/local/bin/cretli-agent" ${INSTALL_KEY} cretli-audit-managed:inst-1`]);
  assert.match(lines[0], /^restrict,/);
  assert.match(lines[0], /from="[^"]+"/);
  assert.match(lines[0], /command="[^"]+"/);
  assert.ok(!fs.existsSync(sys.dropin));
  assert.deepEqual(sysCalls(sys, 'systemctl'), []);
});

test('installer: visudo failure leaves no sudoers rule behind', () => {
  const sys = installerSystem({ visudoRc: 1 });
  const p = install(sys, ['--target', '--from', '198.51.100.7']);
  assert.equal(p.status, 1);
  assert.match(p.stderr, /visudo rejected/);
  assert.deepEqual(fs.readdirSync(path.join(sys.sysroot, 'etc/sudoers.d')), []);
  assert.ok(!fs.existsSync(sys.ak), 'no key is installed after a failed step');
});

test('installer: refuses group-writable install directories', () => {
  const sys = installerSystem();
  fs.writeFileSync(path.join(sys.state, 'stat-overrides'), `${path.join(sys.sysroot, 'etc/sudoers.d')}|0:775:directory\n`);
  const p = install(sys, ['--target', '--from', '198.51.100.7']);
  assert.equal(p.status, 1);
  assert.match(p.stderr, /writable by others/);
  assert.ok(!fs.existsSync(sys.sudoers));
});

test('installer: bastion roles keep exactly one managed line and the sshd drop-in', () => {
  const sys = installerSystem({ sshdT: 'allowusers admin\n' });
  fs.mkdirSync(path.dirname(sys.ak), { recursive: true });
  fs.writeFileSync(sys.ak, `${KEY_B} someone-else\n`);
  let p = install(sys, ['--target', '--bastion-for', '10.0.0.5:22', '--from', '198.51.100.7']);
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stderr, /AllowUsers\/AllowGroups/);
  let lines = fs.readFileSync(sys.ak, 'utf8').split('\n').filter(Boolean);
  assert.deepEqual(lines, [
    `${KEY_B} someone-else`,
    `restrict,port-forwarding,permitopen="10.0.0.5:22",from="198.51.100.7",command="/usr/local/bin/cretli-agent" ${INSTALL_KEY} cretli-audit-managed:inst-1`,
  ]);
  const conf = fs.readFileSync(path.join(scriptsDir, 'root-helper'), 'utf8').match(/AUDIT_JUMP_CONF='([^']*)'/)[1];
  assert.equal(fs.readFileSync(sys.dropin, 'utf8'), `${conf}\n`);
  assert.ok(sysCalls(sys, 'sshd').some((line) => line.startsWith('sshd [-T] [-C] [user=cretli-audit,host=cretli-verify,addr=198.51.100.7]')));
  assert.deepEqual(sysCalls(sys, 'systemctl'), ['systemctl [try-reload-or-restart] [ssh.service] as=root']);

  // A second target behind the bastion replaces the managed line.
  p = install(sys, ['--target', '--bastion-for', '10.0.0.5:22', '--bastion-for', '[2001:db8::5]:2222', '--from', '198.51.100.7']);
  assert.equal(p.status, 0, p.stderr);
  lines = fs.readFileSync(sys.ak, 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 2);
  assert.equal(lines[1], `restrict,port-forwarding,permitopen="10.0.0.5:22",permitopen="[2001:db8::5]:2222",from="198.51.100.7",command="/usr/local/bin/cretli-agent" ${INSTALL_KEY} cretli-audit-managed:inst-1`);
  assert.equal(sysCalls(sys, 'systemctl').length, 1, 'an unchanged drop-in is not reloaded again');

  // Same parameters again: identical file.
  const before = fs.readFileSync(sys.ak);
  p = install(sys, ['--target', '--bastion-for', '10.0.0.5:22', '--bastion-for', '[2001:db8::5]:2222', '--from', '198.51.100.7']);
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(fs.readFileSync(sys.ak), before);
});

test('installer: bastion-only host gets command="/bin/false" and no agent', () => {
  const sys = installerSystem();
  const p = install(sys, ['--bastion-for', 'target.internal:22', '--from', '2001:db8::/32']);
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(fs.readFileSync(sys.ak, 'utf8').split('\n').filter(Boolean),
    [`restrict,port-forwarding,permitopen="target.internal:22",from="2001:db8::/32",command="/bin/false" ${INSTALL_KEY} cretli-audit-managed:inst-1`]);
  assert.ok(!fs.existsSync(path.join(sys.sysroot, 'usr/local/bin/cretli-agent')));
  assert.ok(!fs.existsSync(sys.sudoers));
  assert.ok(sysCalls(sys, 'sshd').some((line) => line.includes('addr=2001:db8::]')));
});

test('installer: refuses a foreign line that already uses the audit key', () => {
  const sys = installerSystem({ existingAccount: true });
  fs.mkdirSync(path.dirname(sys.ak), { recursive: true });
  const original = `command="/bin/bash" ${INSTALL_KEY} manual\n`;
  fs.writeFileSync(sys.ak, original);
  const p = install(sys, ['--target', '--from', '198.51.100.7']);
  assert.equal(p.status, 1);
  assert.match(p.stderr, /already uses the audit key/);
  assert.equal(fs.readFileSync(sys.ak, 'utf8'), original);
  assert.deepEqual(sysCalls(sys, 'useradd'), [], 'existing account is reused');
});

test('installer: bastion mode refuses without Include and restores on sshd failures', () => {
  let sys = installerSystem({ include: false });
  let p = install(sys, ['--bastion-for', '10.0.0.5:22', '--from', '198.51.100.7']);
  assert.equal(p.status, 1);
  assert.match(p.stderr, /does not include/);
  assert.ok(!fs.existsSync(sys.dropin));
  assert.ok(!fs.existsSync(sys.ak));

  sys = installerSystem({ sshdTestRc: 1 });
  p = install(sys, ['--bastion-for', '10.0.0.5:22', '--from', '198.51.100.7']);
  assert.equal(p.status, 1);
  assert.match(p.stderr, /sshd -t rejected/);
  assert.ok(!fs.existsSync(sys.dropin), 'new drop-in removed');
  assert.deepEqual(sysCalls(sys, 'systemctl'), []);
  assert.ok(!fs.existsSync(sys.ak), 'no forwarding key without a verified drop-in');

  sys = installerSystem({ sshdTestRc: 1 });
  fs.writeFileSync(sys.dropin, '# cretli-audit-managed: old\n');
  p = install(sys, ['--bastion-for', '10.0.0.5:22', '--from', '198.51.100.7']);
  assert.equal(p.status, 1);
  assert.equal(fs.readFileSync(sys.dropin, 'utf8'), '# cretli-audit-managed: old\n', 'previous drop-in restored');

  sys = installerSystem({ sshdC: 'allowtcpforwarding yes\npermitlisten any\nallowstreamlocalforwarding yes\n' });
  p = install(sys, ['--bastion-for', '10.0.0.5:22', '--from', '198.51.100.7']);
  assert.equal(p.status, 1);
  assert.match(p.stderr, /does not show allowtcpforwarding local/);
  assert.ok(!fs.existsSync(sys.dropin));
  assert.deepEqual(sysCalls(sys, 'systemctl'), [], 'no reload after a failed verification');
});

test('uninstaller: removes access and the marked drop-in only', () => {
  const base = tempDir('cretli-uninstall-');
  const sysroot = path.join(base, 'root');
  const bin = path.join(base, 'bin');
  fs.mkdirSync(bin);
  for (const f of ['etc/sudoers.d/cretli-agent', 'usr/local/bin/cretli-agent', 'usr/local/lib/cretli-agent/root-helper', 'etc/cretli-agent/log-units']) writeFile(path.join(sysroot, f), 'x\n');
  const dropin = path.join(sysroot, 'etc/ssh/sshd_config.d/50-cretli-audit.conf');
  writeFile(dropin, '# cretli-audit-managed: x\nMatch User cretli-audit\n');
  const script = patchedCopy('uninstall.sh', {
    BIN_ID: fake(bin, 'id', 'echo 0'), BIN_AWK: passthrough(bin, 'awk'), BIN_CP: passthrough(bin, 'cp'), BIN_MKTEMP: passthrough(bin, 'mktemp'),
    BIN_RM: passthrough(bin, 'rm'), BIN_SSHD: fake(bin, 'sshd', 'exit 0'), BIN_SYSTEMCTL: fake(bin, 'systemctl', 'exit 0'),
    BIN_GETENT: fake(bin, 'getent', 'exit 0'), BIN_USERDEL: fake(bin, 'userdel', 'exit 0'), SYSROOT: sysroot,
  }, { dir: base });
  const log = path.join(base, 'calls');
  const p = run(script, [], { PATH: path.join(base, 'empty'), CALL_LOG: log });
  assert.equal(p.status, 0, p.stderr);
  for (const f of ['etc/sudoers.d/cretli-agent', 'usr/local/bin/cretli-agent', 'usr/local/lib/cretli-agent', 'etc/cretli-agent', 'etc/ssh/sshd_config.d/50-cretli-audit.conf']) {
    assert.ok(!fs.existsSync(path.join(sysroot, f)), f);
  }
  const log1 = calls(log);
  assert.ok(log1.includes('sshd [-t] as=root'));
  assert.ok(log1.includes('userdel [-r] [cretli-audit] as=root'));

  writeFile(dropin, 'Match User someone\n');
  run(script, [], { PATH: path.join(base, 'empty'), CALL_LOG: log });
  assert.ok(fs.existsSync(dropin), 'an unmarked file is never removed');
});

test('README documents what the agent does, does not do and how to uninstall', () => {
  const readme = fs.readFileSync(path.join(scriptsDir, 'README.md'), 'utf8');
  assert.match(readme, /## What it does/);
  assert.match(readme, /## What it does not do/);
  assert.match(readme, /## Uninstall/);
  assert.match(readme, /uninstall\.sh/);
});

// ---------------------------------------------------------------------------
// Stage 7a: operations (installer --with-ops, ops-history, snapshot.ops).

const OPS_FIXTURE = path.join(fixturesDir, 'ops/root');
const OPS_REGISTRY = path.join(OPS_FIXTURE, 'var/lib/cretli-agent/ops');

function mtimes(dir) {
  return Object.fromEntries(fs.readdirSync(dir).sort().map((f) => {
    const st = fs.statSync(path.join(dir, f));
    return [f, `${st.mtimeMs}:${st.size}`];
  }));
}

test('ops-history: reads the registry fixtures, filters by since, reports unitActive and writes nothing', () => {
  const before = mtimes(OPS_REGISTRY);
  const dirMtime = fs.statSync(OPS_REGISTRY).mtimeMs;
  const setup = helperSetup({ cmdDir: path.join(fixturesDir, 'debian12/cmd'), sysroot: OPS_FIXTURE });
  fs.writeFileSync(setup.unitStates, 'cretli-op-33333333-3333-4333-a333-333333333333.service active\n');
  const since = String(Math.floor(Date.parse('2026-11-01T00:00:00Z') / 1000));
  const p = runHelper(setup, ['ops-history', since]);
  assert.equal(p.status, 0, p.stderr);
  const list = JSON.parse(p.stdout);
  assert.deepEqual(list.map((e) => e.operationId), [
    '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-9222-222222222222',
    '44444444-4444-4444-b444-444444444444', '33333333-3333-4333-a333-333333333333',
  ], 'oldest first; the January record is older than since; corrupt and foreign files are skipped');
  assert.deepEqual(list[0], {
    operationId: '11111111-1111-4111-8111-111111111111', instanceId: 'inst-1', verb: 'restart', arg: 'nginx.service',
    state: 'done', startedAt: '2026-11-20T10:00:00Z', finishedAt: '2026-11-20T10:00:05Z',
    result: { activeState: 'active', subState: 'running' }, unitActive: false,
  });
  assert.equal(list[1].reason, 'apt-update');
  assert.deepEqual(list[1].result, { updatedPackages: [], rebootRequired: false });
  assert.equal(list[3].state, 'running');
  assert.equal(list[3].unitActive, true, 'running record with a live unit');
  assert.equal(list[3].finishedAt, null);
  assert.equal(list[2].unitActive, false, 'running record whose unit is gone stays running: only the ops path reconciles');
  assert.equal(list[2].state, 'running');
  assert.deepEqual(mtimes(OPS_REGISTRY), before, 'no record is written, renamed or removed');
  assert.equal(fs.statSync(OPS_REGISTRY).mtimeMs, dirMtime, 'no file is created in the registry');
  const shown = calls(setup.log).filter((l) => l.startsWith('systemctl '));
  assert.ok(shown.every((l) => l.startsWith('systemctl [show] [-p] [ActiveState] [--value] [cretli-op-')), shown.join('\n'));
  assert.ok(!calls(setup.log).some((l) => /^(mv|rm|chmod|systemd-run|flock) /.test(l) && l.includes('cretli-agent/ops')));

  const all = JSON.parse(runHelper(setup, ['ops-history', '0']).stdout);
  assert.equal(all.length, 5);
  assert.equal(all[0].operationId, '55555555-5555-4555-8555-555555555555');
});

test('ops-history: not installed, malformed since and the 500-entry limit', () => {
  const setup = fixtureSetup('debian12');
  let p = runHelper(setup, ['ops-history', '0']);
  assert.equal(p.status, 0);
  assert.deepEqual(JSON.parse(p.stdout), { installed: false });
  for (const args of [['ops-history'], ['ops-history', '-1'], ['ops-history', '1x'], ['ops-history', '1234567890123'], ['ops-history', '1', '2']]) {
    p = runHelper(setup, args);
    assert.equal(p.status, 2, JSON.stringify(args));
  }

  const base = tempDir('cretli-ops-many-');
  const reg = path.join(base, 'var/lib/cretli-agent/ops');
  writeFile(path.join(base, 'usr/local/lib/cretli-agent/ops-helper'), 'x\n', 0o755);
  writeFile(path.join(base, 'etc/cretli-agent/restart-units'), '');
  fs.mkdirSync(reg, { recursive: true });
  for (let i = 0; i < 520; i++) {
    const id = `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`;
    const t = new Date(Date.UTC(2026, 10, 1) + i * 60000).toISOString().replace(/\.\d+Z$/, 'Z');
    fs.writeFileSync(path.join(reg, `${id}.json`), `{"operationId":"${id}",\n"instanceId":"i",\n"verb":"restart",\n"arg":"a.service",\n"state":"done",\n"reason":"",\n"startedAt":"${t}",\n"finishedAt":"${t}",\n"result":null}\n`);
  }
  const big = helperSetup({ cmdDir: path.join(fixturesDir, 'debian12/cmd'), sysroot: base });
  p = runHelper(big, ['ops-history', '0']);
  assert.equal(p.status, 0, p.stderr);
  const list = JSON.parse(p.stdout);
  assert.equal(list.length, 500);
  assert.equal(list[0].operationId, '00000020-0000-4000-8000-000000000000', 'the newest 500 are kept');
  assert.equal(list[499].operationId, '00000519-0000-4000-8000-000000000000');
});

test('snapshot: ops field (absent on 4a hosts, restart units and managed key fingerprints when installed)', () => {
  const { json } = snapshotOf('debian12');
  assert.equal(json.schemaVersion, 2);
  assert.deepEqual(json.ops, { installed: false, restartUnits: [], managedKeyFingerprints: [] });

  // Installed: copy the Debian fixture and add the ops files and the cretli-ops account.
  const base = tempDir('cretli-ops-snapshot-');
  fs.cpSync(path.join(fixturesDir, 'debian12'), base, { recursive: true });
  writeFile(path.join(base, 'root/usr/local/lib/cretli-agent/ops-helper'), 'x\n', 0o755);
  writeFile(path.join(base, 'root/etc/cretli-agent/restart-units'), 'nginx.service\nbad;unit\napp@web-1.service\n');
  writeFile(path.join(base, 'root/var/lib/cretli-ops/.ssh/authorized_keys'), [
    `restrict,from="198.51.100.7",command="/usr/local/bin/cretli-ops" ${KEY_C} cretli-ops-managed:inst-1`,
    `${KEY_B} unmanaged`,
  ].join('\n') + '\n');
  fs.appendFileSync(path.join(base, 'cmd/getent-passwd'), 'cretli-ops:x:996:996:Cretli operations:/var/lib/cretli-ops:/bin/sh\n');
  const setup = helperSetup({ cmdDir: path.join(base, 'cmd'), sysroot: path.join(base, 'root') });
  const p = runHelper(setup, ['snapshot']);
  assert.equal(p.status, 0, p.stderr);
  const snap = JSON.parse(p.stdout);
  assert.deepEqual(validate(snapshotSchema, snap), []);
  assert.deepEqual(snap.ops, { installed: true, restartUnits: ['nginx.service', 'app@web-1.service'], managedKeyFingerprints: [fingerprint(KEY_C)], unitStates: { 'nginx.service': 'unknown', 'app@web-1.service': 'unknown' } });
  assert.ok(calls(setup.log).some((l) => l.startsWith('runuser [-u] [cretli-ops] [--]') && l.includes('/var/lib/cretli-ops/.ssh/authorized_keys')),
    'the ops authorized_keys is read as cretli-ops');
});

test('snapshot schema accepts version 1 without ops and version 2 with ops, and rejects a malformed ops field', () => {
  const { json } = snapshotOf('debian12');
  const v1 = { ...json, schemaVersion: 1 };
  delete v1.ops;
  assert.deepEqual(validate(snapshotSchema, v1), []);
  assert.deepEqual(validate(snapshotSchema, { ...json, schemaVersion: 2 }), []);
  assert.notDeepEqual(validate(snapshotSchema, { ...json, schemaVersion: 3 }), []);
  assert.notDeepEqual(validate(snapshotSchema, { ...json, ops: { installed: true, restartUnits: ['x;y'], managedKeyFingerprints: [] } }), []);
  assert.notDeepEqual(validate(snapshotSchema, { ...json, ops: { installed: true } }), []);
});

test('installer: --with-ops installs the operations account, key, files and a second validated sudoers rule', () => {
  const sys = installerSystem();
  const p = install(sys, ['--target', '--from', '198.51.100.7', '--with-ops', '--ops-key', sys.opsKey]);
  assert.equal(p.status, 0, p.stderr);
  const sudo = path.join(sys.sysroot, 'etc/sudoers.d');
  assert.deepEqual(fs.readdirSync(sudo).sort(), ['cretli-agent', 'cretli-ops']);
  assert.equal(fs.readFileSync(path.join(sudo, 'cretli-ops'), 'utf8'), 'cretli-ops ALL=(root) NOPASSWD: /usr/local/lib/cretli-agent/ops-helper\n');
  assert.equal(sysCalls(sys, 'visudo').length, 2, 'both rules are validated with visudo -cf');
  for (const [src, dest] of [['cretli-ops', 'usr/local/bin/cretli-ops'], ['ops-helper', 'usr/local/lib/cretli-agent/ops-helper'],
    ['ops-exec', 'usr/local/lib/cretli-agent/ops-exec'], ['apt-ops-main.conf.in', 'etc/cretli-agent/apt-ops-main.conf.in']]) {
    assert.equal(fs.readFileSync(path.join(sys.sysroot, dest), 'utf8'), fs.readFileSync(path.join(scriptsDir, src), 'utf8'), dest);
  }
  assert.equal(fs.statSync(path.join(sys.sysroot, 'usr/local/lib/cretli-agent/ops-helper')).mode & 0o777, 0o755);
  assert.equal(fs.readFileSync(path.join(sys.sysroot, 'etc/cretli-agent/apt-ops.conf'), 'utf8'), 'Dir::Etc::main "/run/cretli-agent/apt-ops-main.conf";\n');
  assert.equal(fs.readFileSync(path.join(sys.sysroot, 'etc/cretli-agent/restart-units'), 'utf8'), '');
  assert.equal(fs.statSync(path.join(sys.sysroot, 'var/lib/cretli-agent/ops')).mode & 0o777, 0o700);
  const useradd = sysCalls(sys, 'useradd').find((l) => l.endsWith('[cretli-ops] as=root'));
  assert.ok(useradd && useradd.includes('[--home-dir] [/var/lib/cretli-ops]') && useradd.includes('[--shell] [/bin/sh]'), useradd);
  assert.ok(sysCalls(sys, 'passwd').some((l) => l.startsWith('passwd [-l] [cretli-ops]')));
  assert.deepEqual(fs.readFileSync(sys.opsAk, 'utf8').split('\n').filter(Boolean),
    [`restrict,from="198.51.100.7",command="/usr/local/bin/cretli-ops" ${KEY_C} cretli-ops-managed:inst-1`]);
  assert.deepEqual(fs.readFileSync(sys.ak, 'utf8').split('\n').filter(Boolean),
    [`restrict,from="198.51.100.7",command="/usr/local/bin/cretli-agent" ${INSTALL_KEY} cretli-audit-managed:inst-1`]);
  assert.ok(!fs.readFileSync(sys.ak, 'utf8').includes(KEY_C.split(' ')[1]), 'the audit account never gets the ops key');
  assert.ok(!fs.readFileSync(sys.opsAk, 'utf8').includes(INSTALL_KEY.split(' ')[1]), 'the ops account never gets the audit key');

  // Idempotent: a second run keeps one line and an edited restart-units list.
  fs.writeFileSync(path.join(sys.sysroot, 'etc/cretli-agent/restart-units'), 'nginx.service\n');
  const opsBefore = fs.readFileSync(sys.opsAk);
  assert.equal(install(sys, ['--target', '--from', '198.51.100.7', '--with-ops', '--ops-key', sys.opsKey]).status, 0);
  assert.deepEqual(fs.readFileSync(sys.opsAk), opsBefore);
  assert.equal(fs.readFileSync(path.join(sys.sysroot, 'etc/cretli-agent/restart-units'), 'utf8'), 'nginx.service\n');
  assert.equal(sysCalls(sys, 'useradd').length, 2, 'existing accounts are reused');
});

test('installer: without --with-ops nothing of the operations part is installed; adding it later keeps the audit part', () => {
  const sys = installerSystem();
  assert.equal(install(sys, ['--target', '--from', '198.51.100.7']).status, 0);
  for (const f of ['usr/local/bin/cretli-ops', 'usr/local/lib/cretli-agent/ops-helper', 'usr/local/lib/cretli-agent/ops-exec',
    'etc/sudoers.d/cretli-ops', 'etc/cretli-agent/apt-ops.conf', 'etc/cretli-agent/apt-ops-main.conf.in', 'etc/cretli-agent/restart-units',
    'var/lib/cretli-agent', 'var/lib/cretli-ops']) {
    assert.ok(!fs.existsSync(path.join(sys.sysroot, f)), f);
  }
  assert.ok(!sysCalls(sys, 'useradd').some((l) => l.includes('cretli-ops')));
  const auditAk = fs.readFileSync(sys.ak);
  const auditSudoers = fs.readFileSync(sys.sudoers);
  const p = install(sys, ['--target', '--from', '198.51.100.7', '--with-ops', '--ops-key', sys.opsKey]);
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(fs.readFileSync(sys.ak), auditAk, 'audit key line unchanged');
  assert.deepEqual(fs.readFileSync(sys.sudoers), auditSudoers, 'audit sudoers rule unchanged');
  assert.ok(fs.existsSync(sys.opsAk));
});

test('installer: refuses inconsistent ops flags, a reused audit key and a foreign key in the ops account', () => {
  const same = installerSystem();
  writeFile(path.join(same.base, 'same.pub'), `${INSTALL_KEY} x\n`);
  const bad = installerSystem();
  writeFile(path.join(bad.base, 'bad.pub'), 'ssh-dss AAAAB3 x\n');
  for (const [sys, args, re] of [
    [installerSystem(), ['--target', '--from', '1.2.3.4', '--with-ops'], /used together/],
    [installerSystem(), ['--target', '--from', '1.2.3.4', '--ops-key', '/nonexistent.pub'], /used together/],
    [installerSystem(), ['--target', '--from', '1.2.3.4', '--with-ops', '--ops-key', '/nonexistent.pub'], /cannot read/],
    [installerSystem(), ['--bastion-for', '10.0.0.5:22', '--from', '1.2.3.4', '--with-ops', '--ops-key', '/x.pub'], /needs --target/],
    [same, ['--target', '--from', '1.2.3.4', '--with-ops', '--ops-key', path.join(same.base, 'same.pub')], /must differ/],
    [bad, ['--target', '--from', '1.2.3.4', '--with-ops', '--ops-key', path.join(bad.base, 'bad.pub')], /supported public key/],
  ]) {
    const p = install(sys, args);
    assert.equal(p.status, 2, JSON.stringify(args));
    assert.match(p.stderr, re);
    assert.deepEqual(sysCalls(sys, 'useradd'), [], JSON.stringify(args));
  }

  const sys = installerSystem();
  writeFile(sys.opsAk, `${INSTALL_KEY} sneaked-in\n`);
  const p = install(sys, ['--target', '--from', '198.51.100.7', '--with-ops', '--ops-key', sys.opsKey]);
  assert.equal(p.status, 1);
  assert.match(p.stderr, /other Cretli key/);
});

test('uninstaller: also removes the operations account, rule, files and registry', () => {
  const base = tempDir('cretli-uninstall-ops-');
  const sysroot = path.join(base, 'root');
  const bin = path.join(base, 'bin');
  fs.mkdirSync(bin);
  const files = ['etc/sudoers.d/cretli-agent', 'etc/sudoers.d/cretli-ops', 'usr/local/bin/cretli-agent', 'usr/local/bin/cretli-ops',
    'usr/local/lib/cretli-agent/ops-helper', 'usr/local/lib/cretli-agent/ops-exec', 'etc/cretli-agent/apt-ops.conf',
    'etc/cretli-agent/restart-units', 'var/lib/cretli-agent/ops/x.json', 'run/cretli-agent/apt-ops-main.conf'];
  for (const f of files) writeFile(path.join(sysroot, f), 'x\n');
  writeFile(path.join(sysroot, 'etc/sudoers.d/other'), 'x\n');
  const script = patchedCopy('uninstall.sh', {
    BIN_ID: fake(bin, 'id', 'echo 0'), BIN_AWK: passthrough(bin, 'awk'), BIN_CP: passthrough(bin, 'cp'), BIN_MKTEMP: passthrough(bin, 'mktemp'),
    BIN_RM: passthrough(bin, 'rm'), BIN_SSHD: fake(bin, 'sshd', 'exit 0'), BIN_SYSTEMCTL: fake(bin, 'systemctl', 'exit 0'),
    BIN_GETENT: fake(bin, 'getent', 'exit 0'), BIN_USERDEL: fake(bin, 'userdel', 'exit 0'), SYSROOT: sysroot,
  }, { dir: base });
  const log = path.join(base, 'calls');
  const p = run(script, [], { PATH: path.join(base, 'empty'), CALL_LOG: log });
  assert.equal(p.status, 0, p.stderr);
  for (const f of [...files, 'var/lib/cretli-agent', 'run/cretli-agent']) assert.ok(!fs.existsSync(path.join(sysroot, f)), f);
  assert.ok(fs.existsSync(path.join(sysroot, 'etc/sudoers.d/other')), 'unrelated sudoers rules stay');
  assert.ok(calls(log).includes('userdel [-r] [cretli-ops] as=root'));
  assert.ok(calls(log).includes('userdel [-r] [cretli-audit] as=root'));
});

test('README documents the operations part and warns about ssh.service', () => {
  const readme = fs.readFileSync(path.join(scriptsDir, 'README.md'), 'utf8');
  assert.match(readme, /## Operations/);
  assert.match(readme, /--with-ops --ops-key/);
  assert.match(readme, /restart-units/);
  assert.match(readme, /ssh\.service/);
  assert.match(readme, /systemctl stop/);
});

test('snapshot preview reports package-list age and one bounded query for allowed restart unit states', () => {
  const base = tempDir('cretli-preview-snapshot-');
  fs.cpSync(path.join(fixturesDir, 'debian12'), base, { recursive: true });
  const root = path.join(base, 'root');
  writeFile(path.join(root, 'usr/local/lib/cretli-agent/ops-helper'), 'installed');
  writeFile(path.join(root, 'etc/cretli-agent/restart-units'), 'nginx.service\napp@web-1.service\nbad;unit\n');
  const stamp = path.join(root, 'var/lib/apt/lists/debian_InRelease');
  writeFile(stamp, 'fixture');
  const time = new Date(Date.now() - 3600_000); fs.utimesSync(stamp, time, time);
  const bin = tempDir();
  const setup = helperSetup({ cmdDir: path.join(base, 'cmd'), sysroot: root, binOverrides: {
    BIN_STAT: fake(bin, 'stat', `if [ "$2" = %Y ]; then exec ${real('stat')} "$@"; fi; printf '0:755:directory\\n'`),
    BIN_SYSTEMCTL: fake(bin, 'systemctl', 'printf "Id=nginx.service\\nActiveState=active\\n\\nId=app@web-1.service\\nActiveState=failed\\n\\nId=foreign.service\\nActiveState=active\\n"'),
  } });
  const result = runHelper(setup, ['snapshot']);
  assert.equal(result.status, 0, result.stderr);
  const snapshot = JSON.parse(result.stdout);
  assert.deepEqual(validate(snapshotSchema, snapshot), []);
  assert.ok(snapshot.updates.listsAgeSeconds >= 3600 && snapshot.updates.listsAgeSeconds < 3630);
  assert.deepEqual(snapshot.ops.unitStates, { 'nginx.service': 'active', 'app@web-1.service': 'failed' });
  assert.equal(calls(setup.log).filter((call) => call.startsWith('systemctl [show]')).length, 1);
  assert.ok(calls(setup.log).some((call) => call.includes('[--property=Id] [--property=ActiveState] [--] [nginx.service] [app@web-1.service]')));
  assert.ok(!calls(setup.log).some((call) => call.includes('apt-get [update]')));
  fs.unlinkSync(stamp);
  const withoutLists = JSON.parse(runHelper(setup, ['snapshot']).stdout);
  assert.equal(withoutLists.updates.listsAgeSeconds, null);
});
