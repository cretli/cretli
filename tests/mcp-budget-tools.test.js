import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ANTIGRAVITY_MCP_TOOL_BUDGET_BYTES,
  BUILTIN_TOOL_PREFIX,
  MCP_CALL_TOOL_NAME,
  MCP_SEARCH_TOOL_NAME,
  applyMcpToolBudget,
  measureToolSchemaBytes,
  resolveMcpCatalogToolName,
  searchMcpCatalog,
} from '../lib/mcp/mcp-budget-tools.js';
import { listCretliMcpToolDefs } from '../lib/mcp/mcp-builtin-tools.js';
import { createMcpHandler } from '../scripts/cretli-mcp.js';

function makeTool(name, descLen = 120, extraProps = 3) {
  const properties = {};
  for (let i = 0; i < extraProps; i += 1) {
    properties[`arg_${i}`] = {
      type: 'string',
      description: `Detailed parameter description ${i} `.repeat(3),
    };
  }
  return {
    name,
    description: `Tool ${name}: ` + 'x'.repeat(descLen),
    inputSchema: { type: 'object', properties, required: ['arg_0'] },
  };
}

test('applyMcpToolBudget leaves catalog untouched when already under budget', () => {
  const tools = [
    makeTool(`${BUILTIN_TOOL_PREFIX}todo_list`, 40, 1),
    makeTool(`${BUILTIN_TOOL_PREFIX}billing_list`, 40, 1),
  ];
  const res = applyMcpToolBudget(tools, 20000);
  assert.equal(res.omittedCount, 0);
  assert.deepEqual(res.tools, tools);
});

test('applyMcpToolBudget prioritizes core Cretli tools and external MCP tools under budget', () => {
  const tools = [
    makeTool(`${BUILTIN_TOOL_PREFIX}billing_create`, 300, 10),
    makeTool(`${BUILTIN_TOOL_PREFIX}initiative_create`, 300, 10),
    makeTool(`${BUILTIN_TOOL_PREFIX}todo_create`, 300, 5),
    makeTool(`${BUILTIN_TOOL_PREFIX}delegation_start`, 300, 5),
    makeTool('mcp__cretli_external01__github_search', 200, 3),
    makeTool(`${BUILTIN_TOOL_PREFIX}keepalive_config`, 300, 10),
  ];
  const res = applyMcpToolBudget(tools, 2600);
  assert.ok(res.totalBytes <= 2600, `expected totalBytes <= 2600, got ${res.totalBytes}`);
  assert.ok(res.omittedCount > 0);
  const names = res.tools.map((t) => t.name);
  assert.ok(names.includes(`${BUILTIN_TOOL_PREFIX}todo_create`));
  assert.ok(names.includes(`${BUILTIN_TOOL_PREFIX}delegation_start`));
  assert.ok(names.includes('mcp__cretli_external01__github_search'));
  assert.ok(names.includes(MCP_SEARCH_TOOL_NAME));
  assert.ok(names.includes(MCP_CALL_TOOL_NAME));
  // Parameter names and required fields are preserved even when descriptions are compacted.
  const todoCreate = res.tools.find((t) => t.name === `${BUILTIN_TOOL_PREFIX}todo_create`);
  assert.deepEqual(todoCreate.inputSchema.required, ['arg_0']);
  assert.ok(todoCreate.inputSchema.properties.arg_0);
});

test('applyMcpToolBudget keeps all critical Cretli tools directly exposed on real builtin catalog', () => {
  const rawBuiltin = listCretliMcpToolDefs().map((tool) => ({
    ...tool,
    name: `${BUILTIN_TOOL_PREFIX}${tool.name}`,
  }));
  const res = applyMcpToolBudget(rawBuiltin, ANTIGRAVITY_MCP_TOOL_BUDGET_BYTES);
  const measured = res.tools.reduce((sum, tool) => sum + measureToolSchemaBytes(tool), 0);
  assert.ok(measured <= ANTIGRAVITY_MCP_TOOL_BUDGET_BYTES, `measured ${measured} > ${ANTIGRAVITY_MCP_TOOL_BUDGET_BYTES}`);
  assert.ok(res.omittedCount > 0);
  const names = new Set(res.tools.map((t) => t.name));
  for (const required of [
    'todo_create',
    'todo_list',
    'todo_show',
    'todo_update',
    'delegation_start',
    'model_pick',
    'browser_open',
    'browser_input',
    'browser_screenshot',
    'watcher_report',
    'watcher_update',
    'wmem_add',
    'workflow_update',
    'chat_event',
    'decision_request',
  ]) {
    assert.ok(names.has(`${BUILTIN_TOOL_PREFIX}${required}`), `expected ${required} to be directly exposed`);
  }
  assert.ok(names.has(MCP_SEARCH_TOOL_NAME));
  assert.ok(names.has(MCP_CALL_TOOL_NAME));
});

