import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { layout } from './projects-ssh-helpers.js';
import { registerServersRoutes } from '../lib/routes/servers-routes.js';

test('secret routes refuse remote HTTP, ignore spoofed proxy headers, clear secrets and do not log bodies', async () => {
  const dirs = layout(); const routes = new Map(); const logs = []; let approvals = 0;
  const app = { use() {}, get(url, handler) { routes.set(`GET ${url}`, handler); }, post(url, handler) { routes.set(`POST ${url}`, handler); }, put() {} };
  const original = console.log; const originalWarn = console.warn; console.log = (...args) => logs.push(args); console.warn = (...args) => logs.push(args);
  try {
    registerServersRoutes(app, { projectStore: { file: path.join(dirs.dataDir, 'projects.json'), list: () => [] },
      auditStore: {}, auditKey: {}, installer: {}, snapshotStore: {}, collector: {}, agentAccessLog: {}, opsKey: {},
      operations: { approve: async (_id, input) => { approvals++; return { state: 'done', input: { verb: input.verb } }; } } });
    async function request(remoteAddress, encrypted = false) {
      const req = { socket: { remoteAddress, encrypted }, headers: { 'x-forwarded-proto': 'https' }, params: { id: 'op' }, body: { passphrase: 'private-test-passphrase', verb: 'restart' } };
      const res = { statusCode: 200, status(n) { this.statusCode = n; return this; }, json(value) { this.value = value; } };
      routes.get('POST /api/servers/operations/:id/approve')(req, res); await new Promise(setImmediate);
      return { req, res };
    }
    const denied = await request('192.0.2.4'); assert.equal(denied.res.statusCode, 403); assert.equal(approvals, 0);
    const local = await request('127.0.0.1'); assert.equal(local.res.statusCode, 200); assert.equal(local.req.body.passphrase, '');
    const tls = await request('192.0.2.4', true); assert.equal(tls.res.statusCode, 200); assert.equal(approvals, 2);
    assert.ok(!JSON.stringify(logs).includes('private-test-passphrase'));
  } finally { console.log = original; console.warn = originalWarn; dirs.cleanup(); }
});
