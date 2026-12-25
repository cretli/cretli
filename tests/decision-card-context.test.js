import './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { addTodo, getTodo, updateTodo } from '../lib/persist/todos-store.js';
import { upsertWorkspaceWatcher, mutateWorkspaceWatcherRow } from '../lib/persist/workspace-watchers-persist.js';
import { reportWorkspaceWatcherCycle } from '../lib/workspace-watcher-cycle.js';
import { closeDecisionStores, listPendingDecisions, classifyDecision } from '../lib/decisions/decision-store.js';
import { syncDecisionCards, executeDecision } from '../lib/decisions/decision-adapters.js';
import { syncGateDecisionCards, executeGateDecision } from '../lib/decisions/gate-adapters.js';
import { registerDecisionGateSource } from '../lib/decisions/host-gates.js';
import { TRIAGE_ACTIONS } from '../lib/decisions/triage-proposal.js';
import { normalizeTriageScoutProposal } from '../lib/workspace-scout-triage.js';
import {
  composeDecisionContext, parseDecisionContext, detectHarnessLimit, DECISION_CONTEXT_SECTIONS,
} from '../lib/decisions/decision-context.js';
import { budgetMs } from './helpers/time-budget.js';

after(closeDecisionStores);

/** The shared format: four non-empty sections, `{kind, ref, note}` evidence and an effect per option. */
function assertContextFormat(card, requiredEvidenceKinds) {
  const sections = parseDecisionContext(card.summary);
  assert.ok(sections, `missing sections in ${card.kind} summary:\n${card.summary}`);
  for (const key of DECISION_CONTEXT_SECTIONS) assert.ok(sections[key] && sections[key] !== '—', `${card.kind}: empty ${key}`);
  assert.ok(card.summary.length <= 2000);
  const kinds = new Set(card.evidence.map((entry) => entry?.kind));
  for (const kind of requiredEvidenceKinds) assert.ok(kinds.has(kind), `${card.kind}: evidence kind ${kind} missing`);
  for (const option of card.options) assert.ok(option.effect && option.effect.length > 20, `${card.kind}/${option.id}: no consequence`);
  return sections;
}

/** Human-only cards never carry a triage package and none of their option ids is an allowlisted action. */
function assertNotForExecutor(card) {
  assert.equal(card.subject.packages, undefined);
  for (const option of card.options) assert.equal(TRIAGE_ACTIONS.includes(option.id), false);
}

