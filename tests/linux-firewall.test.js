import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLinuxFirewallExecutor, outsideShareSources } from '../lib/port-exposure/linux-firewall.js';
import { createLinuxBackend } from '../lib/port-exposure/backends.js';

const HELPER = fileURLToPath(new URL('../scripts/linux-firewall/cretli-fw', import.meta.url));
const skip = process.platform !== 'linux' || process.getuid?.() === 0;

/** Fake `ufw` and `ip`: the rules live in a text file, one `show added` line each. */
function fixture({ lan = '198.18.0.0/24', conf = '', rules = '' } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cretli-fw-'));
  const store = path.join(dir, 'rules');
  writeFileSync(store, rules);
  const script = (name, body) => {
    const file = path.join(dir, name);
    writeFileSync(file, `#!/bin/bash\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const ufw = script('ufw', `
store='${store}'
case $1 in
  show) cat "$store" ;;
  allow) line="ufw $*"; [[ $line == *' comment '* ]] && line="\${line% comment *} comment '\${line##* comment }'"; echo "$line" >> "$store" ;;
  delete) shift; want="ufw $*"; grep -vF -- "$want comment " "$store" > "$store.new" || true; mv "$store.new" "$store" ;;
esac`);
  const ip = script('ip', `
if [[ "$*" == *'show default'* ]]; then echo 'default via 198.18.0.1 dev eth0'; else echo '${lan} proto kernel'; fi`);
  const confFile = path.join(dir, 'conf');
  writeFileSync(confFile, conf);
  const env = { ...process.env, CRETLI_FW_UFW: ufw, CRETLI_FW_IP: ip, CRETLI_FW_CONF: confFile };
  return {
    fw: (...args) => execFileSync('bash', [HELPER, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
    rules: () => readFileSync(store, 'utf8').split('\n').filter(Boolean),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

// 198.18.0.0/15 is a documentation/benchmark range, so the private-network check must reject it.
test('helper refuses a public or non-private local subnet', { skip }, () => {
  const f = fixture();
  try {
    assert.throws(() => f.fw('add', '4000'));
    assert.deepEqual(f.rules(), []);
  } finally { f.cleanup(); }
});

const PRIVATE = ['10', '20', '0', '0'].join('.') + '/24';
const VPN = ['10', '30', '0', '0'].join('.') + '/24';

test('helper adds one rule per allowed source and removes only its own', { skip }, () => {
  const f = fixture({ lan: PRIVATE, conf: `ALLOW_SOURCES="${VPN} 0.0.0.0/0 nonsense"\n` });
  try {
    f.fw('add', '4000');
    f.fw('add', '4000');
    assert.deepEqual(f.rules(), [PRIVATE, VPN].map((src) => `ufw allow from ${src} to any port 4000 proto tcp comment 'cretli:4000'`));
    assert.equal(f.fw('list').trim(), '4000');
    f.fw('delete', '4000');
    assert.deepEqual(f.rules(), []);
  } finally { f.cleanup(); }
});

test('helper leaves a hand-made rule alone', { skip }, () => {
  const own = `ufw allow from ${PRIVATE} to any port 4000 proto tcp`;
  const f = fixture({ lan: PRIVATE, rules: `${own}\n` });
  try {
    f.fw('add', '4000');
    f.fw('delete', '4000');
    assert.deepEqual(f.rules(), [own]);
  } finally { f.cleanup(); }
});

test('helper rejects sensitive, low and malformed ports', { skip }, () => {
  const f = fixture({ lan: PRIVATE });
  try {
    for (const bad of ['22', '3306', '5432', '79', '65536', '04000', '40 00', '4000;id', '']) {
      assert.throws(() => f.fw('add', bad), `port ${JSON.stringify(bad)}`);
    }
    assert.deepEqual(f.rules(), []);
  } finally { f.cleanup(); }
});

test('executor reads the ufw config and calls the helper through sudo -n', async () => {
  const calls = [];
  const executor = createLinuxFirewallExecutor({
    helperPath: '/x/cretli-fw',
    exists: () => true,
    readText: () => 'ENABLED=yes\n',
    run: async (file, args) => { calls.push([file, ...args]); return { ok: true, stdout: '4000\n5000\n', error: '' }; },
  });
  assert.equal(await executor.detectFirewall(), 'ufw');
  assert.deepEqual(await executor.run({ op: 'firewall-add', port: 4000 }), { ok: true });
  assert.deepEqual((await executor.listRules()).firewall, [4000, 5000]);
  assert.deepEqual(calls[0], ['sudo', '-n', '/x/cretli-fw', 'add', '4000']);
  assert.equal((await executor.run({ op: 'portproxy-add', port: 4000 })).ok, false);
});

test('linux backend applies and removes rules when the helper is ready', async () => {
  const ops = [];
  const backend = createLinuxBackend({ executor: {
    detectFirewall: async () => 'ufw',
    available: async () => true,
    run: async (op) => { ops.push(`${op.op}:${op.port}`); return { ok: true }; },
    listRules: async () => ({ portproxy: [], firewall: [] }),
  } });
  assert.equal((await backend.probe()).canExecute, true);
  assert.equal((await backend.expose(4000)).state, 'active');
  assert.equal((await backend.close(4000)).state, 'closed');
  await backend.reconcile([{ port: 4000, state: 'active' }, { port: 4001, state: 'close_pending' }]);
  assert.deepEqual(ops, ['firewall-add:4000', 'firewall-delete:4000', 'firewall-add:4000']);
});

test('a LAN rule alone cannot mask a missing VPN host rule', { skip }, () => {
  const host = VPN.split('/')[0].replace(/0$/, '7');
  const manual = `ufw allow from ${PRIVATE} to any port 4000 proto tcp`;
  const f = fixture({ lan: PRIVATE, conf: `ALLOW_SOURCES="${host}/32 ${host}/32"\n`, rules: manual + '\n' });
  try {
    assert.equal(f.fw('list').trim(), '');
    f.fw('add', '4000');
    f.fw('add', '4000');
    assert.equal(f.fw('list').trim(), '4000');
    assert.deepEqual(f.rules(), [manual, `ufw allow from ${host} to any port 4000 proto tcp comment 'cretli:4000'`]);
    f.fw('delete', '4000');
    assert.deepEqual(f.rules(), [manual]);
  } finally { f.cleanup(); }
});

test('VPN warning distinguishes local, single-host and subnet grants', () => {
  const phone = VPN.split('/')[0].replace(/0$/, '7');
  const lan = PRIVATE.replace('0/24', '9/24');
  assert.equal(outsideShareSources(lan.split('/')[0], lan, ''), false);
  assert.equal(outsideShareSources(phone, lan, ''), true);
  assert.equal(outsideShareSources('::ffff:' + phone, lan, `ALLOW_SOURCES="${phone}/32"`), false);
  assert.equal(outsideShareSources(phone, lan, `ALLOW_SOURCES="${VPN}"`), false);
  assert.equal(outsideShareSources(phone, lan, 'ALLOW_SOURCES="0.0.0.0/0"'), true);
});
