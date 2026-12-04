import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createClaudeSubagentCapture, createClaudeNativeSubagentSink, readClaudeSubagentHistory } from '../lib/claude/claude-native-subagents.ts';
import { createClaudeEventNormalizer } from '../lib/agent-harness/claude-event-normalizer.ts';

const S = 'sess-1';
const sys = (subtype, extra) => ({ type: 'system', subtype, session_id: S, uuid: `u-${subtype}`, ...extra });
const started = (task, tool, run, extra = {}) => sys('task_started', { task_id: task, tool_use_id: tool, run_id: run, task_type: 'local_agent', subagent_type: 'general-purpose', description: `job ${task}`, prompt: 'do it', ...extra });
const child = (tool, uuid, content, type = 'assistant') => ({ type, uuid, session_id: S, parent_tool_use_id: tool, message: { content } });

test('two parallel agents keep separate identities and transcripts', () => {
  const cap = createClaudeSubagentCapture();
  const events = [
    started('a1', 'toolu_1', 'r1'), started('a2', 'toolu_2', 'r1'),
    child('toolu_1', 'm1', [{ type: 'text', text: 'one' }]), child('toolu_2', 'm2', [{ type: 'text', text: 'two' }]),
    child('toolu_1', 'm3', [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } }]),
    child('toolu_1', 'm4', [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }], 'user'),
  ].flatMap((m) => cap.observe(m));
  const msgs = events.filter((e) => e.type === 'message');
  assert.deepEqual(msgs.map((e) => `${e.nativeAgentId}:${e.text}`), ['a1:one', 'a2:two']);
  assert.ok(events.some((e) => e.type === 'tool_call' && e.nativeAgentId === 'a1'));
  assert.ok(events.some((e) => e.type === 'tool_result' && e.nativeAgentId === 'a1' && e.output === 'ok'));
  assert.ok(events.every((e) => e.nativeSessionId === S && e.harness === 'claude'));
});

test('status families: terminal needs evidence, background snapshot never finishes', () => {
  const cap = createClaudeSubagentCapture();
  cap.observe(started('a1', 'toolu_1', 'r1', { is_backgrounded: true }));
  const progress = cap.observe(sys('task_progress', { task_id: 'a1', run_id: 'r1', description: 'x', usage: {} }));
  assert.equal(progress[0].status, 'running');
  const snap = cap.observe(sys('background_tasks_changed', { tasks: [] }));
  assert.deepEqual(snap, []);
  const upd = cap.observe(sys('task_updated', { task_id: 'a1', run_id: 'r1', patch: { status: 'killed' } }));
  assert.equal(upd[0].status, 'stopped');
  assert.match(upd[0].evidence, /task_updated/);
  const note = cap.observe(sys('task_notification', { task_id: 'a1', run_id: 'r1', status: 'completed', summary: 's' }));
  assert.equal(note[0].status, 'completed');
  assert.equal(note[0].evidence, 'task_notification');
});

test('shell tasks are not subagents', () => {
  const cap = createClaudeSubagentCapture();
  assert.deepEqual(cap.observe(started('sh1', 'toolu_9', 'r1', { task_type: 'local_bash', subagent_type: undefined })), []);
  assert.deepEqual(cap.observe(sys('task_notification', { task_id: 'sh1', status: 'completed' })), []);
  assert.deepEqual(cap.observe(sys('task_progress', { task_id: 'sh1', run_id: 'r1' })), []);
  assert.deepEqual(cap.observe(sys('background_tasks_changed', { tasks: [{ task_id: 'sh1', task_type: 'local_bash', description: 'x' }] })), []);
});

test('resume gets a new run, late frame of the old run is dropped', () => {
  const cap = createClaudeSubagentCapture();
  cap.observe(started('a1', 'toolu_1', 'r1'));
  const r2 = cap.observe(started('a1', 'toolu_5', 'r2'));
  assert.equal(r2[1].invocationId, 'r2');
  assert.equal(r2[1].invocationSeq, 1);
  assert.deepEqual(cap.observe(sys('task_progress', { task_id: 'a1', run_id: 'r1', description: 'x', usage: {} })), []);
  const msg = cap.observe(child('toolu_5', 'm9', [{ type: 'text', text: 'again' }]));
  assert.equal(msg[0].invocationId, 'r2');
});

