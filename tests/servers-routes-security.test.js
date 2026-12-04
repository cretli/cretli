import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { registerServersRoutes } from '../lib/routes/servers-routes.js';
import { createSnapshotStore } from '../lib/servers/snapshot-store.js';
import { getSharedFindingsStore, createFindingsStore } from '../lib/servers/findings-store.js';
import { createServerAuditJob } from '../lib/servers/audit-job.js';
import { registerSettingsRoutes } from '../lib/routes/settings-routes.js';
import { loadSettings } from '../lib/persist/settings.js';
import { setPassword, createSession, getCsrfTokenForSessionToken, requireAuth, AUTH_CSRF_HEADER } from '../lib/auth.js';

const base = JSON.parse(fs.readFileSync(new URL('./fixtures/server-snapshots/base.json', import.meta.url), 'utf8'));
const grant = { account: 'svc', fingerprint: 'SHA256:new', options: { restrict: true, from: '192.0.2.0/24' } };
const finding = { id: 'finding1', key: 'grant-new:1', ruleId: 'grant-new', severity: 'high', title: '<img src=x>', details: { grant } };

test('security API: filter/counts, comparison values, real inventory, acknowledgement, shared job store and settings persistence', async (t) => {
  const dataDir = ISOLATED_DATA_DIR;
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const projectStore = { file: path.join(dataDir, 'projects.json'), list: () => [
    { id: 'p1', name: 'One', environments: [{ hosts: [{ id: 'web', alias: 'web', hostname: 'web.example' }] }] },
    { id: 'p2', name: 'Two', environments: [{ hosts: [{ id: 'other', alias: 'other', hostname: 'other.example' }] }] },
  ] };
  const snapshotStore = createSnapshotStore({ dataDir });
  const before = { at: '2026-11-20T00:00:00Z', snapshot: base };
  const after = structuredClone(before);
  after.at = '2026-11-21T00:00:00Z';
  after.snapshot.sshd.fields.passwordauthentication = 'yes';
  snapshotStore.save('web', before);
  snapshotStore.save('web', after);
  const inventory = base.authorizedKeys.accounts.flatMap((a) => a.files.flatMap((f) => f.keys || [])).map((k) => ({ fingerprint: k.fingerprint }));
  fs.writeFileSync(path.join(dataDir, 'ssh-keys.json'), JSON.stringify({ version: 1, keys: inventory }));
  const shared = getSharedFindingsStore({ dataDir });
  shared.recordBaseline('web', before);
  shared.applyFindings('web', [finding]);
  shared.applyFindings('other', [{ ...finding, id: 'other-finding', key: 'other' }]);
  const app = express();
  app.use(express.json());
  setPassword('servers-security-test-123');
  const token = createSession();
  const headers = { cookie: `cr_session=${token}`, [AUTH_CSRF_HEADER]: getCsrfTokenForSessionToken(token), 'Content-Type': 'application/json' };
  app.use(requireAuth);
  app.use((req, _res, next) => { if (req.headers['x-test-token']) req.widgetAccess = {}; next(); });
  let collectResult = 'timeout';
  const routes = registerServersRoutes(app, { projectStore, snapshotStore, collector: { collect: async () => ({ result: collectResult }) } });
  registerSettingsRoutes(app, { getLanHost: () => '', getConfiguredWorkspaceSelection: () => ({}), isSessionSyncEnabled: () => false });
  assert.equal(routes.findingsStore, shared);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function call(url, method = 'GET', body, requestHeaders = headers) {
    const res = await fetch(origin + url, { method, headers: requestHeaders, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json() };
  }
  assert.equal((await call('/api/servers/security', 'GET', undefined, {})).status, 401);
  assert.equal((await call('/api/servers/security', 'GET', undefined, { ...headers, 'x-test-token': '1' })).status, 403);
  const list = await call('/api/servers/security?projectId=p1');
  assert.equal(list.body.hosts.length, 1);
  assert.deepEqual(list.body.hosts[0].counts, { critical: 0, high: 1, medium: 0, info: 0 });
  assert.equal(list.body.hosts[0].lastAudit, '2026-11-21T00:00:00.000Z');
  assert.equal((await call('/api/servers/security')).body.hosts.length, 2);
  assert.equal((await call('/api/servers/security?projectId=absent')).body.hosts.length, 0);
  const details = (await call('/api/servers/hosts/web/security')).body;
  assert.ok(details.grants.length > 0);
  assert.ok(details.grants.every((g) => g.known), 'uses persisted fingerprint inventory');
  assert.ok(details.comparison.changes.some((c) => c.field === 'sshd.fields.passwordauthentication' && c.before === 'no' && c.after === 'yes'));
  assert.equal((await call('/api/servers/hosts/missing/security')).status, 404);
  assert.deepEqual((await call('/api/servers/hosts/other/security')).body.comparison.changes, []);
  fs.writeFileSync(path.join(dataDir, 'ssh-keys.json'), JSON.stringify({ version: 1, keys: [] }));
  assert.ok((await call('/api/servers/hosts/web/security')).body.grants.every((g) => !g.known));
  fs.writeFileSync(path.join(dataDir, 'ssh-keys.json'), JSON.stringify({ version: 1, keys: inventory }));
  const url = '/api/servers/hosts/web/findings/finding1/acknowledge';
  for (const note of [undefined, null, 12, '', '   ', 'x'.repeat(2001)]) {
    assert.equal((await call(url, 'POST', { note })).status, 400);
  }
  assert.equal((await call('/api/servers/hosts/other/findings/finding1/acknowledge', 'POST', { note: 'yes' })).status, 404);
  assert.equal((await call(url, 'POST', { note: 'accepted' }, { cookie: headers.cookie, 'Content-Type': 'application/json' })).status, 403);
  const expectedBefore = shared.expectedAccess('web').grants;
  assert.ok(!expectedBefore.some((g) => g.fingerprint === grant.fingerprint));
  const ack = await call(url, 'POST', { note: ' accepted ' });
  assert.equal(ack.status, 200);
  assert.equal(ack.body.finding.state, 'acknowledged');
  assert.equal(ack.body.finding.note, 'accepted');
  assert.ok(shared.expectedAccess('web').grants.some((g) => g.fingerprint === grant.fingerprint && g.options.from === grant.options.from));
  assert.equal((await call('/api/servers/security?projectId=p1')).body.hosts[0].counts.high, 0);

  // Production job fallback and route fallback use the same shared store.
  const job = createServerAuditJob({ dataDir, projectStore, snapshotStore, collector: { collect: async () => ({ result: 'jump-needs-audit-key' }) }, now: () => new Date('2026-11-29T00:00:00Z') });
  await job.run();
  const reopened = createFindingsStore({ dataDir });
  assert.equal(reopened.listByHost('web').find((f) => f.id === 'finding1').state, 'acknowledged');
  assert.ok(reopened.listByHost('web').some((f) => f.ruleId === 'jump-needs-audit-key'));
  assert.ok(reopened.listByHost('other').some((f) => f.id === 'other-finding'));
  assert.ok(reopened.expectedAccess('web').grants.some((g) => g.fingerprint === grant.fingerprint));

  assert.equal((await call('/api/servers/audit')).body.serverAudit.enabled, false);
  for (const enabled of [true, false]) {
    assert.equal((await call('/api/settings', 'PATCH', { serverAudit: { enabled } })).status, 200);
    assert.equal(loadSettings().serverAudit.enabled, enabled);
    assert.equal((await call('/api/servers/audit')).body.serverAudit.enabled, enabled);
  }
  assert.equal((await call('/api/settings', 'PATCH', { serverAudit: { enabled: 'yes' } })).status, 400);

  shared.applyFindings('web', [...shared.listByHost('web'), { id: 'ops-critical', key: 'ops-without-approval:op', ruleId: 'ops-without-approval', severity: 'critical', title: 'Operation without approval' }]);
  collectResult = 'host-key-changed';
  assert.equal((await call('/api/servers/hosts/web/refresh', 'POST', {})).status, 200);
  assert.ok(shared.listByHost('web').some((f) => f.ruleId === 'host-key-changed' && f.state === 'open'));
  collectResult = 'ok';
  assert.equal((await call('/api/servers/hosts/web/refresh', 'POST', {})).status, 200);
  assert.ok(shared.listByHost('web').some((f) => f.ruleId === 'password-authentication' && f.state === 'open'), 'manual refresh evaluates the stored snapshot');
  assert.equal(shared.listByHost('web').find((f) => f.id === 'ops-critical').state, 'open', 'snapshot refresh cannot resolve an ops approval alert');
  assert.ok(shared.expectedAccess('web').grants.some((g) => g.fingerprint === grant.fingerprint), 'manual evaluation preserves acknowledged access');
  const findingsFile = shared.file;
  fs.writeFileSync(findingsFile, '{corrupt');
  assert.equal((await call('/api/servers/hosts/web/security')).status, 503);
  assert.equal((await call(url, 'POST', { note: 'reviewed' })).status, 503);
  assert.equal(fs.readFileSync(findingsFile, 'utf8'), '{corrupt', 'storage failure never erases acknowledgements');
});
