import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { once } from 'node:events';
import express from 'express';
import { makeTempDir } from './helpers/temp-dir.js';
import * as auth from '../lib/auth.js';
import { desktopLockMiddleware, setDesktopLockProvider } from '../lib/desktop/agent-lock.js';
import { isSeparateOwnerDevice } from '../lib/desktop/remote-owner.js';
import { registerDecisionsRoutes } from '../lib/routes/decisions-routes.js';
import { registerUploadsRoutes } from '../lib/routes/uploads-routes.js';
import { requestDecision } from '../lib/decisions/decision-request.js';
import { closeDecisionStores, getDecision } from '../lib/decisions/decision-store.js';

test('During desktop control only the separate owner device can save a decision and screenshot', async t => {
  const workspaceFolder = makeTempDir('parallel-work-');
  const uploadsDir = makeTempDir('parallel-uploads-');
  auth.setPassword('test-owner-password');
  const session = auth.createSession();
  const headers = {
    cookie: 'cr_session=' + session,
    [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(session),
    'content-type': 'application/json',
  };
  const app = express();
  app.use(express.json());
  app.use(auth.requireAuth);
  app.use(desktopLockMiddleware(isSeparateOwnerDevice));
  registerDecisionsRoutes(app, { dataDir, getCurrentCwd: () => workspaceFolder });
  registerUploadsRoutes(app, { uploadsDir });
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    setDesktopLockProvider(null);
    await new Promise(resolve => server.close(resolve));
    await closeDecisionStores();
  });
  await once(server, 'listening');
  // Each request uses a new connection. Only the server-side socket identifies the device.
  let remote = false;
  server.on('connection', socket => {
    if (remote) Object.defineProperty(socket, 'remoteAddress', { value: '::ffff:100.123.45.67' });
  });
  const post = (path, body) => fetch('http://127.0.0.1:' + server.address().port + path, {
    method: 'POST', headers: { ...headers, connection: 'close' }, body: JSON.stringify(body),
  });
  const { decision } = await requestDecision(dataDir, {
    workspaceFolder, chatId: randomUUID(), idempotencyKey: 'parallel', title: 'Pick a draft',
    options: [{ id: 'a', label: 'Alpha', effect: 'Keep alpha' }, { id: 'b', label: 'Beta', effect: 'Keep beta' }],
    recommended: 'a', why: 'Alpha is shorter.',
  });
  const answer = () => post('/api/decisions/' + decision.id, { optionId: 'b', expectedRevision: decision.revision });
  const upload = () => post('/api/upload-screenshot', {
    base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  });
  const lock = { state: 'active', chatId: randomUUID(), consentId: randomUUID(), retryAfterMs: 1000 };
  setDesktopLockProvider(() => lock);
  assert.equal((await answer()).status, 423);
  assert.equal((await upload()).status, 423);
  assert.equal((await getDecision(dataDir, decision.id)).status, 'pending');
  assert.deepEqual(await readdir(uploadsDir), []);

  remote = true;
  assert.equal((await answer()).status, 200);
  assert.equal((await getDecision(dataDir, decision.id)).optionId, 'b');
  const result = await upload();
  const image = await result.json();
  assert.equal(result.status, 200, JSON.stringify(image));
  assert.deepEqual([image.width, image.height], [1, 1]);
  assert.equal((await readFile(image.path)).readUInt16BE(), 0xffd8);
  assert.equal((await answer()).status, 409);
});
