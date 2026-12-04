import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import './helpers/isolated-data-dir.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { SERVER_MCP_TOOLS } from '../lib/mcp/builtin/server-tools.js';
import { createFindingsStore } from '../lib/servers/findings-store.js';
import { createProjectStore } from '../lib/projects/store.js';
import { createServerAgentAccessLog } from '../lib/servers/agent-access-log.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'server-tools-'));
const store = createProjectStore({ dataDir: tmp });
const project = store.create({ name: 'Scoped', slug: 'scoped', workspaceFolders: ['/workspace/a'], environments: [
  { id: 'env', kind: 'production', label: 'Prod', agentRead: 'audit+logs', hosts: [{ id: 'host', alias: 'alpha', hostname: '192.0.2.7', port: 22 }] },
  { id: 'audit-env', kind: 'staging', label: 'Audit only', agentRead: 'audit', hosts: [{ id: 'audit-host', alias: 'audit', hostname: '192.0.2.8', port: 22 }] },
  { id: 'off-env', kind: 'other', label: 'Off', agentRead: 'off', hosts: [{ id: 'off-host', alias: 'off', hostname: '192.0.2.9', port: 22 }] },
] });
const foreign = store.create({ name: 'Foreign', slug: 'foreign', workspaceFolders: ['/workspace/b'], environments: [{ id: 'env2', kind: 'production', label: 'Other', agentRead: 'audit', hosts: [{ id: 'host2', alias: 'beta', hostname: 'server.invalid', port: 22 }] }] });
void project; void foreign;
const calls = { collect: 0, logs: 0 };
let logOutput = null;
const { createAuditRateLimiter } = await import('../lib/projects/ssh-match.js');
let nowMs = 1000;
const limiter = createAuditRateLimiter({ now: () => nowMs });
const endpoint = '192.0.2.7:22';
const snapshotStore = { latest: (id) => id === 'host' ? { at: '2026-01-01T00:00:00.000Z', snapshot: { findings: [], users: [{ user: 'alice@example.test' }] } } : null };
const usage = createServerAgentAccessLog({ dataDir: tmp });
setBuiltinMcpRuntimeDeps({ dataDir: tmp, serverSnapshotStore: snapshotStore, serverAgentAccessLog: usage,
  serverCollector: { limiter, collect: async (_id, options) => { calls.collect++; assert.equal(options.caller, 'agent'); const slot = limiter.take([{ endpoint, hop: 'target' }], options); return slot.ok ? { result: 'ok' } : { result: 'rate-limited', ...slot }; }, runVerb: async (_id, verb, args, options) => { calls.logs++; assert.equal(verb, 'logs'); assert.equal(options.caller, 'agent'); const slot = limiter.take([{ endpoint, hop: 'target' }], options); return slot.ok ? { result: 'ok', stdout: logOutput ?? `${args.join(' ')} 192.0.2.9 alice@example.test ${'a'.repeat(50)}` } : { result: 'rate-limited', ...slot }; } } });
const byName = (name) => SERVER_MCP_TOOLS.find((tool) => tool.name === name);
const session = { chatId: 'chat-1', workspaceFolder: '/workspace/a', harness: 'codex' };

