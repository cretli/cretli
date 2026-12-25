/**
 * Durable attachment deduplication of the companion API (`attachmentKey`) and the
 * revocation re-check right before a report or attachment is written.
 */
import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test, { beforeEach } from 'node:test';
import express from 'express';

const devices = await import('../lib/companion/companion-devices.js');
const routes = await import('../lib/routes/companion-routes.js');
const { loadSharp } = await import('../lib/load-sharp.js');
const { getTodo, listTodos } = await import('../lib/persist/todos-store.js');
const { todoAttachmentsDir } = await import('../lib/todo-attachments.js');

const sharp = await loadSharp();
const skip = sharp ? false : 'sharp is unavailable';

const png = async (red) => (await sharp({ create: { width: 2, height: 2, channels: 3, background: { r: red, g: 0, b: 0 } } }).png().toBuffer()).toString('base64');
const IMAGE = sharp ? await png(10) : '';
const OTHER_IMAGE = sharp ? await png(200) : '';
const KEY = 'upload-0001';

beforeEach(() => {
  devices.__resetCompanionStateForTest();
  routes.__resetCompanionRateLimitsForTest();
});

/** A fresh application over `home`; a second call on the same folder is a "restart". */
async function startApp(home, overrides = {}) {
  const app = express();
  app.use(express.json({ limit: '8mb' }));
  app.use((req, res, next) => {
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Bearer ')) return next();
    try {
      req.companionDevice = devices.verifyCompanionDeviceToken(auth.slice(7));
    } catch {
      return res.status(401).json({ ok: false });
    }
    return next();
  });
  routes.registerCompanionRoutes(app, {
    dataDir: ISOLATED_DATA_DIR,
    readSettings: () => ({ workspaces: [] }),
    resolveTodoHome: ({ workspaceId }) => ({ ok: true, workspaceId, homeFolder: home }),
    ...overrides,
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function call(base, method, url, token, body) {
  const response = await fetch(base + url, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, json: await response.json() };
}

/** Paired device, its app and one report to attach to. */
async function setup(overrides) {
  const home = fs.mkdtempSync(path.join(ISOLATED_DATA_DIR, 'key-'));
  const app = await startApp(home, overrides);
  const { code } = devices.createCompanionPairingCode();
  const { token, device } = devices.pairCompanionDevice({ code, name: 'Key phone' });
  const report = await call(app.base, 'POST', '/api/companion/reports', token, { workspaceId: 'ws-1', text: 'x' });
  assert.equal(report.status, 200, JSON.stringify(report.json));
  const todoId = report.json.todoId;
  const attach = (base, body) => call(base, 'POST', `/api/companion/reports/${todoId}/attachments`, token, body);
  const files = () => {
    const dir = todoAttachmentsDir(ISOLATED_DATA_DIR, todoId);
    return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  };
  const rows = async () => (await getTodo(ISOLATED_DATA_DIR, home, todoId)).attachments || [];
  return { home, app, token, device, todoId, attach, files, rows };
}

/** Holds every sharp load until two requests are waiting, so parallel uploads really overlap. */
function pairBarrier() {
  let waiting = null;
  return async () => {
    if (waiting) {
      const release = waiting;
      waiting = null;
      release();
    } else {
      await new Promise((resolve) => { waiting = resolve; });
    }
    return loadSharp();
  };
}

test('me advertises the attachment-key feature', async () => {
  const home = fs.mkdtempSync(path.join(ISOLATED_DATA_DIR, 'me-'));
  const app = await startApp(home);
  try {
    const { code } = devices.createCompanionPairingCode();
    const { token } = devices.pairCompanionDevice({ code, name: 'Me phone' });
    assert.deepEqual((await call(app.base, 'GET', '/api/companion/me', token)).json.features, ['attachment-key']);
  } finally {
    await app.close();
  }
});

test('a repeated upload returns the stored attachment, also after a restart', { skip }, async () => {
  const ctx = await setup();
  let app = ctx.app;
  try {
    const first = await ctx.attach(app.base, { base64: IMAGE, attachmentKey: KEY });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.json.replayed, false);
    const [row] = await ctx.rows();
    assert.equal(row.uploadKey, `${ctx.device.id}:${KEY}`);
    assert.equal(row.uploadSha256, createHash('sha256').update(Buffer.from(IMAGE, 'base64')).digest('hex'));

    // Lost response: the phone sends the same request again.
    const again = await ctx.attach(app.base, { base64: IMAGE, attachmentKey: KEY });
    assert.equal(again.status, 200);
    assert.equal(again.json.replayed, true);
    assert.deepEqual(again.json.attachments, first.json.attachments);

    await app.close();
    devices.__resetCompanionStateForTest();
    app = await startApp(ctx.home);
    const restarted = await ctx.attach(app.base, { base64: IMAGE, attachmentKey: KEY });
    assert.equal(restarted.status, 200);
    assert.equal(restarted.json.replayed, true);
    assert.deepEqual(restarted.json.attachments, first.json.attachments);
    assert.equal(ctx.files().length, 1);
    assert.equal((await ctx.rows()).length, 1);
  } finally {
    await app.close();
  }
});

test('parallel requests with one key leave one file', { skip }, async () => {
  const ctx = await setup({ loadSharpImpl: pairBarrier() });
  try {
    const body = { base64: IMAGE, attachmentKey: KEY };
    const results = await Promise.all([ctx.attach(ctx.app.base, body), ctx.attach(ctx.app.base, body)]);
    assert.deepEqual(results.map((r) => r.status), [200, 200], JSON.stringify(results));
    assert.deepEqual(results.map((r) => r.json.replayed).sort(), [false, true]);
    assert.deepEqual(results[0].json.attachments, results[1].json.attachments);
    assert.equal(ctx.files().length, 1);
    assert.equal((await ctx.rows()).length, 1);
  } finally {
    await ctx.app.close();
  }
});

test('parallel requests with one key and different content: one wins, one conflicts', { skip }, async () => {
  const ctx = await setup({ loadSharpImpl: pairBarrier() });
  try {
    const results = await Promise.all([IMAGE, OTHER_IMAGE].map((base64) => ctx.attach(ctx.app.base, { base64, attachmentKey: KEY })));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409], JSON.stringify(results));
    assert.equal(results.find((r) => r.status === 409).json.code, 'upload-key-conflict');
    assert.equal(ctx.files().length, 1);
    assert.equal((await ctx.rows()).length, 1);
  } finally {
    await ctx.app.close();
  }
});

