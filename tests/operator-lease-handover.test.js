// Lease handover between the internal operator and the external MCP operator
// (emergency mode, docs/mcp/OPERATOR-PLAYBOOK.md "Operating modes").
import { ISOLATED_DATA_DIR, removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  OPERATOR_LEASE_TTL_MS,
  acquireOperatorLease,
  assertOperatorLease,
  releaseOperatorLease,
} from '../lib/persist/operator-journal-persist.js';
import {
  EXTERNAL_OPERATOR_TOOLS,
  INTERNAL_OPERATOR_CLIENT_ID,
  callExternalOperatorTool,
  runOperatorToolAsInternal,
} from '../lib/mcp/mcp-external-operator-tools.js';

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-lease-handover-ws-'));
const internal = { workspaceFolder: workspace, sessionId: INTERNAL_OPERATOR_CLIENT_ID, clientId: INTERNAL_OPERATOR_CLIENT_ID, clientName: 'internal operator' };
const external = { workspaceFolder: workspace, sessionId: 'external-session', clientId: 'external-client', clientName: 'external operator' };

after(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
  removeIsolatedDataDir();
});

test('journal level: external takes over an expired or live internal lease, internal resumes after release or expiry', () => {
  const options = { dataDir: ISOLATED_DATA_DIR, now: Date.parse('2026-12-06T10:00:00.000Z') };
  const later = (ms) => ({ ...options, now: options.now + ms });
  try {
    // Daily work: the internal operator holds the lease while it acts.
    assert.equal(assertOperatorLease(internal, options).session_id, INTERNAL_OPERATOR_CLIENT_ID);
    // A plain external handoff does not steal it ...
    assert.equal(acquireOperatorLease(external, {}, options).conflict, true);
    // ... but an internal lease that expired (internal run died) is taken without takeover.
    const expired = acquireOperatorLease(external, {}, later(OPERATOR_LEASE_TTL_MS + 1_000));
    assert.equal(expired.ok, true);
    assert.equal(expired.takeover, false);
    assert.equal(expired.lease.session_id, 'external-session');
    // The internal operator cannot act while the external one holds the lease.
    assert.throws(() => assertOperatorLease(internal, later(OPERATOR_LEASE_TTL_MS + 2_000)), (error) => error.code === 'OPERATOR_LEASE_REQUIRED');
    // A late internal release never drops the external lease.
    const foreign = releaseOperatorLease(internal, options);
    assert.equal(foreign.released, false);
    assert.equal(foreign.lease.session_id, 'external-session');
    // End of the emergency: explicit release lets the internal operator act at once.
    assert.equal(releaseOperatorLease(external, options).released, true);
    assert.equal(assertOperatorLease(internal, later(OPERATOR_LEASE_TTL_MS + 3_000)).session_id, INTERNAL_OPERATOR_CLIENT_ID);
    // Live internal lease: the explicit takeover is the emergency override.
    const forced = acquireOperatorLease(external, { takeover: true }, later(OPERATOR_LEASE_TTL_MS + 4_000));
    assert.equal(forced.takeover, true);
    // Without a release the internal operator resumes once the external lease expires.
    assert.equal(assertOperatorLease(internal, later(2 * OPERATOR_LEASE_TTL_MS + 5_000)).session_id, INTERNAL_OPERATOR_CLIENT_ID);
    // Releasing with nothing held is a no-op.
    assert.equal(releaseOperatorLease(external, options).released, false);
  } finally {
    releaseOperatorLease(internal, options);
  }
});

test('tool level: internal operator_act path and external operator_handoff takeover / release', async () => {
  const client = { id: 'external-client', name: 'external operator', sessionId: 'external-session', workspaceFolder: workspace, mode: 'operator' };
  const call = (name, args = {}) => callExternalOperatorTool(/** @type {any} */ (client), name, args);
  // A lease-gated tool with an unknown todo: NOT_FOUND proves the lease gate passed.
  const internalReserve = () => runOperatorToolAsInternal(workspace, 'operator_todo_reserve', { todo_id: 'missing-todo' });

  await assert.rejects(internalReserve(), (error) => /** @type {any} */ (error).code !== 'OPERATOR_LEASE_REQUIRED');

  const blocked = await call('operator_handoff');
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /OPERATOR_LEASE_HELD.*internal operator/);

  const takeover = await call('operator_handoff', { takeover: true });
  assert.notEqual(takeover.isError, true, takeover.content[0].text);
  await assert.rejects(internalReserve(), (error) => /** @type {any} */ (error).code === 'OPERATOR_LEASE_REQUIRED');

  const released = await call('operator_handoff', { release: true });
  assert.notEqual(released.isError, true, released.content[0].text);
  assert.equal(JSON.parse(released.content[0].text).released, true);
  await assert.rejects(internalReserve(), (error) => /** @type {any} */ (error).code !== 'OPERATOR_LEASE_REQUIRED');

  // Release by the external session now finds the internal lease and leaves it alone.
  const noop = JSON.parse((await call('operator_handoff', { release: true })).content[0].text);
  assert.equal(noop.released, false);
  assert.equal(noop.lease.session_id, INTERNAL_OPERATOR_CLIENT_ID);
});

test('operator_handoff declares the release flag', () => {
  const tool = EXTERNAL_OPERATOR_TOOLS.find((row) => row.name === 'operator_handoff');
  assert.equal(tool?.inputSchema.properties.release.type, 'boolean');
});

test('operator rules and playbook describe both modes and the lease handover', async () => {
  const { OPERATOR_RULES, defaultMcpOperatorPromptText } = await import('../lib/mcp/mcp-external-guide.js');
  const rules = OPERATOR_RULES.join(' ');
  assert.match(rules, /internal operator runs daily work/);
  assert.match(rules, /emergency path/);
  assert.match(rules, /release=true/);
  const playbook = defaultMcpOperatorPromptText('playbook');
  assert.match(playbook, /## 12\. Operating modes: internal operator and emergency mode/);
  assert.match(playbook, /operator_handoff \{ release: true \}/);
  assert.match(playbook, /7 days with no missed event/);
  assert.match(playbook, /Never\*\* `systemctl restart`/);
});
