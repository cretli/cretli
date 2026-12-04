/**
 * Access grants (stage 5a): grants from snapshots v1/v2, expected access
 * (baseline + acknowledged variants) and grant classification, including the
 * F1 regression (several expected variants must not hide a lost restriction).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  buildExpectedAccess, classifyGrant, grantsFromSnapshot, normalizeOptions, optionsKey, restrictionsLost, snapshotBody,
} from '../lib/servers/access-grants.js';

const base = JSON.parse(fs.readFileSync(new URL('./fixtures/server-snapshots/base.json', import.meta.url), 'utf8'));
const CI = 'SHA256:Ddv/LxPUpLq75sgiXeg2w86LzcIV8GgIAF3rpKw7u34';
const FULL = { command: '/usr/bin/rsync --server', from: '203.0.113.0/24', restrict: true, other: [] };

test('grants: built from schema v1 records and bare v2 snapshots alike', () => {
  const v1 = grantsFromSnapshot({ at: '2026-11-20T00:00:00.000Z', hostId: 'web', snapshot: base });
  const v2 = grantsFromSnapshot({ ...base, schemaVersion: 2, ops: { installed: true, restartUnits: [], managedKeyFingerprints: [] } });
  assert.deepEqual(v1, v2);
  assert.deepEqual(v1.map((g) => `${g.account}:${g.fingerprint}`), [
    'alice:SHA256:mnhlZqFpsxlCeSWdqbpPsqHy0Rcyd5iuGDyEwEAYjmk',
    `alice:${CI}`,
    'cretli-audit:SHA256:AuditAuditAuditAuditAuditAuditAuditAuditAAA',
  ]);
  assert.deepEqual(v1[1].options, FULL);
  assert.equal(snapshotBody(null), null);
  assert.deepEqual(grantsFromSnapshot({ schemaVersion: 1, status: 'unsupported', os: {} }), []);
});

test('grants: the same line in two files is one grant; another option variant is a second grant', () => {
  const s = structuredClone(base);
  const alice = s.authorizedKeys.accounts.find((a) => a.user === 'alice');
  alice.files[1] = { path: '/home/alice/.ssh/authorized_keys2', status: 'ok', keys: [structuredClone(alice.files[0].keys[1])] };
  assert.equal(grantsFromSnapshot(s).length, 3);
  alice.files[1].keys[0].options = { other: [] };
  assert.equal(grantsFromSnapshot(s).length, 4);
  alice.files[0].status = 'unreadable';
  assert.equal(grantsFromSnapshot(s).filter((g) => g.account === 'alice').length, 1, 'files that are not ok carry no grants');
});

test('options: normalized and order independent', () => {
  assert.deepEqual(normalizeOptions({ other: ['b', 'a', 'a'] }), { restrict: false, other: ['a', 'b'] });
  assert.equal(optionsKey({ other: ['b', 'a'], from: 'x' }), optionsKey({ from: 'x', other: ['a', 'b'], restrict: false }));
  assert.deepEqual(restrictionsLost(FULL, { other: [] }), ['command', 'from', 'restrict']);
  assert.deepEqual(restrictionsLost({ other: [] }, FULL), []);
});

test('classify: expected, new, restriction-lost and options-changed', () => {
  const expected = buildExpectedAccess({ baseline: grantsFromSnapshot(base) });
  assert.equal(classifyGrant({ account: 'alice', fingerprint: CI, options: FULL }, expected).status, 'expected');
  assert.equal(classifyGrant({ account: 'svc', fingerprint: CI, options: FULL }, expected).status, 'new');
  assert.deepEqual(classifyGrant({ account: 'alice', fingerprint: CI, options: { ...FULL, from: undefined } }, expected), { status: 'restriction-lost', lost: ['from'] });
  assert.equal(classifyGrant({ account: 'alice', fingerprint: CI, options: { ...FULL, from: '0.0.0.0/0' } }, expected).status, 'options-changed');
});

test('F1 regression: baseline + acknowledged variant, current without restrictions → restriction-lost', () => {
  const expected = buildExpectedAccess({
    baseline: [{ account: 'alice', fingerprint: CI, options: FULL }],
    acknowledged: [{ account: 'alice', fingerprint: CI, options: { ...FULL, other: ['no-pty'] } }],
  });
  assert.equal(expected.variants.get(`alice\u0000${CI}`).length, 2);
  assert.deepEqual(classifyGrant({ account: 'alice', fingerprint: CI, options: { other: [] } }, expected), {
    status: 'restriction-lost', lost: ['command', 'from', 'restrict'],
  });
  assert.deepEqual(classifyGrant({ account: 'alice', fingerprint: CI, options: { ...FULL, restrict: false, other: ['no-pty'] } }, expected), {
    status: 'restriction-lost', lost: ['restrict'],
  });
  assert.equal(classifyGrant({ account: 'alice', fingerprint: CI, options: { ...FULL, other: ['no-pty'] } }, expected).status, 'expected');
});

test('F1 regression: unrestricted baseline + restricted acknowledged variant', () => {
  const expected = buildExpectedAccess({
    baseline: [{ account: 'alice', fingerprint: CI, options: { other: [] } }],
    acknowledged: [{ account: 'alice', fingerprint: CI, options: { from: '203.0.113.0/24', other: [] } }],
  });
  assert.equal(classifyGrant({ account: 'alice', fingerprint: CI, options: { other: [] } }, expected).status, 'expected');
  assert.deepEqual(classifyGrant({ account: 'alice', fingerprint: CI, options: { command: 'x', other: [] } }, expected), {
    status: 'restriction-lost', lost: ['from'],
  });
  assert.equal(classifyGrant({ account: 'alice', fingerprint: CI, options: { from: '203.0.113.0/24', command: 'x', other: [] } }, expected).status, 'options-changed');
});

test('expected access: duplicates collapse and invalid entries are skipped', () => {
  const g = { account: 'alice', fingerprint: CI, options: FULL };
  const expected = buildExpectedAccess({ baseline: [g, g, null, { account: 1 }], acknowledged: [g] });
  assert.equal(expected.grants.length, 1);
  assert.deepEqual(buildExpectedAccess().grants, []);
});
