/**
 * Audit key (stage 4b): created by `ssh-keygen` from argv with mode 0o600,
 * never opened by Cretli (fs spy), never overwritten, and rotation keeps the
 * old pair until a human confirms the new key is installed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fakeKey, layout } from './projects-ssh-helpers.js';
import { createProjectStore } from '../lib/projects/store.js';
import { createAuditKeyService } from '../lib/servers/audit-key.js';

const SPIED = ['readFileSync', 'openSync', 'createReadStream', 'readFile', 'open', 'copyFileSync', 'cpSync'];

/**
 * Fake ssh-keygen: writes a placeholder private file and a valid `.pub`
 * without being observed by the fs spy.
 */
function keygen() {
  const calls = [];
  let seed = 100;
  const state = { inRunner: false };
  const runner = async (command, args) => {
    calls.push({ command, args: [...args] });
    if (command !== 'ssh-keygen') return { code: 1, stdout: '', stderr: 'unexpected' };
    const file = args[args.indexOf('-f') + 1];
    const comment = args[args.indexOf('-C') + 1];
    state.inRunner = true;
    try {
      if (fs.existsSync(file)) return { code: 1, stdout: '', stderr: `${file} already exists.` };
      fs.writeFileSync(file, '-----BEGIN OPENSSH ' + 'PRIVATE KEY-----\nplaceholder\n', { mode: 0o644 });
      seed += 1;
      fs.writeFileSync(`${file}.pub`, `${fakeKey(seed).publicKey} ${comment}\n`, { mode: 0o644 });
    } finally { state.inRunner = false; }
    return { code: 0, stdout: '', stderr: '' };
  };
  return { runner, calls, state };
}

function setup() {
  const dirs = layout();
  const projectStore = createProjectStore({ dataDir: dirs.dataDir });
  const fake = keygen();
  const service = createAuditKeyService({ projectStore, homeDir: dirs.homeDir, dataDir: dirs.dataDir, runner: fake.runner });
  return { dirs, projectStore, fake, service };
}

/**
 * Record every fs read/open of a path while `fn` runs.
 * @param {(file: string) => boolean} watched
 * @param {() => Promise<any>} fn
 * @param {{ inRunner: boolean }} state
 */
async function spyFs(watched, fn, state) {
  const touched = [];
  const originals = {};
  for (const name of SPIED) {
    originals[name] = fs[name];
    fs[name] = function spy(file, ...rest) {
      if (!state.inRunner && watched(String(file))) touched.push(`${name} ${file}`);
      return originals[name].call(this, file, ...rest);
    };
  }
  const promiseRead = fs.promises.readFile;
  const promiseOpen = fs.promises.open;
  fs.promises.readFile = async (file, ...rest) => { if (!state.inRunner && watched(String(file))) touched.push(`promises.readFile ${file}`); return promiseRead(file, ...rest); };
  fs.promises.open = async (file, ...rest) => { if (!state.inRunner && watched(String(file))) touched.push(`promises.open ${file}`); return promiseOpen(file, ...rest); };
  try { await fn(); } finally {
    Object.assign(fs, originals);
    fs.promises.readFile = promiseRead;
    fs.promises.open = promiseOpen;
  }
  return touched;
}

test('audit key: ssh-keygen argv, mode 0o600, idempotent, never overwrites a foreign file', async (t) => {
  const s = setup();
  t.after(() => s.dirs.cleanup());
  const key = await s.service.ensure();
  const instanceId = s.projectStore.instanceId();
  const expectedPath = path.join(s.dirs.sshDir, `cretli-audit-${instanceId}`);
  assert.deepEqual(s.fake.calls, [{ command: 'ssh-keygen', args: ['-q', '-t', 'ed25519', '-N', '', '-C', `cretli-audit-${instanceId}`, '-f', expectedPath] }]);
  assert.equal(key.path, expectedPath);
  assert.equal(key.present, true);
  assert.match(key.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
  assert.match(key.publicKey, /^ssh-ed25519 /);
  assert.equal(fs.statSync(expectedPath).mode & 0o777, 0o600, 'private key 0o600');
  assert.equal(s.service.identityFile(), expectedPath);
  assert.deepEqual(s.service.fingerprints(), [key.fingerprint]);

  await s.service.ensure();
  assert.equal(s.fake.calls.length, 1, 'second ensure does not create another key');

  // The state file holds public data only and is private.
  const stateFile = path.join(s.dirs.dataDir, 'server-audit.json');
  assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(stateFile, 'utf8').includes('PRIVATE KEY'));

  // A file Cretli does not know about under the first name is never overwritten.
  const other = setup();
  t.after(() => other.dirs.cleanup());
  const id = other.projectStore.ensureInstanceId();
  fs.writeFileSync(path.join(other.dirs.sshDir, `cretli-audit-${id}`), 'foreign\n');
  const adopted = await other.service.ensure();
  assert.equal(adopted.name, `cretli-audit-${id}-2`);
  assert.equal(fs.readFileSync(path.join(other.dirs.sshDir, `cretli-audit-${id}`), 'utf8'), 'foreign\n');
});

