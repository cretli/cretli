/**
 * REST CRUD for the project registry: auth, CSRF, validation errors.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-projects-api-'));
process.env.CURSOR_REMOTE_TEST_DATA_DIR = dataDir;
process.env.CRETLI_DATA_DIR = dataDir;
const auth = await import('../lib/auth.js');
const { createProjectStore } = await import('../lib/projects/store.js');
const { registerProjectsRoutes } = await import('../lib/routes/projects-routes.js');

test('projects API: 401 without a session, CRUD, 400 on bad data, 409 on bastion in use', async (t) => {
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  auth.setPassword('projects-password-123');
  const session = auth.createSession();
  const headers = {
    cookie: `cr_session=${session}`,
    [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(session),
    'Content-Type': 'application/json',
  };
  const store = createProjectStore({ dataDir });
  const app = express();
  app.use(express.json());
  app.use(auth.requireAuth);
  app.use((req, _res, next) => { if (req.headers['x-test-limited']) req.mcpIntegration = {}; next(); });
  registerProjectsRoutes(app, { store });
  const server = await new Promise((resolve) => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function call(url, method = 'GET', body, customHeaders = headers) {
    const res = await fetch(base + url, { method, headers: customHeaders, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    return { status: res.status, text, body: text ? JSON.parse(text) : null, headers: res.headers };
  }

  for (const [url, method] of [
    ['/api/projects', 'GET'], ['/api/projects', 'POST'], ['/api/projects/x', 'GET'],
    ['/api/projects/x', 'PATCH'], ['/api/projects/x', 'DELETE'],
  ]) {
    assert.equal((await call(url, method, method === 'GET' ? undefined : {}, { 'Content-Type': 'application/json' })).status, 401, `${method} ${url}`);
    assert.equal(auth.isPublicApiPath(url), false);
  }

  const input = {
    name: 'Shop',
    workspaceFolders: ['/srv/shop'],
    environments: [{
      kind: 'production',
      label: 'Prod',
      hosts: [{ id: 'bastion', alias: 'bastion', hostname: 'b.example.com' }, { id: 'app', alias: 'app', hostname: 'a.example.com', user: 'deploy', jumpHostId: 'bastion' }],
      access: [{ person: 'Ann', via: 'key', keyRef: 'ann-laptop', since: '2026-01-02' }],
    }],
  };

  // Mutations need the CSRF header; limited tokens are refused.
  assert.equal((await call('/api/projects', 'POST', input, { cookie: headers.cookie, 'Content-Type': 'application/json' })).status, 403);
  assert.equal((await call('/api/projects', 'GET', undefined, { ...headers, 'x-test-limited': 'yes' })).status, 403);

  const created = await call('/api/projects', 'POST', input);
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('cache-control'), 'no-store');
  const id = created.body.project.id;
  assert.equal(created.body.project.environments[0].hosts[0].port, 22);
  assert.equal(created.text.includes('instanceId'), false);

  const listed = await call('/api/projects');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.projects.length, 1);
  assert.equal((await call(`/api/projects/${id}`)).body.project.slug, 'shop');
  assert.equal((await call('/api/projects/missing')).status, 404);

  const patched = await call(`/api/projects/${id}`, 'PATCH', { name: 'Shop 2', notes: 'Hosted at Hetzner' });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.project.name, 'Shop 2');
  assert.equal(patched.body.project.environments[0].access[0].person, 'Ann');

  // Bad data: 400 with a field path and without echoing the rejected value.
  const badAlias = await call('/api/projects', 'POST', { ...input, name: 'Bad', environments: [{ kind: 'local', label: 'L', hosts: [{ alias: '-oProxyCommand=x', hostname: 'h' }] }] });
  assert.equal(badAlias.status, 400);
  assert.equal(badAlias.body.error, 'projectInvalid');
  assert.equal(badAlias.body.field, 'environments[0].hosts[0].alias');
  assert.equal(badAlias.text.includes('ProxyCommand'), false);

  const secret = await call(`/api/projects/${id}`, 'PATCH', { notes: `db ${'pass' + 'word'}=s3cr3t-value` });
  assert.equal(secret.status, 400);
  assert.equal(secret.body.error, 'projectSecretRejected');
  assert.equal(secret.text.includes('s3cr3t-value'), false);

  const unknownField = await call('/api/projects', 'POST', { ...input, name: 'X', sshPrivateKey: 'abc' });
  assert.equal(unknownField.status, 400);
  assert.equal((await call('/api/projects', 'POST', [])).status, 400);

  const unknownBastion = await call('/api/projects', 'POST', { name: 'Y', environments: [{ kind: 'local', label: 'L', hosts: [{ alias: 'y', hostname: 'y', jumpHostId: 'nope' }] }] });
  assert.equal(unknownBastion.status, 400);
  assert.equal(unknownBastion.body.error, 'projectBastionUnknown');

  const env = patched.body.project.environments[0];
  const inUse = await call(`/api/projects/${id}`, 'PATCH', { environments: [{ ...env, hosts: [env.hosts[1]] }] });
  assert.equal(inUse.status, 409);
  assert.equal(inUse.body.error, 'projectBastionInUse');

  assert.equal((await call(`/api/projects/${id}`, 'DELETE')).status, 200);
  assert.equal((await call(`/api/projects/${id}`, 'DELETE')).status, 404);
  assert.equal((await call(`/api/projects/${id}`, 'PATCH', { name: 'Z' })).status, 404);
  assert.deepEqual((await call('/api/projects')).body.projects, []);
});