test('searchMcpCatalog and resolveMcpCatalogToolName handle exact, short, suffix and ambiguous names', () => {
  const catalog = [
    makeTool(`${BUILTIN_TOOL_PREFIX}billing_list`, 60, 2),
    makeTool('mcp__cretli_srv1__search_notes', 60, 2),
    makeTool('mcp__cretli_srv2__search_notes', 60, 2),
    makeTool('mcp__cretli_srv1__read_note', 60, 2),
  ];

  const found = searchMcpCatalog(catalog, { query: 'billing' });
  assert.equal(found.matched, 1);
  assert.equal(found.tools[0].name, `${BUILTIN_TOOL_PREFIX}billing_list`);
  assert.ok(found.tools[0].inputSchema.properties.arg_0.description);

  assert.deepEqual(resolveMcpCatalogToolName(catalog, `${BUILTIN_TOOL_PREFIX}billing_list`), {
    ok: true,
    name: `${BUILTIN_TOOL_PREFIX}billing_list`,
  });
  assert.deepEqual(resolveMcpCatalogToolName(catalog, 'billing_list'), {
    ok: true,
    name: `${BUILTIN_TOOL_PREFIX}billing_list`,
  });
  assert.deepEqual(resolveMcpCatalogToolName(catalog, 'read_note'), {
    ok: true,
    name: 'mcp__cretli_srv1__read_note',
  });
  const ambiguous = resolveMcpCatalogToolName(catalog, 'search_notes');
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.error, /Ambiguous/);
  const recursive = resolveMcpCatalogToolName(catalog, MCP_CALL_TOOL_NAME);
  assert.equal(recursive.ok, false);
});

test('createMcpHandler budgets tools/list and proxies omitted tools via cretli_mcp_search and cretli_mcp_call', async () => {
  const catalog = [
    makeTool(`${BUILTIN_TOOL_PREFIX}todo_list`, 250, 5),
    makeTool(`${BUILTIN_TOOL_PREFIX}billing_create`, 400, 12),
    makeTool('mcp__cretli_obs__vault_search', 400, 12),
  ];
  const calls = [];
  const client = {
    async listBridgeTools() { return catalog; },
    async callBridgeTool(name, args) {
      calls.push({ name, args });
      return { content: [{ type: 'text', text: `called:${name}:${JSON.stringify(args)}` }], isError: false };
    },
  };
  const handle = createMcpHandler(client, { toolBudgetBytes: 1800 });

  const listRes = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const listedNames = listRes.result.tools.map((t) => t.name);
  assert.ok(listedNames.includes(`${BUILTIN_TOOL_PREFIX}todo_list`));
  assert.ok(listedNames.includes(MCP_SEARCH_TOOL_NAME));
  assert.ok(listedNames.includes(MCP_CALL_TOOL_NAME));
  assert.ok(!listedNames.includes(`${BUILTIN_TOOL_PREFIX}billing_create`));

  const searchRes = await handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: MCP_SEARCH_TOOL_NAME, arguments: { query: 'billing_create' } },
  });
  const parsedSearch = JSON.parse(searchRes.result.content[0].text);
  assert.equal(parsedSearch.matched, 1);
  assert.equal(parsedSearch.tools[0].name, `${BUILTIN_TOOL_PREFIX}billing_create`);

  const callRes = await handle({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: MCP_CALL_TOOL_NAME, arguments: { name: 'billing_create', arguments: { arg_0: 'ok' } } },
  });
  assert.equal(callRes.result.isError, false);
  assert.deepEqual(calls, [{ name: `${BUILTIN_TOOL_PREFIX}billing_create`, args: { arg_0: 'ok' } }]);
});
