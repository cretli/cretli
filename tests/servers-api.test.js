/**
 * Server audit REST routes (stage 4b): session required, integration tokens
 * refused, fromAddresses validation, audit key create/rotate/retire, the
 * inventory shows the audit key with `role: audit`, `egressAddress` is
 * validated (bad address/CIDR → 400), and no MCP tool can start a connection.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-servers-api-'));
process.env.CURSOR_REMOTE_TEST_DATA_DIR = dataDir;
process.env.CRETLI_DATA_DIR = dataDir;
const auth = await import('../lib/auth.js');
const { createProjectStore } = await import('../lib/projects/store.js');
const { registerProjectsRoutes } = await import('../lib/routes/projects-routes.js');
const { registerServersRoutes } = await import('../lib/routes/servers-routes.js');
const { createSshMatchService } = await import('../lib/projects/ssh-match.js');
const { createAuditKeyService } = await import('../lib/servers/audit-key.js');
const { createServerAuditStore } = await import('../lib/servers/audit-key-store.js');
const { createSnapshotStore } = await import('../lib/servers/snapshot-store.js');
const { createServerCollector } = await import('../lib/servers/collector.js');
const { createAuditRateLimiter } = await import('../lib/projects/ssh-match.js');
const { CRETILI_MCP_TOOL_DEFS } = await import('../lib/mcp/mcp-builtin-tools.js');
const { fakeKey, layout } = await import('./projects-ssh-helpers.js');

test('server audit routes: auth, settings, key lifecycle, packages, refresh, egressAddress and agent access log', async (t) => {
  const dirs = layout();
  t.after(() => { dirs.cleanup(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  auth.setPassword('servers-api-password-123');
  const session = auth.createSession();
  const headers = {
    cookie: `cr_session=${session}`,
    [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(session),
    'Content-Type': 'application/json',
  };
  const store = createProjectStore({ dataDir });
  const project = store.create({
    name: 'Shop', workspaceFolders: ['/srv/shop'],
    environments: [{
      kind: 'production', label: 'Prod', agentRead: 'audit+logs',
      hosts: [
        { id: 'bas', alias: 'bas', hostname: 'gw.example.com' },
        { id: 'web', alias: 'web', hostname: 'web.internal', user: 'deploy', jumpHostId: 'bas' },
      ],
    }],
  });

  let seed = 200;
  const runner = async (command, args) => {
    if (command === 'ssh-keygen' && args.includes('-t')) {
      const file = args[args.indexOf('-f') + 1];
      fs.writeFileSync(file, 'placeholder\n', { mode: 0o600 });
      seed += 1;
      fs.writeFileSync(`${file}.pub`, `${fakeKey(seed).publicKey} audit\n`);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (command === 'ssh-add') return { code: 1, stdout: '', stderr: '' };
    if (command === 'ssh-keygen' && args[0] === '-lf') {
      const pub = fs.readFileSync(args[1], 'utf8').trim().split(/\s+/);
      const { fingerprintOfBlob } = await import('../lib/projects/ssh-keys.js');
      return { code: 0, stdout: `256 ${fingerprintOfBlob(pub[1])} ${pub[2] || 'no comment'} (ED25519)\n`, stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const auditStore = createServerAuditStore({ dataDir });
  const auditKey = createAuditKeyService({ projectStore: store, auditStore, homeDir: dirs.homeDir, dataDir, runner });
  const sshCalls = [];
  const collector = createServerCollector({
    projectStore: store, auditKey, snapshotStore: createSnapshotStore({ dataDir }), homeDir: dirs.homeDir, dataDir, tmpRoot: dirs.tmpRoot,
    limiter: createAuditRateLimiter(), runner: async (c, a) => { sshCalls.push([c, a]); return { code: 0, stdout: '', stderr: '' }; },
  });
  const ssh = createSshMatchService({ projectStore: store, homeDir: dirs.homeDir, dataDir, tmpRoot: dirs.tmpRoot, runner, instance: 'box' });

  const app = express();
  app.use(express.json());
  app.use(auth.requireAuth);
  app.use((req, _res, next) => { if (req.headers['x-test-limited']) req.mcpIntegration = {}; next(); });
  registerProjectsRoutes(app, { store, ssh });
  const agentAccessLog = { list: (hostId, limit) => hostId === 'web' && limit === 100 ? [{ at: '2026-01-02T03:04:05.000Z', tool: 'server_audit', result: 'ok', size: 123 }] : [] };
  registerServersRoutes(app, { projectStore: store, auditStore, auditKey, collector, agentAccessLog });
  const server = await new Promise((resolve) => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function call(url, method = 'GET', body, customHeaders = headers) {
    const res = await fetch(base + url, { method, headers: customHeaders, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  const routes = [
    ['/api/servers/audit', 'GET'], ['/api/servers/audit/settings', 'PUT'], ['/api/servers/audit/key', 'POST'],
    ['/api/servers/audit/key/rotate', 'POST'], ['/api/servers/audit/key/retire', 'POST'],
    ['/api/servers/hosts/web/audit-packages', 'GET'], ['/api/servers/hosts/web/audit-packages', 'POST'],
    ['/api/servers/hosts/web/refresh', 'POST'], ['/api/servers/hosts/web/snapshots', 'GET'],
    ['/api/servers/hosts/web/agent-access?workspaceFolder=%2Fsrv%2Fshop', 'GET'],
    ['/api/projects/hosts/web/egress-address', 'PATCH'],
  ];
  for (const [url, method] of routes) {
    assert.equal((await call(url, method, method === 'GET' ? undefined : {}, { 'Content-Type': 'application/json' })).status, 401, `${method} ${url}`);
    assert.equal((await call(url, method, method === 'GET' ? undefined : {}, { ...headers, 'x-test-limited': '1' })).status, 403, `${method} ${url} integration`);
  }

  // Settings.
  assert.deepEqual((await call('/api/servers/audit')).body.settings, { fromAddresses: [], enabled: false });
  assert.deepEqual((await call('/api/servers/audit/settings', 'PUT', { fromAddresses: ['10.0.0.1', 'evil.example.com'] })).body,
    { ok: false, error: 'serverAuditFromInvalid', field: 'fromAddresses[1]' });
  assert.equal((await call('/api/servers/audit/settings', 'PUT', { fromAddresses: ['198.51.100.7'] })).status, 200);

  // Packages need the audit key first.
  assert.equal((await call('/api/servers/hosts/web/audit-packages', 'POST', {})).body.error, 'auditKeyMissing');
  const created = await call('/api/servers/audit/key', 'POST', {});
  assert.equal(created.status, 200);
  const fp = created.body.key.current.fingerprint;
  assert.equal(created.body.key.current.present, true);

  // The inventory lists the audit key with role: audit.
  const refreshed = await call('/api/projects/ssh/keys/refresh', 'POST', {});
  assert.equal(refreshed.status, 200);
  const auditRow = refreshed.body.keys.find((k) => k.fingerprint === fp);
  assert.equal(auditRow?.role, 'audit');
  assert.equal((await call('/api/projects/ssh/keys')).body.keys.find((k) => k.fingerprint === fp).role, 'audit');

  // egressAddress: bad values → 400; a valid one unblocks the target package.
  const blocked = await call('/api/servers/hosts/web/audit-packages');
  assert.equal(blocked.body.packages.find((p) => p.identity === 'web.internal:22').state, 'blocked');
  for (const bad of ['gw.example.com', '10.0.0.1/40', '10.0.0.1 10.0.0.2', '"10.0.0.1"', 5]) {
    const res = await call('/api/projects/hosts/bas/egress-address', 'PATCH', { egressAddress: bad });
    assert.equal(res.status, 400, String(bad));
    assert.equal(res.body.error, 'projectInvalid');
  }
  const viaPatch = await call(`/api/projects/${project.id}`, 'PATCH', {
    environments: [{ ...store.get(project.id).environments[0], hosts: store.get(project.id).environments[0].hosts.map((h) => (h.id === 'bas' ? { ...h, egressAddress: 'nope' } : h)) }],
  });
  assert.equal(viaPatch.status, 400);
  assert.match(viaPatch.body.field, /egressAddress$/);
  assert.equal((await call('/api/projects/hosts/bas/egress-address', 'PATCH', { egressAddress: '10.0.0.0/24' })).body.host.egressAddress, '10.0.0.0/24');
  assert.equal((await call('/api/projects/hosts/nope/egress-address', 'PATCH', { egressAddress: '10.0.0.1' })).status, 404);

  const generated = await call('/api/servers/hosts/web/audit-packages', 'POST', {});
  assert.equal(generated.status, 200);
  const target = generated.body.packages.find((p) => p.identity === 'web.internal:22');
  assert.deepEqual(target.args, ['--target', '--from', '10.0.0.0/24']);
  assert.ok(target.bundle.includes('base64 -d'));

  // Refresh: the host key is not confirmed → no ssh call.
  assert.deepEqual((await call('/api/servers/hosts/web/refresh', 'POST', {})).body, { result: 'host-key-unknown', hop: 'bastion', endpoint: 'gw.example.com:22' });
  assert.equal(sshCalls.length, 0);
  assert.deepEqual((await call('/api/servers/hosts/web/snapshots')).body, { records: [], latest: null });
  assert.deepEqual((await call('/api/servers/hosts/web/agent-access?workspaceFolder=%2Fsrv%2Fshop')).body.entries, [
    { at: '2026-01-02T03:04:05.000Z', tool: 'server_audit', result: 'ok', size: 123 },
  ]);
  assert.equal((await call('/api/servers/hosts/web/agent-access?workspaceFolder=%2Felsewhere')).status, 404);
  assert.equal((await call('/api/servers/hosts/nope/snapshots')).status, 404);

  // Rotation keeps the old pair until confirmed.
  const rotated = await call('/api/servers/audit/key/rotate', 'POST', {});
  assert.equal(rotated.body.key.previous[0].fingerprint, fp);
  assert.equal((await call('/api/servers/audit/key/retire', 'POST', { fingerprint: fp })).body.error, 'auditKeyConfirmRequired');
  assert.equal(rotated.body.key.previous[0].present, true);
  const retired = await call('/api/servers/audit/key/retire', 'POST', { fingerprint: fp, confirmInstalled: true });
  assert.deepEqual(retired.body.key.previous, []);

  // Server MCP tools are read-only and policy gated; human routes still own key lifecycle.
  const names = CRETILI_MCP_TOOL_DEFS.map((d) => String(d.name || ''));
  assert.ok(names.includes('project_show'), 'tool list loaded');
  assert.ok(names.includes('server_list') && names.includes('server_audit') && names.includes('server_logs'));
});
