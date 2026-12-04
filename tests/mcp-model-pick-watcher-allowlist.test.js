/**
 * model_pick inside a Workspace Watcher cycle honours policy.allowedHarnesses:
 * a harness outside the allow-list is hard-excluded (the delegation guard would
 * refuse it with watcher_harness_denied), and the result says so.
 */
import './helpers/isolated-data-dir.js';
import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { addChat } from '../lib/persist/chats-legacy-store.js';
import { CATALOG_MCP_TOOLS } from '../lib/mcp/builtin/catalog-tools.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import {
  mutateWorkspaceWatcherRow,
  upsertWorkspaceWatcher,
} from '../lib/persist/workspace-watchers-persist.js';

setBuiltinMcpRuntimeDeps({ dataDir: ISOLATED_DATA_DIR });
const modelPick = CATALOG_MCP_TOOLS.find((tool) => tool.name === 'model_pick');

const workspace = path.join(ISOLATED_DATA_DIR, 'ws-allowlist');
fs.mkdirSync(workspace, { recursive: true });

const harnesses = [
  { id: 'claude', enabled: true, ready: true, can_delegate: true },
  { id: 'codex', enabled: true, ready: true, can_delegate: true },
];
const modelsFor = {
  claude: { favorites_configured: true, items: [{ id: 'claude-sonnet-5-5', label: 'Sonnet', favorite: true }] },
  codex: { favorites_configured: true, items: [{ id: 'gpt-5.5-codex', label: 'Codex', favorite: true }] },
};
const client = {
  listHarnessCatalog: async () => harnesses,
  listHarnessModels: async (input) => modelsFor[String(input?.harness || input || '')] || modelsFor.claude,
};

function newChat() {
  return addChat(crypto.randomUUID(), 'orch', null, workspace, 'mock', {
    agentTransport: 'claude',
    sdkMode: 'agent',
  });
}

function setCycle(chatId, allowedHarnesses) {
  upsertWorkspaceWatcher(workspace, {
    mode: 'autopilot',
    policy: { allowedHarnesses },
  }, { dataDir: ISOLATED_DATA_DIR });
  mutateWorkspaceWatcherRow(workspace, ({ row }) => ({
    policy: { ...row.policy, allowedHarnesses },
    activeCycle: { cycleId: 'allow-cycle', chatId, todoIds: [], phase: 'running', planOnly: false },
  }), { dataDir: ISOLATED_DATA_DIR });
}

async function pick(chatId, extra = {}) {
  return modelPick.handler(
    { role: 'implement', explore: false, shadow: false, count: 2, ...extra },
    { client, session: { chatId, workspaceFolder: workspace } },
  );
}

test('model_pick in a Watcher cycle hard-excludes harnesses outside allowedHarnesses', async () => {
  const chat = newChat();
  setCycle(chat.id, ['codex']);
  const res = await pick(chat.id);
  const sc = res.structuredContent;
  assert.ok(sc?.pick, JSON.stringify(sc));
  assert.equal(sc.pick.harness, 'codex');
  for (const row of sc.picks || []) assert.equal(row.harness, 'codex');
  assert.match(String(sc.pick.reason), /watcher allowedHarnesses=\[codex\] excluded=\[claude\]/);
  assert.deepEqual(sc.watcher_allowlist.allowed_harnesses, ['codex']);
  assert.deepEqual(sc.watcher_allowlist.excluded_harnesses, ['claude']);
  assert.equal(sc.watcher_allowlist.cycle_id, 'allow-cycle');
});

test('model_pick outside a Watcher cycle ignores the allow-list', async () => {
  const owner = newChat();
  setCycle(owner.id, ['codex']);
  const other = newChat();
  const res = await pick(other.id, { exclude_harness: 'codex' });
  const sc = res.structuredContent;
  assert.equal(sc?.pick?.harness, 'claude');
  assert.equal(sc.watcher_allowlist, undefined);
});

test('model_pick in a Watcher cycle with an empty allow-list is unrestricted', async () => {
  const chat = newChat();
  setCycle(chat.id, []);
  const res = await pick(chat.id, { exclude_harness: 'codex' });
  const sc = res.structuredContent;
  assert.equal(sc?.pick?.harness, 'claude');
  assert.equal(sc.watcher_allowlist, undefined);
});
