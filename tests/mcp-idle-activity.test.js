import { removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createMcpServer } from '../lib/mcp/mcp-service.js';
import {
  callTool, disposeAllConnections, disposeSessionConnections, listTools,
  mcpConnectionKey, snapshotPoolEntries, sweepIdleConnections,
} from '../lib/mcp/mcp-runtime.js';
import { getMcpToolCatalogByKey, listMcpStatuses } from '../lib/mcp/mcp-status.js';
import { normalizeMcpServers } from '../lib/mcp/mcp-config.js';
import { loadMcpDocument } from '../lib/persist/mcp-persist.js';

const fixture = fileURLToPath(new URL('./helpers/mcp-fixture-server.js', import.meta.url));
const created = await createMcpServer({
  name: 'Activity', enabled: true, harnesses: ['openrouter'], transport: 'stdio',
  connection: { command: process.execPath, args: [fixture] },
}, 0);
const server = normalizeMcpServers(loadMcpDocument().servers).find(row => row.id === created.server.id);
const ctx = sessionId => ({ harness: 'openrouter', sessionId, mode: 'agent', revision: created.revision });

after(async () => {
  await disposeAllConnections();
  removeIsolatedDataDir();
});

for (const method of ['listTools', 'callTool']) {
  test('idle sweep protects ' + method + ' and counts idle time from completion', async t => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const original = Client.prototype[method];
    t.mock.method(Client.prototype, method, async function (...args) {
      entered.resolve();
      await release.promise;
      return original.apply(this, args);
    });
    const context = ctx(method);
    const pending = method === 'listTools' ? listTools(context, server) : callTool(context, server, 'ping_read', {});
    await Promise.race([entered.promise, pending.then(() => assert.fail('SDK method not reached'))]);
    try {
      assert.equal(snapshotPoolEntries()[0].activeCalls, 1);
      assert.equal(await sweepIdleConnections(Date.now() + 120000, 60000), 0);
    } finally {
      release.resolve();
    }
    const result = await pending;
    assert.ok(method === 'listTools' ? result.length : result.ok);
    const [entry] = snapshotPoolEntries();
    assert.equal(entry.activeCalls, 0);
    assert.equal(await sweepIdleConnections(entry.lastUsedAt + 59999, 60000), 0);
    assert.equal(await sweepIdleConnections(entry.lastUsedAt + 60000, 60000), 1);
  });
}

test('teardown releases session catalogs and statuses without affecting peers or cached discovery', async () => {
  const local = { id: 'builtin-cretli', kind: 'builtin-cretli' };
  const first = ctx('room');
  const second = ctx('room-2');
  for (const context of [first, second]) await listTools(context, local);
  await disposeSessionConnections(first.sessionId);
  assert.equal(listMcpStatuses(first).length, 0);
  assert.equal(getMcpToolCatalogByKey(mcpConnectionKey(first, local)).tools.length, 0);
  assert.ok(listMcpStatuses(second).length);
  assert.ok(getMcpToolCatalogByKey(mcpConnectionKey(second, local)).tools.length);
  assert.ok(getMcpToolCatalogByKey(local.id).tools.length);
  await listTools(first, server);
  await disposeSessionConnections(first.sessionId);
  await listTools(second, server);
  assert.equal(snapshotPoolEntries().length, 0);
});

test('sweep rechecks an entry replaced while the preceding client closes', async t => {
  const first = ctx('old');
  const second = ctx('replaced');
  for (const context of [first, second]) assert.ok((await callTool(context, server, 'ping_read', {})).ok);
  const close = Client.prototype.close;
  t.mock.method(Client.prototype, 'close', async function () {
    await disposeSessionConnections(second.sessionId);
    assert.ok((await callTool(second, server, 'ping_read', {})).ok);
    return close.call(this);
  }, { times: 1 });
  assert.equal(await sweepIdleConnections(Date.now() + 120000, 60000), 1);
  assert.deepEqual(snapshotPoolEntries().map(entry => entry.sessionId), [second.sessionId]);
  await disposeSessionConnections(second.sessionId);
});