test('legacy SDK without task events: per-call fallback never merges calls', () => {
  const cap = createClaudeSubagentCapture();
  cap.observe({ type: 'assistant', uuid: 'p1', session_id: S, parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 'toolu_a', name: 'Task', input: { description: 'legacy', subagent_type: 'x', prompt: 'p' } }] } });
  const a = cap.observe(child('toolu_a', 'm1', [{ type: 'text', text: 'x' }]));
  const b = cap.observe(child('toolu_b', 'm2', [{ type: 'text', text: 'y' }]));
  assert.equal(a[0].type, 'discovered');
  assert.equal(a[0].title, 'legacy');
  assert.notEqual(a.at(-1).nativeAgentId, b.at(-1).nativeAgentId);
});

test('child text never reaches the parent normalizer answer or usage', () => {
  const norm = createClaudeEventNormalizer();
  const items = norm.normalize(child('toolu_1', 'm1', [{ type: 'text', text: 'CHILD' }]));
  assert.ok(!JSON.stringify(items).includes('CHILD'));
  assert.deepEqual(norm.normalize({ type: 'stream_event', parent_tool_use_id: 'toolu_1', event: { type: 'content_block_delta', delta: { text: 'CHILD' } } }), []);
});

test('sink ingests sequentially and survives a failing store', async () => {
  const seen = []; let fail = true; const errors = [];
  const sink = createClaudeNativeSubagentSink(async (e) => { if (fail) { fail = false; throw new Error('x'); } seen.push(...e); }, (e) => errors.push(e));
  sink.push(started('a1', 'toolu_1', 'r1'));
  sink.push(child('toolu_1', 'm1', [{ type: 'text', text: 'hi' }]));
  await sink.flush();
  assert.equal(errors.length, 1);
  assert.ok(seen.some((e) => e.type === 'message'));
});

test('history fills live holes, keeps unknown runs honest and never mutates auth environment', async () => {
  const before = process.env.CLAUDE_CONFIG_DIR;
  const seen = [];
  const read = async (req, env) => {
    seen.push([req.dir, env.CLAUDE_CONFIG_DIR]);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(process.env.CLAUDE_CONFIG_DIR, before);
    return [{ agentId: 'agentA', messages: [{ type: 'assistant', uuid: 'h1', parent_tool_use_id: 'tool1', message: { content: [{ type: 'text', text: 'hist' }] } }] }, { agentId: 'agentB', messages: [] }];
  };
  const parent = { id: 'p', claudeSessionId: S, workspaceFolder: '/w', existing: [{ harness: 'claude', nativeSessionId: S, nativeAgentId: 'agentA', entryCount: 3, invocationCount: 1, invocationAliases: { tool1: 'run1' } }] };
  const [events] = await Promise.all([
    readClaudeSubagentHistory(parent, { env: { CLAUDE_CONFIG_DIR: '/cfg/plan' }, read }),
    readClaudeSubagentHistory(parent, { env: { CLAUDE_CONFIG_DIR: '/cfg/api' }, read }),
  ]);
  assert.deepEqual(seen, [['/w', '/cfg/plan'], ['/w', '/cfg/api']]);
  assert.equal(events.find((e) => e.type === 'message').invocationId, 'run1');
  assert.ok(events.some((e) => e.nativeAgentId === 'agentB' && e.completeness === 'unavailable'));
  assert.deepEqual(await readClaudeSubagentHistory({ id: 'p' }), []);
});

test('documented opaque run ordering rejects late terminal/start/progress after persisted reload', () => {
  const cap = createClaudeSubagentCapture([{ harness: 'claude', nativeSessionId: S, nativeAgentId: 'a1', currentInvocationId: 'z-opaque', currentInvocationSeq: 7, invocationAliases: { old: 'a-random', latest: 'z-opaque' } }]);
  for (const subtype of ['task_updated', 'task_notification', 'task_progress']) {
    assert.deepEqual(cap.observe(sys(subtype, { task_id: 'a1', run_id: 'a-random', patch: { status: 'completed' }, status: 'completed' })), []);
  }
  assert.deepEqual(cap.observe(started('a1', 'old', 'a-random')), []);
  assert.equal(cap.observe(started('a1', 'new', 'zz-next'))[0].invocationSeq, 8);
});

