import assert from 'node:assert/strict';
import test from 'node:test';
import { createChildCgroups } from '../lib/child-cgroup.js';

const SERVICE = '/user.slice/app.slice/cretli.service';
const ROOT = `/sys/fs/cgroup${SERVICE}`;
const GB = 1024 ** 3;

/** In-memory cgroup tree: `procs` maps a PID to its group. */
function fixture({ own = `${SERVICE}/main`, env = {}, denied = false } = {}) {
  const procs = new Map([['self', own], ['100', own]]);
  const files = new Map();
  const dirs = new Set();
  const fs = {
    readFileSync(file) {
      const group = procs.get(file.split('/')[2]);
      if (!group) throw new Error('ENOENT');
      return `0::${group}\n`;
    },
    writeFileSync(file, value) {
      if (denied) throw new Error('EACCES');
      if (file.endsWith('/cgroup.procs')) procs.set(value, file.slice('/sys/fs/cgroup'.length, -'/cgroup.procs'.length));
      else files.set(file, value);
    },
    mkdirSync(dir) { dirs.add(dir); },
    readdirSync: (dir) => [...dirs].filter((item) => item.startsWith(`${dir}/`)).map((item) => item.slice(dir.length + 1)),
    rmdirSync(dir) {
      if ([...procs.values()].includes(dir.slice('/sys/fs/cgroup'.length))) throw new Error('EBUSY');
      dirs.delete(dir);
    },
  };
  const groups = createChildCgroups({ fs: /** @type {any} */ (fs), totalBytes: 64 * GB, env, platform: 'linux' });
  return { groups, procs, files, dirs };
}

test('moves a child to its own limited group and leaves its descendants there', () => {
  const { groups, procs, files } = fixture();
  assert.equal(groups.setup(), true);
  assert.equal(files.get(`${ROOT}/main/memory.low`), String(Math.floor(6.4 * GB)));
  assert.equal(groups.confine(100), true);
  const group = procs.get('100');
  assert.match(group, /\/work\/\d+-1$/);
  assert.equal(files.get(`/sys/fs/cgroup${group}/memory.max`), String(16 * GB));
  assert.equal(groups.confine(100), false, 'already moved');
  assert.equal(groups.confine(process.pid), false, 'never the server');
});

test('removes groups of finished agents only', () => {
  const { groups, procs, dirs } = fixture();
  groups.setup();
  groups.confine(100);
  const first = `/sys/fs/cgroup${procs.get('100')}`;
  procs.set('101', `${SERVICE}/main`);
  groups.confine(101);
  assert.ok(dirs.has(first), 'in use');
  procs.delete('100');
  procs.set('102', `${SERVICE}/main`);
  groups.confine(102);
  assert.ok(!dirs.has(first));
});

test('is a no-op without delegation, when disabled or when the kernel refuses', (t) => {
  t.mock.method(console, 'warn', () => {});
  for (const options of [{ own: SERVICE }, { own: `${SERVICE}/work/1-1` }, { env: { CRETLI_AGENT_MEMORY_MAX_MB: '0' } }, { denied: true }]) {
    const { groups, procs } = fixture(options);
    assert.equal(groups.setup(), false);
    assert.equal(groups.confine(100), false);
    assert.equal(procs.get('100'), options.own || `${SERVICE}/main`);
  }
});

test('the limit of one agent can be changed', () => {
  const { groups, procs, files } = fixture({ env: { CRETLI_AGENT_MEMORY_MAX_MB: '2048' } });
  groups.setup();
  groups.confine(100);
  assert.equal(files.get(`/sys/fs/cgroup${procs.get('100')}/memory.max`), String(2 * GB));
});