test('server tools filter scope, enforce policy before connections, validate, redact and log', async (t) => {
  t.after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  createFindingsStore({ dataDir: tmp }).applyFindings('host', [{ id: 'saved-critical', key: 'grant-unknown-key:stored', ruleId: 'grant-unknown-key', severity: 'critical', title: 'Persisted finding' }]);
  const list = await byName('server_list').handler({}, { session });
  assert.deepEqual(list.structuredContent.servers.map((server) => server.hostId).sort(), ['audit-host', 'host']);

  assert.equal(list.structuredContent.servers.find((server) => server.hostId === 'host').findings.critical, 1);
  const savedAudit = await byName('server_audit').handler({ hostId: 'host' }, { session });
  assert.equal(savedAudit.structuredContent.untrusted, true); assert.match(savedAudit.structuredContent.text, /saved-critical/);

  const logs = await byName('server_logs').handler({ hostId: 'host', source: 'auth', since: '24h', lines: 20 }, { session });
  assert.equal(logs.structuredContent.untrusted, true);
  assert.match(logs.structuredContent.text, /192\.0\.2\.0\/24/);
  assert.match(logs.structuredContent.text, /<redacted-email>/);
  assert.equal(calls.logs, 1);

  for (let i = 0; i < 3; i++) await byName('server_audit').handler({ hostId: 'host', refresh: true }, { session });
  assert.equal(calls.collect, 3);
  await assert.rejects(byName('server_audit').handler({ hostId: 'host', refresh: true }, { session }), (error) => {
    assert.equal(error.code, 'rate-limited');
    assert.equal(error.details.retryAfterMs, 60 * 60 * 1000);
    assert.equal(error.details.endpoint, endpoint);
    return true;
  });
  assert.equal(calls.collect, 4);

  nowMs += 30_000;
  await assert.rejects(byName('server_logs').handler({ hostId: 'host', source: 'auth', since: '24h', lines: 20 }, { session }), (error) => {
    assert.equal(error.code, 'rate-limited');
    assert.equal(error.details.retryAfterMs, 60 * 60 * 1000 - 30_000);
    return true;
  });

  await assert.rejects(byName('server_logs').handler({ hostId: 'host', source: 'bad;cmd', since: '24h', lines: 20 }, { session }), { code: 'VALIDATION_ERROR' });
  assert.equal(calls.logs, 2, 'invalid source is rejected before the collector connection');
  await assert.rejects(byName('server_logs').handler({ hostId: 'host', source: 'x'.repeat(10_000), since: '24h', lines: 20 }, { session }), { code: 'VALIDATION_ERROR' });
  await assert.rejects(byName('server_logs').handler({ hostId: 'host', source: 'auth', since: '169h', lines: 20 }, { session }), { code: 'VALIDATION_ERROR' });
  assert.equal(calls.logs, 2);
  await assert.rejects(byName('server_audit').handler({ hostId: 'host2', refresh: true }, { session }), { code: 'forbidden' });
  assert.equal(calls.collect, 4);
  await assert.rejects(byName('server_audit').handler({ hostId: 'off-host', refresh: true }, { session }), { code: 'forbidden' });
  await assert.rejects(byName('server_logs').handler({ hostId: 'audit-host', source: 'auth', since: '24h', lines: 20 }, { session }), { code: 'forbidden' });
  assert.equal(calls.collect, 4, 'off policy does not connect');
  assert.equal(calls.logs, 2, 'audit-only policy does not connect for logs');

  nowMs += 60 * 60 * 1000 + 30_001;
  logOutput = 'x '.repeat(40_000);
  const huge = await byName('server_logs').handler({ hostId: 'host', source: 'auth', since: '24h', lines: 20 }, { session });
  assert.equal(huge.structuredContent.truncated, true);
  assert.ok(Buffer.byteLength(huge.structuredContent.text) <= 64 * 1024);

  setBuiltinMcpRuntimeDeps({ serverCollector: undefined });
  await assert.rejects(byName('server_audit').handler({ hostId: 'host', refresh: true }, { session }), { code: 'auditKeyMissing' });
  await assert.rejects(byName('server_logs').handler({ hostId: 'host', source: 'auth', since: '24h', lines: 20 }, { session }), { code: 'auditKeyMissing' });

  const logRows = usage.list();
  assert.ok(logRows.some((row) => row.tool === 'server_logs' && row.result === 'ok'));
  assert.ok(logRows.some((row) => row.tool === 'server_logs' && row.result === 'VALIDATION_ERROR'));
  assert.ok(logRows.filter((row) => row.tool === 'server_logs').every((row) => String(row.params.source || '').length <= 128));
  assert.ok(logRows.some((row) => row.tool === 'server_audit' && row.result === 'forbidden'));
  assert.equal(fs.statSync(usage.file).mode & 0o777, 0o600);
});

test('server agent access log enforces age and entry retention', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-agent-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let date = new Date('2026-01-01T00:00:00.000Z');
  const access = createServerAgentAccessLog({ dataDir: dir, now: () => date });
  const cutoff = new Date(date.getTime() - 90 * 24 * 60 * 60 * 1000 - 1);
  fs.writeFileSync(access.file, `${JSON.stringify({ at: cutoff.toISOString(), hostId: 'expired' })}\n${Array.from({ length: 10_000 }, (_, i) => JSON.stringify({ at: date.toISOString(), hostId: `h${i}` })).join('\n')}\n`);
  access.append({ hostId: 'new', tool: 'server_logs', result: 'ok' });
  const rows = fs.readFileSync(access.file, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 10_000);
  assert.equal(rows.some((row) => row.hostId === 'expired'), false);
  assert.equal(rows.at(-1).hostId, 'new');
  assert.equal(fs.statSync(access.file).mode & 0o777, 0o600);
});

test('audit and logs bound the entire serialized MCP result with escaping and Unicode', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-result-size-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const projects = createProjectStore({ dataDir: dir });
  projects.create({ name: 'Size', slug: 'size', workspaceFolders: ['/workspace/a'], environments: [
    { id: 'size-env', kind: 'production', label: 'Size', agentRead: 'audit+logs', hosts: [{ id: 'size-host', alias: 'size', hostname: 'size.invalid', port: 22 }] },
  ] });
  let value = '';
  setBuiltinMcpRuntimeDeps({ dataDir: dir, serverAgentAccessLog: createServerAgentAccessLog({ dataDir: dir }),
    serverSnapshotStore: { latest: () => ({ at: '2026-01-01T00:00:00.000Z', snapshot: { keyComment: value, processName: value } }) },
    serverCollector: { collect: async () => ({ result: 'ok' }), runVerb: async () => ({ result: 'ok', stdout: value }) },
  });
  for (const [sample, truncated] of [
    ['small "quoted" \\ line\nZażółć 🐈 漢字', false],
    ['"\\\n\t\u0000'.repeat(20_000), true],
    ['Zażółć 🐈 漢字 '.repeat(12_000), true],
  ]) {
    value = sample;
    for (const name of ['server_audit', 'server_logs']) {
      const result = await byName(name).handler({ hostId: 'size-host', source: 'auth', since: '1h', lines: 500 }, { session });
      assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') <= 64 * 1024, `${name}: whole result fits`);
      assert.equal(result.structuredContent.truncated, truncated, name);
      assert.equal(result.structuredContent.untrusted, true);
      assert.match(result.structuredContent.warning, /attacker-controlled/);
      assert.match(result.structuredContent.text, /^--- BEGIN UNTRUSTED SERVER DATA ---\n/);
      assert.match(result.structuredContent.text, /\n--- END UNTRUSTED SERVER DATA ---$/);
      assert.doesNotMatch(result.structuredContent.text, /\uFFFD|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
      if (!truncated) assert.ok(result.structuredContent.text.includes(name === 'server_logs' ? sample : JSON.stringify(sample).slice(1, -1)));
    }
  }
});