test('a repeat succeeds on a full todo; a new key is refused', { skip }, async () => {
  const ctx = await setup();
  try {
    for (let i = 0; i < 10; i += 1) {
      const added = await ctx.attach(ctx.app.base, { base64: IMAGE, attachmentKey: `upload-full-${i}` });
      assert.equal(added.status, 200, JSON.stringify(added.json));
    }
    const repeat = await ctx.attach(ctx.app.base, { base64: IMAGE, attachmentKey: 'upload-full-9' });
    assert.equal(repeat.status, 200, JSON.stringify(repeat.json));
    assert.equal(repeat.json.replayed, true);
    assert.equal((await ctx.attach(ctx.app.base, { base64: IMAGE, attachmentKey: 'upload-full-10' })).status, 422);
    assert.equal(ctx.files().length, 10);
  } finally {
    await ctx.app.close();
  }
});

test('the same key with other content is a distinct 409', { skip }, async () => {
  const ctx = await setup();
  try {
    assert.equal((await ctx.attach(ctx.app.base, { base64: IMAGE, attachmentKey: KEY })).status, 200);
    const conflict = await ctx.attach(ctx.app.base, { base64: OTHER_IMAGE, attachmentKey: KEY });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.code, 'upload-key-conflict');
    assert.equal(ctx.files().length, 1);
  } finally {
    await ctx.app.close();
  }
});

test('without a key every request adds an image; a malformed key is rejected', { skip }, async () => {
  const ctx = await setup();
  try {
    for (let i = 0; i < 2; i += 1) {
      const added = await ctx.attach(ctx.app.base, { base64: IMAGE });
      assert.equal(added.status, 200);
      assert.equal('replayed' in added.json, false);
    }
    for (const attachmentKey of ['short', 'x'.repeat(121), 'has space here', '', 12345678]) {
      const bad = await ctx.attach(ctx.app.base, { base64: IMAGE, attachmentKey });
      assert.equal(bad.status, 400, String(attachmentKey));
      assert.equal(bad.json.code, 'VALIDATION');
    }
    assert.equal(ctx.files().length, 2);
    assert.equal((await ctx.rows()).some((row) => 'uploadKey' in row), false);
  } finally {
    await ctx.app.close();
  }
});

test('a device revoked while its upload is processed gets 401 and leaves no file', { skip }, async () => {
  let deviceId = '';
  let loads = 0;
  const ctx = await setup({
    loadSharpImpl: async () => {
      loads += 1;
      // First load is the header check, the second the processing right before the write.
      if (loads === 2) devices.revokeCompanionDevice(deviceId);
      return loadSharp();
    },
  });
  deviceId = ctx.device.id;
  try {
    const refused = await ctx.attach(ctx.app.base, { base64: IMAGE, attachmentKey: KEY });
    assert.equal(loads, 2);
    assert.equal(refused.status, 401, JSON.stringify(refused.json));
    assert.equal(ctx.files().length, 0);
    assert.equal((await ctx.rows()).length, 0);
  } finally {
    await ctx.app.close();
  }
});

test('a device revoked while its report is processed gets 401 and creates no todo', async () => {
  const home = fs.mkdtempSync(path.join(ISOLATED_DATA_DIR, 'revoked-'));
  let deviceId = '';
  const app = await startApp(home, {
    resolveTodoHome: ({ workspaceId }) => {
      devices.revokeCompanionDevice(deviceId);
      return { ok: true, workspaceId, homeFolder: home };
    },
  });
  try {
    const { code } = devices.createCompanionPairingCode();
    const paired = devices.pairCompanionDevice({ code, name: 'Gone phone' });
    deviceId = paired.device.id;
    const refused = await call(app.base, 'POST', '/api/companion/reports', paired.token, { workspaceId: 'ws-1', text: 'x' });
    assert.equal(refused.status, 401, JSON.stringify(refused.json));
    assert.equal((await listTodos(ISOLATED_DATA_DIR, home)).items.length, 0);
  } finally {
    await app.close();
  }
});
