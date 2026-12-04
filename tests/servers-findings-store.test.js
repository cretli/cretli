/**
 * Findings store (stage 5a): episodes, idempotent re-evaluation,
 * acknowledgement and its invalidation by a changed detail, expected access
 * from baseline + acknowledged grants, atomic 0o600 writes, shared instance.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { layout } from './projects-ssh-helpers.js';
import {
  FINDINGS_FILE_NAME, createFindingsStore, getSharedFindingsStore, resetSharedFindingsStoresForTests,
} from '../lib/servers/findings-store.js';
import { evaluateRules } from '../lib/servers/rules.js';

const base = JSON.parse(fs.readFileSync(new URL('./fixtures/server-snapshots/base.json', import.meta.url), 'utf8'));
const inventory = JSON.parse(fs.readFileSync(new URL('./fixtures/server-snapshots/inventory.json', import.meta.url), 'utf8')).keys;
const BOB = 'SHA256:BobBobBobBobBobBobBobBobBobBobBobBobBobBobB';
const mode = (p) => fs.statSync(p).mode & 0o777;
const T = (h) => new Date(Date.parse('2026-11-20T00:00:00.000Z') + h * 3_600_000);

function storeFor(t) {
  const dirs = layout();
  t.after(() => dirs.cleanup());
  return { store: createFindingsStore({ dataDir: dirs.dataDir }), dirs };
}

/** Snapshot with password login on/off. */
function withPassword(on) {
  const s = structuredClone(base);
  s.sshd.fields.passwordauthentication = on ? 'yes' : 'no';
  return s;
}

/** Snapshot with Bob's key on svc using the given options. */
function withBob(options) {
  const s = structuredClone(base);
  const svc = s.authorizedKeys.accounts.find((a) => a.user === 'svc');
  svc.files[0] = { path: '/home/svc/.ssh/authorized_keys', status: 'ok', invalidLines: 0, keys: [{ fingerprint: BOB, type: 'ssh-ed25519', comment: 'bob', options }] };
  return s;
}

test('episodes: detect → resolved → detect again gives a new episodeId in reopened', (t) => {
  const { store } = storeFor(t);
  const run = (on, h) => store.applyFindings('web', evaluateRules(base, withPassword(on), { hostId: 'web', keyInventory: inventory, now: T(h) }), T(h));

  const first = run(true, 0);
  assert.equal(first.opened.length, 1);
  assert.equal(first.opened[0].ruleId, 'password-authentication');
  assert.equal(first.opened[0].episodeId, T(0).toISOString());
  assert.deepEqual([first.reopened, first.resolved], [[], []]);

  const same = run(true, 1);
  assert.deepEqual(same, { opened: [], reopened: [], resolved: [] }, 'the same state twice in one episode changes nothing');
  const [stored] = store.listByHost('web');
  assert.equal(stored.episodeId, T(0).toISOString());
  assert.equal(stored.lastSeen, T(1).toISOString());

  const gone = run(false, 2);
  assert.equal(gone.resolved.length, 1);
  assert.equal(gone.resolved[0].state, 'resolved');
  assert.deepEqual(store.listOpen(), []);
  assert.deepEqual(run(false, 3), { opened: [], reopened: [], resolved: [] }, 'a resolved finding is not resolved twice');

  const back = run(true, 4);
  assert.equal(back.opened.length, 0);
  assert.equal(back.reopened.length, 1);
  assert.equal(back.reopened[0].id, first.opened[0].id, 'same finding id');
  assert.equal(back.reopened[0].episodeId, T(4).toISOString(), 'new episode');
  assert.notEqual(back.reopened[0].episodeId, first.opened[0].episodeId);
  assert.equal(back.reopened[0].firstSeen, T(0).toISOString());
  assert.equal(store.listOpen().length, 1);
});

