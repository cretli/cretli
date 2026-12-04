/**
 * SSH key REST routes: session required, integration tokens refused, the key
 * test runs through the injected service, and no MCP tool exposes it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-projects-ssh-api-'));
process.env.CURSOR_REMOTE_TEST_DATA_DIR = dataDir;
process.env.CRETLI_DATA_DIR = dataDir;
const auth = await import('../lib/auth.js');
const { createProjectStore } = await import('../lib/projects/store.js');
const { registerProjectsRoutes } = await import('../lib/routes/projects-routes.js');
const { createSshMatchService } = await import('../lib/projects/ssh-match.js');
const { CRETILI_MCP_TOOL_DEFS } = await import('../lib/mcp/mcp-builtin-tools.js');
const { fakeKey, fakeRunner, keygenListing, layout } = await import('./projects-ssh-helpers.js');

test('ssh key routes: auth, refresh, key test, host-key confirmation', async (t) => {
  const dirs = layout();
  t.after(() => { dirs.cleanup(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  auth.setPassword('projects-ssh-password-123');
  const session = auth.createSession();
  const headers = {
    cookie: `cr_session=${session}`,
    [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(session),
    'Content-Type': 'application/json',
  };
  const store = createProjectStore({ dataDir });
  const project = store.create({ name: 'Shop', environments: [{ kind: 'production', label: 'Prod', hosts: [{ id: 'web', alias: 'web', hostname: 'web.example.com', user: 'deploy' }] }] });
  const key = fakeKey(1, 'agent-key');
  const hostKey = fakeKey(2, '');
  const fake = fakeRunner((cmd, args) => {
    if (cmd === 'ssh-add') return { stdout: `${key.line}\n` };
    if (cmd === 'ssh-keygen' && args[0] === '-lf') return { stdout: keygenListing(args[1]) };
    if (cmd === 'ssh-keyscan') return { stdout: `web.example.com ${hostKey.publicKey}\n` };
    return {};
  });
  const ssh = createSshMatchService({ projectStore: store, homeDir: dirs.homeDir, dataDir, tmpRoot: dirs.tmpRoot, runner: fake.runner, instance: 'box' });
  const app = express();
  app.use(express.json());
  app.use(auth.requireAuth);
  app.use((req, _res, next) => { if (req.headers['x-test-limited']) req.mcpIntegration = {}; next(); });
  registerProjectsRoutes(app, { store, ssh });
  const server = await new Promise((resolve) => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function call(url, method = 'GET', body, customHeaders = headers) {
    const res = await fetch(base + url, { method, headers: customHeaders, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  const routes = [
    ['/api/projects/ssh/keys', 'GET'], ['/api/projects/ssh/keys/refresh', 'POST'], ['/api/projects/ssh/keys/x', 'PATCH'],
    ['/api/projects/hosts/web/key-candidates', 'GET'], ['/api/projects/hosts/web/key-test', 'POST'], ['/api/projects/hosts/web/host-key/confirm', 'POST'],
  ];
  for (const [url, method] of routes) {
    assert.equal((await call(url, method, method === 'GET' ? undefined : {}, { 'Content-Type': 'application/json' })).status, 401, `${method} ${url}`);
    assert.equal((await call(url, method, method === 'GET' ? undefined : {}, { ...headers, 'x-test-limited': '1' })).status, 403, `${method} ${url} integration`);
  }

  const refreshed = await call('/api/projects/ssh/keys/refresh', 'POST', {});
  assert.equal(refreshed.status, 200);
  assert.deepEqual(refreshed.body.keys.map((k) => [k.fingerprint, k.location.kind]), [[key.fingerprint, 'agent']]);
  const patched = await call(`/api/projects/ssh/keys/${encodeURIComponent(key.fingerprint)}`, 'PATCH', { kind: 'bitwarden', itemName: 'Deploy key' });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.key.location.kind, 'bitwarden');

  assert.deepEqual((await call('/api/projects/hosts/web/key-test', 'POST', { keyFingerprint: 'SHA256:unknown' })).body, { ok: false, error: 'sshKeyUnknown', field: 'target.keyFingerprint' });
  assert.equal((await call('/api/projects/hosts/nope/key-test', 'POST', { keyFingerprint: key.fingerprint })).status, 404);

  const unknown = await call('/api/projects/hosts/web/key-test', 'POST', { keyFingerprint: key.fingerprint });
  assert.deepEqual(unknown.body, { result: 'host-key-unknown', hop: 'target', endpoint: 'web.example.com:22', fingerprints: [hostKey.fingerprint] });
  assert.equal((await call('/api/projects/hosts/web/host-key/confirm', 'POST', { fingerprint: key.fingerprint })).status, 409);
  assert.equal((await call('/api/projects/hosts/web/host-key/confirm', 'POST', { fingerprint: hostKey.fingerprint })).status, 200);
  const matched = await call('/api/projects/hosts/web/key-test', 'POST', { keyFingerprint: key.fingerprint });
  assert.equal(matched.body.result, 'matched');
  const host = store.get(project.id).environments[0].hosts[0];
  assert.deepEqual(host.keyRefs, [key.fingerprint]);
  assert.deepEqual(host.hostKeyFingerprints, [hostKey.fingerprint]);
  assert.equal(host.keyMatches[0].fingerprint, key.fingerprint);

  const candidates = await call('/api/projects/hosts/web/key-candidates');
  assert.deepEqual(candidates.body.target, [key.fingerprint]);

  // The key test is a human action: no MCP tool can start it.
  const names = CRETILI_MCP_TOOL_DEFS.map((d) => String(d.name || ''));
  assert.ok(names.includes('project_show'), 'tool list loaded');
  assert.ok(!names.some((n) => /ssh|key[_-]?test|host[_-]?key/i.test(n)), names.filter((n) => /ssh|key/i.test(n)).join(','));
});