test('agent_id survives missing task_started and aliases are scoped by session', () => {
  const cap = createClaudeSubagentCapture();
  const e = cap.observe({ ...child('tool1', 'm1', [{ type: 'text', text: 'native' }]), agent_id: 'native-agent' });
  assert.equal(e.at(-1).nativeAgentId, 'native-agent');
  assert.equal(cap.observe({ ...child('tool1', 'm2', [{ type: 'text', text: 'other' }]), session_id: 'other-session' }).at(-1).nativeAgentId, 'call-tool1');
});

import { createNativeSubagentService } from '../lib/native-subagents/service.js';
import { createChatHistoryAdapter } from '../lib/persist/chat-history-adapter.js';
import { createLegacyHistoryBackend } from '../lib/persist/chat-history-backend-legacy.js';
import { defineNativeSubagentAdapter } from '../lib/native-subagents/contract.js';

test('persisted live/import/resume fills missing UUIDs without copies across service reload', async () => {
  const persistence = createChatHistoryAdapter({ backend: createLegacyHistoryBackend(), kind: 'legacy' });
  const parent = { id: 'claude-reconcile', workspaceId: 'ws', workspaceFolder: '/w', claudeSessionId: S };
  const make = () => createNativeSubagentService({ persistence, getParent: async () => parent });
  let service = make();
  const cap = createClaudeSubagentCapture();
  await service.ingest(parent.id, cap.observe(started('reconcile', 'tool1', 'a-run')));
  const live = cap.observe(child('tool1', 'stable1', [{ type: 'text', text: 'same' }]));
  await service.ingest(parent.id, live);
  await service.ingest(parent.id, cap.observe(started('reconcile', 'tool2', 'z-run')));
  await service.ingest(parent.id, cap.observe(child('tool2', 'stable2', [{ type: 'text', text: 'same' }])));
  const read = async () => [{ agentId: 'reconcile', messages: [
    { ...child('tool1', 'stable1', [{ type: 'text', text: 'same' }]) },
    { ...child('tool1', 'missing', [{ type: 'text', text: 'same' }]) },
    { ...child('tool2', 'stable2', [{ type: 'text', text: 'same' }]) },
  ] }];
  service = make();
  service.registerAdapter(defineNativeSubagentAdapter({ harness: 'claude', readOnAccess: true, capabilities: { history: true }, readHistory: (p) => readClaudeSubagentHistory(p, { env: {}, read }) }));
  const agent = (await service.list(parent.id)).subagents[0];
  assert.equal(agent.currentInvocationId, 'z-run');
  assert.equal(agent.entryCount, 3);
  const page = await service.readPage(parent.id, agent.id);
  assert.deepEqual(page.entries.map((e) => e.invocationId), ['a-run', 'z-run', '']);
  await service.importHistory(parent.id, 'claude');
  assert.equal((await service.get(parent.id, agent.id)).entryCount, 3);
  assert.equal((await service.get(parent.id, agent.id)).completeness, 'partial');
  await service.ingest(parent.id, cap.observe({ ...child('tool1', 'stable1', [{ type: 'text', text: 'same' }]), agent_id: 'reconcile' }));
  assert.equal((await service.readPage(parent.id, agent.id)).entries[0].invocationId, 'a-run');
  const old = cap.observe(child('tool1', 'late1', [{ type: 'text', text: 'old run' }]));
  assert.equal(old[0].invocationId, 'a-run');
});