test('acknowledge: stays acknowledged while the value holds; a reopened episode clears it', (t) => {
  const { store } = storeFor(t);
  const run = (on, h) => store.applyFindings('web', evaluateRules(base, withPassword(on), { hostId: 'web', now: T(h) }), T(h));
  const { opened: [finding] } = run(true, 0);
  const acked = store.acknowledge(finding.id, 'legacy app needs it', T(1));
  assert.equal(acked.state, 'acknowledged');
  assert.equal(acked.note, 'legacy app needs it');
  assert.deepEqual(run(true, 2), { opened: [], reopened: [], resolved: [] });
  assert.equal(store.listByHost('web')[0].state, 'acknowledged');
  assert.deepEqual(store.listOpen(), [], 'acknowledged is not open');
  run(false, 3);
  assert.throws(() => store.acknowledge(finding.id, 'x'), /serverFindingResolved/);
  const back = run(true, 4);
  assert.equal(back.reopened[0].state, 'open');
  assert.equal(back.reopened[0].note, null);
  assert.throws(() => store.acknowledge('sf_missing', 'x'), /serverFindingUnknown/);
});

test('acknowledged grant joins expected access; a changed option is a new finding', (t) => {
  const { store } = storeFor(t);
  store.recordBaseline('web', { at: T(-1).toISOString(), snapshot: base });
  assert.equal(store.recordBaseline('web', withBob({ other: [] })).grants.length, 3, 'baseline is recorded once');
  const evaluate = (snapshot, h) => evaluateRules(base, snapshot, {
    hostId: 'web', keyInventory: inventory, expectedAccess: store.expectedAccess('web'), now: T(h),
  });

  const restricted = withBob({ from: '10.0.0.0/8', other: [] });
  const first = store.applyFindings('web', evaluate(restricted, 0), T(0));
  assert.deepEqual(first.opened.map((f) => f.ruleId), ['grant-new']);
  store.acknowledge(first.opened[0].id, 'Bob from ops, CI runner', T(1));
  assert.equal(store.expectedAccess('web').grants.length, 4);

  const again = evaluate(restricted, 2);
  assert.deepEqual(again.map((f) => f.ruleId), [], 'acknowledged grant does not fire again');
  const quiet = store.applyFindings('web', again, T(2));
  assert.deepEqual(quiet.opened, []);

  const widened = store.applyFindings('web', evaluate(withBob({ other: [] }), 3), T(3));
  assert.deepEqual(widened.opened.map((f) => f.ruleId), ['grant-restriction-lost']);
  assert.notEqual(widened.opened[0].id, first.opened[0].id, 'changed detail = new finding');
  assert.equal(widened.opened[0].state, 'open');
  assert.deepEqual(widened.opened[0].details.lost, ['from']);
});

test('storage: atomic 0o600 file, no temporary leftovers, corrupt file is not overwritten', (t) => {
  const { store, dirs } = storeFor(t);
  const file = path.join(dirs.dataDir, FINDINGS_FILE_NAME);
  assert.equal(store.file, file);
  assert.deepEqual(store.listByHost('web'), []);
  store.applyFindings('web', evaluateRules(base, withPassword(true), { hostId: 'web' }), T(0));
  assert.equal(mode(file), 0o600);
  fs.chmodSync(file, 0o644);
  store.applyFindings('web', [], T(1));
  assert.equal(mode(file), 0o600, 'rewritten with 0o600');
  assert.deepEqual(fs.readdirSync(dirs.dataDir), [FINDINGS_FILE_NAME]);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(data.schemaVersion, 1);
  assert.equal(data.hosts.web.findings[0].state, 'resolved');

  fs.writeFileSync(file, '{broken');
  assert.throws(() => store.applyFindings('web', [], T(2)), /serverFindingsStorageUnavailable/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken', 'corrupt file left for a human');
  assert.throws(() => store.applyFindings('../x', [], T(2)), /sshHostUnknown/);
});

test('shared instance: one store per data file', (t) => {
  const dirs = layout();
  t.after(() => { dirs.cleanup(); resetSharedFindingsStoresForTests(); });
  const a = getSharedFindingsStore({ dataDir: dirs.dataDir });
  assert.equal(getSharedFindingsStore({ dataDir: dirs.dataDir }), a);
  assert.equal(getSharedFindingsStore({ file: path.join(dirs.dataDir, FINDINGS_FILE_NAME) }), a);
  a.applyFindings('web', evaluateRules(base, withPassword(true), { hostId: 'web' }), T(0));
  assert.equal(getSharedFindingsStore({ dataDir: dirs.dataDir }).listOpen().length, 1);
  a.removeHost('web');
  assert.deepEqual(a.listByHost('web'), []);
});
