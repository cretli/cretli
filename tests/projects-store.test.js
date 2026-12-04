/**
 * Project registry store: validation, secret rejection, atomic 0o600 writes,
 * stable instanceId and single-hop bastion rules.
 */
import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProjectStore, ProjectStoreError } from '../lib/projects/store.js';

function freshStore() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-projects-store-'));
  return { dataDir, store: createProjectStore({ dataDir }) };
}

function host(overrides = {}) {
  return { alias: 'web-1', hostname: 'web1.example.com', user: 'deploy', ...overrides };
}

function project(overrides = {}) {
  return {
    name: 'Shop',
    workspaceFolders: ['/srv/shop'],
    environments: [{ kind: 'production', label: 'Prod', hosts: [host({ id: 'h-web' })] }],
    ...overrides,
  };
}

/**
 * @param {() => unknown} fn
 * @param {string} code
 * @param {number} status
 */
function assertStoreError(fn, code, status) {
  assert.throws(fn, (err) => err instanceof ProjectStoreError && err.code === code && err.status === status);
}

test('create normalizes, defaults port 22 and derives the slug', () => {
  const { store } = freshStore();
  const created = store.create(project({ name: 'Żółty Sklep' }));
  assert.equal(created.slug, 'zolty-sklep');
  assert.equal(created.environments[0].hosts[0].port, 22);
  assert.equal(created.environments[0].hosts[0].id, 'h-web');
  assert.ok(created.environments[0].id);
  assert.deepEqual(store.list().map((p) => p.id), [created.id]);
});

test('whitelist rejects unknown fields at every level', () => {
  const { store } = freshStore();
  assertStoreError(() => store.create({ ...project(), extra: 1 }), 'projectInvalid', 400);
  assertStoreError(() => store.create(project({ environments: [{ kind: 'local', label: 'L', hosts: [host({ password: 'x' })] }] })), 'projectInvalid', 400);
  assertStoreError(() => store.create(project({ environments: [{ kind: 'qa', label: 'L' }] })), 'projectInvalid', 400);
  assertStoreError(() => store.create(project({ environments: [{ kind: 'local', label: 'L', access: [{ person: 'Ann', via: 'sms' }] }] })), 'projectInvalid', 400);
  assertStoreError(() => store.create(project({ name: '' })), 'projectInvalid', 400);
  assertStoreError(() => store.create(project({ workspaceFolders: ['relative/path'] })), 'projectInvalid', 400);
  assertStoreError(() => store.create(project({ environments: [{ kind: 'local', label: 'L', hosts: [host({ port: 70000 })] }] })), 'projectInvalid', 400);
  assert.equal(store.list().length, 0);
});

test('alias, user and hostname regexes refuse spaces, newlines, %, ! and a leading dash', () => {
  const { store } = freshStore();
  const bad = [
    { alias: 'web 1' }, { alias: 'web\n1' }, { alias: 'web%h' }, { alias: 'web!' }, { alias: '-oProxyCommand' }, { alias: 'web*' },
    { user: 'de ploy' }, { user: '-root' }, { user: 'root%' }, { user: 'a!b' },
    { hostname: 'web.example.com\nHost evil' }, { hostname: '-oProxyCommand=x' }, { hostname: 'a b' }, { hostname: 'h%h' }, { hostname: 'h!' },
  ];
  for (const overrides of bad) {
    assertStoreError(
      () => store.create(project({ environments: [{ kind: 'local', label: 'L', hosts: [host(overrides)] }] })),
      'projectInvalid',
      400,
    );
  }
  const ok = store.create(project({ environments: [{ kind: 'local', label: 'L', hosts: [host({ alias: 'db_main.2', hostname: '10.0.0.5', user: '' })] }] }));
  assert.equal(ok.environments[0].hosts[0].alias, 'db_main.2');
});

test('secret-looking values are rejected without echoing them', () => {
  const { store } = freshStore();
  // Secret-shaped fixtures are assembled at runtime so the repository secret
  // scan (lib/secret-scan.js, gitleaks) never sees a literal key or token.
  const dashes = '-'.repeat(5);
  const pemHeader = (label) => `${dashes}${'BEG'}IN ${label}${dashes}`;
  const pem = `${pemHeader(['OPENSSH', 'PRIVATE', 'KEY'].join(' '))}\nb3BlbnNzaC1rZXktdjEAAAAA\n${dashes}END OPENSSH PRIVATE KEY${dashes}`;
  const assign = (word, value) => `${word}=${value}`;
  const githubToken = ['gh', 'p_'].join('') + 'a'.repeat(36);
  const cases = [
    project({ notes: pem }),
    project({ notes: `root ${assign('pass' + 'word', 'hunter2')}` }),
    project({ notes: `db ${'pass' + 'wd'} = abc` }),
    project({ environments: [{ kind: 'local', label: 'L', hosts: [host({ keyRefs: [assign('SEC' + 'RET', 'abc')] })] }] }),
    project({ environments: [{ kind: 'local', label: 'L', access: [{ person: 'Ann', via: 'key', note: githubToken }] }] }),
    project({ environments: [{ kind: 'local', label: 'L', hosts: [host({ notes: pemHeader('CERTIFICATE') }) ] }] }),
  ];
  for (const input of cases) {
    assert.throws(() => store.create(input), (err) => {
      assert.equal(err.code, 'projectSecretRejected');
      assert.equal(err.status, 400);
      assert.equal(String(err.message).includes('hunter2'), false);
      assert.equal(String(err.message).includes('BEGIN'), false);
      return true;
    });
  }
  // Key references and fingerprints are metadata, not secrets.
  const ok = store.create(project({ environments: [{ kind: 'local', label: 'L', hosts: [host({ keyRefs: ['~/.ssh/id_ed25519 (laptop)'], hostKeyFingerprints: [`SHA256:${'A'.repeat(43)}`] })] }] }));
  assert.equal(ok.environments[0].hosts[0].keyRefs.length, 1);
  assert.equal(store.list().length, 1);
});