test('audit key: Cretli never opens the private key file (fs spy over create, rotate, status, retire)', async (t) => {
  const s = setup();
  t.after(() => s.dirs.cleanup());
  const isPrivate = (file) => path.dirname(file) === s.dirs.sshDir && /cretli-audit-[0-9a-f]{16}(?:-\d+)?$/.test(file);
  const touched = await spyFs(isPrivate, async () => {
    await s.service.ensure();
    s.service.status();
    s.service.identityFile();
    const rotated = await s.service.rotate();
    s.service.retire({ fingerprint: rotated.previous[0].fingerprint, confirmInstalled: true });
  }, s.fake.state);
  assert.deepEqual(touched, []);
  // Positive control: the spy does see a read of the private file.
  const control = await spyFs(isPrivate, async () => { fs.readFileSync(s.service.identityFile(), 'utf8'); }, s.fake.state);
  assert.equal(control.length, 1);
});

test('audit key: rotation keeps the old pair until the human confirms the new key is installed', async (t) => {
  const s = setup();
  t.after(() => s.dirs.cleanup());
  const first = await s.service.ensure();
  const rotated = await s.service.rotate();
  const instanceId = s.projectStore.instanceId();
  assert.equal(rotated.current.name, `cretli-audit-${instanceId}-2`);
  assert.equal(s.fake.calls[1].args.at(-1), path.join(s.dirs.sshDir, `cretli-audit-${instanceId}-2`));
  assert.equal(rotated.previous.length, 1);
  assert.equal(rotated.previous[0].fingerprint, first.fingerprint);
  assert.ok(rotated.previous[0].retiredAt);
  assert.equal(fs.existsSync(first.path), true, 'old private key still on disk');
  assert.equal(fs.existsSync(`${first.path}.pub`), true);
  assert.deepEqual(s.service.fingerprints().sort(), [first.fingerprint, rotated.current.fingerprint].sort());

  for (const input of [{ fingerprint: first.fingerprint }, { fingerprint: first.fingerprint, confirmInstalled: 'yes' }, {}]) {
    assert.throws(() => s.service.retire(input), /auditKeyConfirmRequired/);
  }
  assert.equal(fs.existsSync(first.path), true, 'not removed without confirmation');
  assert.throws(() => s.service.retire({ fingerprint: rotated.current.fingerprint, confirmInstalled: true }), /auditKeyIsCurrent/);
  assert.throws(() => s.service.retire({ fingerprint: 'SHA256:nope', confirmInstalled: true }), /auditKeyUnknown/);

  const after = s.service.retire({ fingerprint: first.fingerprint, confirmInstalled: true });
  assert.deepEqual(after.previous, []);
  assert.equal(fs.existsSync(first.path), false);
  assert.equal(fs.existsSync(`${first.path}.pub`), false);
  assert.equal(fs.existsSync(rotated.current.path), true, 'current pair untouched');

  // A third generation skips numbers whose files still exist.
  const third = await s.service.rotate();
  assert.equal(third.current.name, `cretli-audit-${instanceId}-3`);
});

test('audit key: a failing ssh-keygen leaves no current key', async (t) => {
  const dirs = layout();
  t.after(() => dirs.cleanup());
  const service = createAuditKeyService({
    projectStore: createProjectStore({ dataDir: dirs.dataDir }), homeDir: dirs.homeDir, dataDir: dirs.dataDir,
    runner: async () => ({ code: 1, stdout: '', stderr: 'boom' }),
  });
  await assert.rejects(service.ensure(), /auditKeyGenerateFailed/);
  assert.equal(service.status().current, null);
  assert.throws(() => service.identityFile(), /auditKeyMissing/);
  await assert.rejects(service.rotate(), /auditKeyMissing/);
});
