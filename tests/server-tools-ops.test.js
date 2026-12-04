import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { layout } from './projects-ssh-helpers.js';
import { createProjectStore } from '../lib/projects/store.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { SERVER_MCP_TOOLS } from '../lib/mcp/builtin/server-tools.js';

test('MCP permits proposals only, enforces agentOps and restart allow-list, marks status untrusted', async () => {
  const dirs = layout();
  try {
    const store = createProjectStore(dirs);
    store.create({ name: 'Test', slug: 'test', workspaceFolders: ['/workspace/test'], environments: [{ id: 'env', kind: 'staging', label: 'Stage', agentOps: 'off', hosts: [{ id: 'web', alias: 'web', hostname: 'example.com', port: 22 }] }] });
    setBuiltinMcpRuntimeDeps({ dataDir: dirs.dataDir, serverSnapshotStore: { latest: () => ({ snapshot: { ops: { installed: true, restartUnits: ['nginx.service'] } } }) }, serverCollector: {}, serverAgentAccessLog: { append() {} } });
    const session = { chatId: 'chat', workspaceFolder: '/workspace/test', harness: 'codex' };
    const byName = (name) => SERVER_MCP_TOOLS.find((tool) => tool.name === name);
    assert.ok(!SERVER_MCP_TOOLS.some((tool) => /server_op_(approve|policy|execute|passphrase)/.test(tool.name)));
    const args = { hostId: 'web', verb: 'restart', arg: 'nginx.service' };
    await assert.rejects(byName('server_op_propose').handler(args, { session }), { code: 'forbidden' });
    store.setEnvironmentAgentOps('env', 'propose');
    await assert.rejects(byName('server_op_propose').handler({ ...args, arg: 'other.service' }, { session }), { code: 'forbidden' });
    const proposed = await byName('server_op_propose').handler(args, { session }); assert.equal(proposed.structuredContent.state, 'pending');
    const status = await byName('server_op_status').handler({ operationId: proposed.structuredContent.operationId }, { session });
    assert.equal(status.structuredContent.untrusted, true); assert.match(status.structuredContent.text, /pending/);
    await assert.rejects(byName('server_op_propose').handler(args, { session: { ...session, workspaceFolder: '/other' } }), { code: 'forbidden' });
  } finally { dirs.cleanup(); }
});