test('writes are atomic, leave no temporary files and keep mode 0o600', { skip: process.platform === 'win32' }, () => {
  const { dataDir, store } = freshStore();
  const created = store.create(project());
  store.update(created.id, { notes: 'second write' });
  const entries = fs.readdirSync(dataDir);
  assert.deepEqual(entries, ['projects.json']);
  const mode = fs.statSync(store.file).mode & 0o777;
  assert.equal(mode, 0o600);
  const doc = JSON.parse(fs.readFileSync(store.file, 'utf8'));
  assert.equal(doc.projects[0].notes, 'second write');

  // A widened mode is tightened again on the next read.
  fs.chmodSync(store.file, 0o644);
  store.list();
  assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);
});

test('a failed write leaves the previous file intact', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const { dataDir, store } = freshStore();
  store.create(project());
  const before = fs.readFileSync(store.file, 'utf8');
  fs.chmodSync(dataDir, 0o500);
  try {
    assertStoreError(() => store.create(project({ name: 'Other', environments: [] })), 'projectStorageUnavailable', 503);
  } finally {
    fs.chmodSync(dataDir, 0o700);
  }
  assert.equal(fs.readFileSync(store.file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(dataDir), ['projects.json']);
});

test('a corrupt file is reported and never overwritten', () => {
  const { store } = freshStore();
  fs.writeFileSync(store.file, '{not json', { mode: 0o600 });
  assertStoreError(() => store.list(), 'projectStorageUnavailable', 503);
  assertStoreError(() => store.create(project()), 'projectStorageUnavailable', 503);
  assert.equal(fs.readFileSync(store.file, 'utf8'), '{not json');
});

test('instanceId is minted on the first write and stable across reloads', () => {
  const { dataDir, store } = freshStore();
  assert.equal(store.instanceId(), '');
  const created = store.create(project());
  const id = store.instanceId();
  assert.match(id, /^[a-f0-9]{16}$/);
  store.update(created.id, { name: 'Renamed' });
  store.remove(created.id);
  const reloaded = createProjectStore({ dataDir });
  assert.equal(reloaded.instanceId(), id);
  assert.equal(reloaded.ensureInstanceId(), id);

  const other = freshStore().store;
  const minted = other.ensureInstanceId();
  assert.match(minted, /^[a-f0-9]{16}$/);
  assert.notEqual(minted, id);
});

test('update keeps unspecified fields; unknown project is 404; duplicate slug is 409', () => {
  const { store } = freshStore();
  const a = store.create(project());
  const updated = store.update(a.id, { notes: 'hello' });
  assert.equal(updated.name, 'Shop');
  assert.equal(updated.slug, a.slug);
  assert.equal(updated.createdAt, a.createdAt);
  assertStoreError(() => store.update('missing', { name: 'x' }), 'projectNotFound', 404);
  assertStoreError(() => store.remove('missing'), 'projectNotFound', 404);
  assertStoreError(() => store.create(project({ environments: [] })), 'projectSlugTaken', 409);
});

test('bastions: one hop only, no self reference, unknown host = 400, removing a used bastion = 409', () => {
  const { store } = freshStore();
  const withHosts = (hosts) => project({ name: `P ${Math.random()}`, environments: [{ kind: 'production', label: 'Prod', hosts }] });

  assertStoreError(() => store.create(withHosts([host({ id: 'a', jumpHostId: 'a' })])), 'projectBastionSelf', 400);
  assertStoreError(() => store.create(withHosts([host({ id: 'a', jumpHostId: 'ghost' })])), 'projectBastionUnknown', 400);
  assertStoreError(
    () => store.create(withHosts([
      host({ id: 'a', alias: 'a', jumpHostId: 'b' }),
      host({ id: 'b', alias: 'b', jumpHostId: 'c' }),
      host({ id: 'c', alias: 'c' }),
    ])),
    'projectBastionChain',
    400,
  );

  const p = store.create(withHosts([host({ id: 'bastion', alias: 'bastion' }), host({ id: 'app', alias: 'app', jumpHostId: 'bastion' })]));
  // A host in another project may use the same bastion (same registry).
  const q = store.create(withHosts([host({ id: 'other', alias: 'other', jumpHostId: 'bastion' })]));

  // Turning the bastion itself into a jumping host would build a chain.
  const env = p.environments[0];
  assertStoreError(
    () => store.update(p.id, { environments: [{ ...env, hosts: [{ ...env.hosts[0], jumpHostId: 'other' }, env.hosts[1]] }] }),
    'projectBastionChain',
    400,
  );
  // Removing the bastion host while hosts still jump through it.
  assertStoreError(() => store.update(p.id, { environments: [{ ...env, hosts: [env.hosts[1]] }] }), 'projectBastionInUse', 409);
  // Removing the whole project that owns a bastion used by another project.
  assertStoreError(() => store.remove(p.id), 'projectBastionInUse', 409);

  store.remove(q.id);
  store.update(p.id, { environments: [{ ...env, hosts: [env.hosts[0], { ...env.hosts[1], jumpHostId: undefined }] }] });
  store.update(p.id, { environments: [{ ...env, hosts: [{ ...env.hosts[1], jumpHostId: undefined }] }] });
  store.remove(p.id);
  assert.equal(store.list().length, 0);
});