test('history worker reads two config homes concurrently without altering process env or querying', async (t) => {
  const { isClaudeSdkAvailable } = await import('../lib/claude/claude-sdk.ts');
  if (!await isClaudeSdkAvailable()) return t.skip('Optional Claude SDK is not installed.');
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const { readClaudeHistoryInProcess } = await import('../lib/claude/claude-native-subagents.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-reader-'));
  try {
    const before = process.env.CLAUDE_CONFIG_DIR;
    const results = await Promise.all(['plan', 'api'].map(async (mode) => {
      const config = path.join(root, mode); fs.mkdirSync(config);
      return readClaudeHistoryInProcess({ sessionId: 'b16331a6-1906-4387-84db-ceb7247b7523', dir: root, maxAgents: 2, maxPages: 1, pageSize: 10, knownIds: ['absent'] }, { ...process.env, CLAUDE_CONFIG_DIR: config });
    }));
    assert.equal(process.env.CLAUDE_CONFIG_DIR, before);
    assert.deepEqual(results.map((r) => r.map((a) => a.messages)), [[[]], [[]]]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('resume retains the original Agent alias on native frames but maps new UUIDs to the current run', () => {
  const cap = createClaudeSubagentCapture();
  cap.observe(started('a1', 'original', 'a-first'));
  cap.observe(started('a1', 'sendmessage', 'z-resume'));
  const event = cap.observe({ ...child('original', 'new-uuid', [{ type: 'text', text: 'resumed' }]), agent_id: 'a1' }).at(-1);
  assert.equal(event.nativeAgentId, 'a1');
  assert.equal(event.invocationId, 'z-resume');
});

import { orderTranscriptEntries } from '../app_front/features/native-subagents/nativeSubagentModel.js';
test('recovered holes display in SDK history order while seq stays a stable cursor', () => {
  const entries = [{ seq: 1, nativeOrder: 20000 }, { seq: 2, nativeOrder: 0 }, { seq: 3, nativeOrder: 10000 }, { seq: 4 }];
  assert.deepEqual(orderTranscriptEntries(entries).map((e) => e.seq), [2, 3, 1, 4]);
  assert.deepEqual(entries.map((e) => e.seq), [1, 2, 3, 4]);
});

test('child usage and outcome cannot replace the parent normalizer state', () => {
  const norm = createClaudeEventNormalizer();
  assert.deepEqual(norm.normalize({ ...child('a', 'child-usage', [{ type: 'text', text: 'CHILD_ONLY' }, { type: 'thinking', thinking: 'CHILD_REASON' }]), message: { content: [{ type: 'text', text: 'CHILD_ONLY' }], usage: { input_tokens: 999, output_tokens: 999 } } }), []);
  const result = norm.normalize({ type: 'result', subtype: 'success', result: 'PARENT_ONLY', usage: { input_tokens: 7, output_tokens: 3 } });
  const serialized = JSON.stringify(result);
  assert.ok(serialized.includes('PARENT_ONLY'));
  assert.ok(!serialized.includes('999') && !serialized.includes('CHILD_ONLY'));
});

test('freshness key follows subagent transcripts and gates the history read', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const { claudeSubagentFreshnessKey } = await import('../lib/claude/claude-native-subagents.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-fresh-'));
  try {
    const cwd = '/w/proj.x';
    const parent = { workspaceFolder: cwd, claudeSessionId: 'sess-1' };
    const env = { CLAUDE_CONFIG_DIR: root };
    assert.equal(await claudeSubagentFreshnessKey(parent, { env }), '', 'unknown layout: read as before');
    assert.equal(await claudeSubagentFreshnessKey({ ...parent, claudeSessionId: '../x' }, { env }), '', 'no path traversal');
    const projectDir = path.join(root, 'projects', '-w-proj-x');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'sess-1.jsonl'), '{}\n');
    assert.equal(await claudeSubagentFreshnessKey(parent, { env }), 'none');
    fs.mkdirSync(path.join(projectDir, 'sess-1', 'subagents'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'sess-1', 'subagents', 'agent-a.jsonl'), 'x\n');
    const k1 = await claudeSubagentFreshnessKey(parent, { env });
    assert.match(k1, /^agent-a\.jsonl:2:\d+$/);
    fs.appendFileSync(path.join(projectDir, 'sess-1', 'subagents', 'agent-a.jsonl'), 'y\n');
    assert.notEqual(await claudeSubagentFreshnessKey(parent, { env }), k1, 'a grown transcript changes the key');

    const persistence = createChatHistoryAdapter({ backend: createLegacyHistoryBackend(), kind: 'legacy' });
    const p = { id: 'claude-fresh', workspaceId: 'ws', workspaceFolder: '/w', claudeSessionId: S };
    const service = createNativeSubagentService({ persistence, getParent: async () => p });
    let reads = 0;
    let key = 'k1';
    service.registerAdapter(defineNativeSubagentAdapter({
      harness: 'claude', readOnAccess: true, capabilities: { history: true },
      freshnessKey: async () => key,
      readHistory: async () => { reads += 1; return []; },
    }));
    await service.list(p.id);
    assert.equal(reads, 1);
    await new Promise((r) => setTimeout(r, 10));
    await service.list(p.id);
    await service.discover([p.id]);
    assert.equal(reads, 1, 'unchanged transcripts are not read again');
    key = 'k2';
    await service.list(p.id);
    assert.equal(reads, 2, 'a changed signature reads again');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