test('composed context is the Scout triage layout (same headings, same order)', () => {
  const sections = { what: 'What', done: 'Done', remaining: 'Left', risk: 'Risk' };
  const scout = normalizeTriageScoutProposal({
    kind: 'triage_proposal', todo_id: 't1', title: 'T', sections,
    evidence: [{ kind: 'file', ref: 'lib/a.js', note: '' }],
    options: [
      { id: 'a', label: 'A', effect: 'Do A', actions: [{ action: 'append_note', params: { text: 'x' } }] },
      { id: 'b', label: 'B', effect: 'Do B', actions: [{ action: 'set_ready', params: {} }] },
    ],
    recommended: 'a', why: 'Because.',
  });
  assert.equal(composeDecisionContext(sections), scout.summary);
  assert.deepEqual(parseDecisionContext(scout.summary), sections);
  // Long sections are clipped so all four headings survive the card summary limit.
  const long = composeDecisionContext({ what: 'x'.repeat(5000), done: 'y'.repeat(5000), remaining: 'z'.repeat(5000), risk: 'r'.repeat(5000) });
  assert.ok(long.length <= 2000);
  assert.ok(parseDecisionContext(long));
  assert.match(composeDecisionContext(sections), /^## What it is\nWhat\n\n## What was done\nDone\n\n## What remains\nLeft\n\n## Risk\nRisk$/);
  // Cards stored with the earlier Polish headings still parse into the same sections.
  assert.deepEqual(parseDecisionContext('## Co to jest\nWhat\n\n## Co zrobione\nDone\n\n## Co zostało\nLeft\n\n## Ryzyko\nRisk'), sections);
});

test('plan_approval card has the shared context; human-only options never reach the triage executor', async () => {
  const workspaceFolder = `/tmp/ctx-plan-${randomUUID()}`;
  const todo = (await addTodo(dataDir, workspaceFolder, { title: 'Plan context', status: 'ready' })).item;
  await updateTodo(dataDir, workspaceFolder, todo.id, { plan: { markdown: '# Plan\n- step one', updatedAt: new Date().toISOString() } });
  const card = (await syncDecisionCards(dataDir, workspaceFolder)).items.find((row) => row.kind === 'plan_approval');
  assert.ok(card);
  const sections = assertContextFormat(card, ['plan', 'review']);
  assert.match(sections.risk, /Human-only approval opens implementation of this todo\./);
  assert.ok(!sections.risk.includes('subtree leaves'));
  assert.deepEqual(card.options.map((option) => option.id), ['approve', 'reject']);
  assert.equal(classifyDecision('plan_approval').humanOnly, true);
  assert.ok(card.options.every((option) => option.risk === 'high' && option.reversible === false));
  assertNotForExecutor(card);
  // An allowlisted triage action id on a human-only card changes nothing.
  const before = await getTodo(dataDir, workspaceFolder, todo.id);
  await executeDecision(card, 'set_ready', dataDir, '');
  const afterRow = await getTodo(dataDir, workspaceFolder, todo.id);
  assert.equal(afterRow.updatedAt, before.updatedAt);
  assert.equal(afterRow.plan.approvedAt, undefined);
});

test('integration card has the shared context with integration and review evidence; triage actions are refused', async () => {
  const workspaceFolder = `/tmp/ctx-integration-${randomUUID()}`;
  const todo = (await addTodo(dataDir, workspaceFolder, { title: 'Integration context', status: 'ready' })).item;
  await updateTodo(dataDir, workspaceFolder, todo.id, { status: 'doing', integration: { state: 'ready' } });
  const card = (await syncDecisionCards(dataDir, workspaceFolder)).items.find((row) => row.kind === 'integration');
  assert.ok(card);
  // The integration summary object stays the first evidence entry (backward compatible).
  assert.equal(card.evidence[0].state, 'awaiting');
  assertContextFormat(card, ['review']);
  assert.deepEqual(card.options.map((option) => option.id), ['confirm', 'reject', 'no_code']);
  assert.equal(classifyDecision('integration').humanOnly, true);
  assertNotForExecutor(card);
  const before = await getTodo(dataDir, workspaceFolder, todo.id);
  const result = await executeDecision(card, 'reject_stale_patch', dataDir, '');
  assert.deepEqual(result, { ok: false, reason: 'unsupported_kind' });
  assert.equal((await getTodo(dataDir, workspaceFolder, todo.id)).updatedAt, before.updatedAt);
});

async function blockedReport(message, options = {}) {
  const workspaceFolder = `/tmp/ctx-human-${randomUUID()}`;
  const chatId = randomUUID();
  const todo = (await addTodo(dataDir, workspaceFolder, { title: 'Blocked leaf', status: 'doing' })).item;
  const cycleId = randomUUID();
  upsertWorkspaceWatcher(workspaceFolder, { mode: 'autopilot', policy: { requirePlanApproval: false } }, { dataDir });
  mutateWorkspaceWatcherRow(workspaceFolder, () => ({ activeCycle: { cycleId, chatId, todoIds: [todo.id], startedAt: new Date().toISOString(), phase: 'running' } }), { dataDir });
  const result = await reportWorkspaceWatcherCycle({
    dataDir, workspaceFolder, sourceChatId: chatId, outcome: 'blocked', reasonCode: 'needs_human', cycleId, message,
    ...options, deps: { loadDelegations: () => [] },
  });
  assert.equal(result.ok, true);
  assert.ok(result.decision, result.warning);
  return { workspaceFolder, todo, card: result.decision };
}

test('needs_human card from a Watcher report has the shared context and the todo evidence', async () => {
  const { workspaceFolder, todo, card } = await blockedReport('Which API version should the client target?', {
    options: [{ id: 'v1', label: 'Keep v1', effect: 'Orchestrator keeps the v1 client and finishes the leaf' },
      { id: 'v2', label: 'Move to v2', effect: 'Orchestrator rewrites the client against v2; larger diff' }],
    recommended: 'v1', why: 'Smaller change.',
  });
  const sections = assertContextFormat(card, ['report', 'todo']);
  assert.match(sections.what, /Which API version/);
  assert.match(sections.done, /Blocked leaf/);
  assert.equal(card.evidence.some((entry) => entry.kind === 'harness_limit'), false);
  // Producer options (and their consequences) are kept as given.
  assert.equal(card.options[1].effect, 'Orchestrator rewrites the client against v2; larger diff');
  assertNotForExecutor(card);
  // The answer goes to the orchestrator chat, never to a server-side package on the todo.
  const before = await getTodo(dataDir, workspaceFolder, todo.id);
  await executeDecision(card, 'v1', dataDir, '');
  assert.equal((await getTodo(dataDir, workspaceFolder, todo.id)).updatedAt, before.updatedAt);
});

test('harness-limit needs_human card (Antigravity quota) names the limit in context and evidence', async () => {
  const { card } = await blockedReport('Antigravity quota exceeded for gemini; resets at 18:00 UTC.');
  const sections = assertContextFormat(card, ['report', 'todo', 'harness_limit']);
  assert.match(sections.what, /harness usage limit \(antigravity\)/);
  assert.match(sections.risk, /limit resets/);
  assert.equal(card.evidence.find((entry) => entry.kind === 'harness_limit').ref, 'antigravity');
  // Fallback options (no structured options in the report) still carry a consequence each.
  assert.deepEqual(card.options.map((option) => option.id), ['reply', 'defer']);
  assertNotForExecutor(card);
});

test('detectHarnessLimit recognises usage limits only', () => {
  assert.deepEqual(detectHarnessLimit('Codex usage limit reached'), { harness: 'codex', signal: 'usage limit' });
  assert.equal(detectHarnessLimit('HTTP 429 from provider').harness, '');
  assert.equal(detectHarnessLimit('Need a product decision on naming'), null);
});

test('rescope (cancel_unconfirmed) gate card gets the shared context; triage action ids are refused', async () => {
  const workspaceFolder = `/tmp/ctx-rescope-${randomUUID()}`;
  const delegationId = randomUUID();
  let resolved = 0;
  const unregister = registerDecisionGateSource(Symbol('rescope-test'), (folder) => (folder !== workspaceFolder ? [] : [{
    kind: 'rescope', key: `cancel:${delegationId}`,
    subject: { delegationId, chatId: randomUUID(), updatedAt: '7' },
    title: 'Confirm executor stopped?', summary: 'Confirm only after checking that the executor has stopped.',
    options: [
      { id: 'confirm', label: 'Confirm stopped', effect: 'Release the occupied delegation slot' },
      { id: 'wait', label: 'Keep waiting', effect: 'Keep the slot occupied' },
    ],
    resolve: () => { resolved += 1; return true; },
  }]));
  try {
    await syncGateDecisionCards(dataDir, workspaceFolder);
    const card = (await listPendingDecisions(dataDir, workspaceFolder)).items.find((row) => row.kind === 'rescope');
    assert.ok(card);
    const sections = assertContextFormat(card, ['delegation']);
    assert.match(sections.risk, /concurrently/);
    assert.deepEqual(card.options.map((option) => option.id), ['confirm', 'wait']);
    assertNotForExecutor(card);
    assert.deepEqual(await executeGateDecision(card, 'set_ready', dataDir, null), { ok: false, reason: 'unknown_option' });
    assert.equal(resolved, 0);
    assert.deepEqual(await executeGateDecision(card, 'wait', dataDir, null), { ok: true });
    assert.equal(resolved, 1);
  } finally {
    unregister();
  }
});

test('Effect parser reads PL/EN sections, ignores other headings and clips card content', async () => {
  const { parsePlanEffect, planApprovalContext, DECISION_CONTEXT_SECTION_MAX } = await import('../lib/decisions/decision-context.js');
  for (const [heading, labels] of [['Effect', ['Area', 'Change', 'Risk']], ['Efekt', ['Dotyczy', 'Zmieni', 'Może zepsuć']]]) {
    const markdown = `## ${heading}\n${labels[0]}: lib/cache.js\n${labels[1]}: Refactor only; behavior unchanged.\n${labels[2]}: Cache invalidation.\n## Steps\nRisk: ignored`;
    assert.deepEqual(parsePlanEffect(markdown), { area: 'lib/cache.js', change: 'Refactor only; behavior unchanged.', risk: 'Cache invalidation.' });
    const card = planApprovalContext({ id: 'a', title: 'Cache', plan: { markdown } }, 'r1', 'en', 3);
    const sections = parseDecisionContext(card.summary);
    assert.match(sections.what, /Cache: lib\/cache.js/);
    assert.match(sections.done, /behavior unchanged/);
    assert.match(sections.risk, /Cache invalidation.*3 subtree leaves/);
    assert.match(card.evidence.find((e) => e.kind === 'details').note, /r1/);
  }
  assert.equal(parsePlanEffect('## Steps\nArea: elsewhere'), null);
  const card = planApprovalContext({ id: 'a', title: 'x'.repeat(1000), plan: { markdown: '## Effect\nArea: ' + 'a'.repeat(1000) + '\nChange: ' + 'c'.repeat(1000) + '\nRisk: ' + 'r'.repeat(1000) } }, 'r', 'pl', 2);
  for (const value of Object.values(parseDecisionContext(card.summary))) assert.ok(value.length <= DECISION_CONTEXT_SECTION_MAX);
  assert.match(parseDecisionContext(card.summary).risk, /2 liści/);
  assert.equal(card.evidence.find((e) => e.kind === 'plan').note.length, 1200);
});

test('legacy plans show up to five file hints, first body paragraph and step count', async () => {
  const { planApprovalContext } = await import('../lib/decisions/decision-context.js');
  const markdown = '1. Fix lib/a.js and lib/b.ts\n2. Test style.scss, docs/readme.md, src/c.js, src/d.js and lib/a.js';
  const sections = parseDecisionContext(planApprovalContext({ id: 'a', title: 'Fix', body: 'Users can save again.\n\nInternal notes.', plan: { markdown } }, 'r', 'en').summary);
  assert.match(sections.what, /lib\/a.js.*lib\/b.ts.*style.scss.*docs\/readme.md.*src\/c.js/);
  assert.ok(!sections.what.includes('src/d.js'));
  assert.match(sections.done, /Users can save again.*2 steps/);
  assert.ok(!sections.done.includes('Internal notes'));
  assert.match(sections.risk, /does not name specific regression risks/);
});

test('legacy hints exclude Effect bullets and files through the next top-level section or plan end', async () => {
  const { planApprovalContext } = await import('../lib/decisions/decision-context.js');
  for (const heading of ['Effect', 'Efekt']) {
    for (const boundary of ['# Steps', '## Steps', '']) {
      const markdown = `# Plan\n1. Fix lib/before.js\n## ${heading}\n- Context: lib/effect-only.js\n- Risk: Lost drafts.\n### Details\n* More effect details.\n${boundary ? `${boundary}\n2. Test lib/after.js` : ''}`;
      const sections = parseDecisionContext(planApprovalContext({ id: 'a', title: 'Fix', plan: { markdown } }, 'r', 'en').summary);
      assert.match(sections.done, new RegExp(`Draft contains ${boundary ? 2 : 1} steps;`));
      assert.match(sections.what, /lib\/before\.js/);
      assert.ok(!sections.what.includes('lib/effect-only.js'));
      if (boundary) assert.match(sections.what, /lib\/after\.js/);
    }
  }
});

test('plan card without descendant leaves describes the todo itself in both languages', async () => {
  const { planApprovalContext } = await import('../lib/decisions/decision-context.js');
  const row = { id: 'a', title: 'Fix', plan: { markdown: '1. Fix lib/a.js' } };
  for (const [lang, message] of [
    ['en', 'Human-only approval opens implementation of this todo.'],
    ['pl', 'Zatwierdzenie przez człowieka odblokowuje implementację tego todo.'],
  ]) {
    const sections = parseDecisionContext(planApprovalContext(row, 'r', lang, 0).summary);
    assert.ok(sections.risk.includes(message));
  }
});

test('plan card gate counts actual subtree leaves', async () => {
  const folder = `/tmp/ctx-leaves-${randomUUID()}`;
  const root = (await addTodo(dataDir, folder, { title: 'Root', status: 'ready' })).item;
  for (const title of ['A', 'B']) await addTodo(dataDir, folder, { title, parentId: root.id, status: 'idea' });
  await updateTodo(dataDir, folder, root.id, { plan: { markdown: '## Effect\nRisk: UI regression.' } });
  const card = (await syncDecisionCards(dataDir, folder)).items.find((row) => row.subject.todoId === root.id);
  assert.match(parseDecisionContext(card.summary).risk, /2 subtree leaves/);
});

test('legacy file scanning handles a long single token and caps the scanned plan', async () => {
  const { planApprovalContext } = await import('../lib/decisions/decision-context.js');
  const start = performance.now();
  const card = planApprovalContext({ id: 'a', title: 'Legacy', plan: { markdown: 'x'.repeat(200000) + ' lib/outside.js' } }, '', 'en');
  assert.ok(performance.now() - start < budgetMs(1000));
  assert.ok(!parseDecisionContext(card.summary).what.includes('outside.js'));
});

test('integration card recommends confirm only for a done todo', async () => {
  const { recommendedIntegrationOption } = await import('../lib/decisions/decision-adapters.js');
  assert.equal(recommendedIntegrationOption({ status: 'done' }), 'confirm');
  assert.equal(recommendedIntegrationOption({ status: 'doing' }), 'reject');
  assert.equal(recommendedIntegrationOption({ status: 'done' }, 'worktree_changes_not_integrated'), 'smart_merge');
});
