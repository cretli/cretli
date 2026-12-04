/**
 * Todo-hygiene Scout (`lib/workspace-scout-triage.js`): template and `todoTrees` source, read-only guarantees,
 * stage-2 allowlist validation of proposals, candidate selection budget/dedupe and the server submit path.
 *
 * Isolation: temp data dir and temp workspace; never the real `data/`.
 */
import './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { makeTempDir } from './helpers/temp-dir.js';
import {
  WORKSPACE_SCOUT_PROFILE_SOURCES,
  defaultWorkspaceScoutProfile,
  normalizeWorkspaceScoutProfile,
  normalizeWorkspaceWatcherPolicy,
  upsertWorkspaceWatcher,
  getWorkspaceWatcher,
  validateWorkspaceScoutProfile,
} from '../lib/persist/workspace-watchers-persist.js';
import { getScoutTemplate, materializeProfileFromTemplate } from '../lib/workspace-scout-templates.js';
import { resolveScoutNativeToolDecision } from '../lib/workspace-scout-read-only.js';
import { closeDecisionStores, listDecisions } from '../lib/decisions/decision-store.js';
import { requestDecision } from '../lib/decisions/decision-request.js';
import { addTodo } from '../lib/persist/todos-store.js';
import { buildScoutPreview, collectScoutSignalsForProfile, listScoutFindings, parseScoutFindings, submitScoutFindings } from '../lib/workspace-watcher-scout.js';
import {
  TODO_TREES_SOURCE,
  TRIAGE_SECTION_MAX,
  TRIAGE_SUMMARY_MAX,
  buildBaselineTriageProposal,
  collectTodoTreeEvidence,
  extractTriageProposalsFromText,
  extractTriageSearchTerms,
  normalizeTriageScoutProposal,
  resolveTriageScoutBudget,
  selectTriageScoutCandidates,
  submitTriageScoutProposals,
  triageDecisionClass,
} from '../lib/workspace-scout-triage.js';

after(async () => { await closeDecisionStores(); });

const SHA = '0123456789abcdef0123456789abcdef01234567';
const evidence = [{ kind: 'commit', ref: SHA, note: 'checkpoint' }];
const sections = { what: 'A tree.', done: 'One leaf.', remaining: 'One leaf.', risk: 'Low.' };
const options = [
  { id: 'resume', label: 'Resume', effect: 'Set ready', actions: [{ action: 'set_ready', params: {} }] },
  { id: 'defer', label: 'Defer', effect: 'Defer', actions: [{ action: 'defer_todo', params: { reason: 'later' } }] },
];
const proposalFor = (todoId, extra = {}) => ({ kind: 'triage_proposal', todo_id: todoId, title: 'Hygiene', sections, options, recommended: 'resume', why: 'Evidence.', evidence, ...extra });
const queueOf = (...todoIds) => ({ v: 1, updatedAt: '', entries: todoIds.map((todoId, i) => ({ todoId, signal: 'stale_doing_tree', revision: `r${i}`, since: '', firstSeenAt: `2026-11-0${i + 1}T00:00:00Z`, evidence: {} })) });

test('template: todo-hygiene reads only the opt-in todoTrees source; default sources are unchanged', () => {
  const template = getScoutTemplate('todo-hygiene');
  assert.equal(template.name, 'Porządki w todo');
  assert.deepEqual(template.sources, [TODO_TREES_SOURCE]);
  assert.equal(template.scope.mode, 'area');
  assert.deepEqual(template.scope.include, [], 'no repository files in scope');
  const profile = materializeProfileFromTemplate('todo-hygiene');
  assert.deepEqual(profile.sources, [TODO_TREES_SOURCE]);
  assert.equal(profile.enabled, false);
  assert.ok(validateWorkspaceScoutProfile({ ...profile }).ok);
  assert.ok(!WORKSPACE_SCOUT_PROFILE_SOURCES.includes(TODO_TREES_SOURCE));
  assert.ok(!defaultWorkspaceScoutProfile().sources.includes(TODO_TREES_SOURCE));
  assert.ok(!normalizeWorkspaceScoutProfile({ sources: [] }).sources.includes(TODO_TREES_SOURCE));
  assert.deepEqual(normalizeWorkspaceScoutProfile({ sources: ['todoTrees', 'bogus'] }).sources, ['todoTrees']);
});

test('budget: configurable in policy.triage, defaults 3 per run / 5 per day', () => {
  assert.deepEqual(resolveTriageScoutBudget({}), { candidatesPerRun: 3, cardsPerDay: 5 });
  const policy = normalizeWorkspaceWatcherPolicy({ triage: { scoutCandidatesPerRun: 1, scoutCardsPerDay: 0 } });
  assert.deepEqual(resolveTriageScoutBudget(policy), { candidatesPerRun: 1, cardsPerDay: 0 });
});

test('read-only: the Scout cannot write; only reads and its scout_findings submit pass the host gate', () => {
  for (const toolName of ['todo_update', 'todo_create', 'watcher_update', 'mcp__cretli__todo_update', 'write', 'edit', 'delegation_start']) {
    assert.equal(resolveScoutNativeToolDecision({ toolName, args: {} }).deny, true, toolName);
  }
  for (const command of ['git commit -m x', 'git notes add -m x', 'git update-ref refs/heads/x HEAD', 'git branch -D x']) {
    assert.equal(resolveScoutNativeToolDecision({ toolName: 'bash', args: { command } }).deny, true, command);
  }
  assert.equal(resolveScoutNativeToolDecision({ toolName: 'scout_findings', args: { action: 'accept', id: 'x' } }).deny, true);
  assert.equal(resolveScoutNativeToolDecision({ toolName: 'scout_findings', args: { action: 'submit', findings: [proposalFor('t')] } }).deny, false);
  assert.equal(resolveScoutNativeToolDecision({ toolName: 'todo_show', args: {} }).deny, false);
  assert.equal(resolveScoutNativeToolDecision({ toolName: 'bash', args: { command: 'git log HEAD -n 3 -SgenericHandler' } }).deny, false);
});

test('read-only: a Scout cannot create a triage card itself through decision_request', async () => {
  await assert.rejects(requestDecision(dataDir, { kind: 'triage_proposal', workspaceFolder: '/w', chatId: 'c', title: 't', idempotencyKey: 'k' }), { code: 'OUT_OF_SCOPE' });
});

test('read-only: evidence collection issues only read-only git commands and safe search terms', () => {
  const calls = [];
  const execGit = (args) => { calls.push(args); return ''; };
  const items = [
    { id: 'root', title: 'Root', status: 'doing', body: 'Uses `lib/x.js`, `fooBar`, `--exec=rm`, `../etc/passwd` and `a b`.' },
    { id: 'leaf', title: 'Leaf', status: 'done', parentId: 'root', body: '' },
  ];
  const tree = collectTodoTreeEvidence({ items, todoId: 'root', workspaceFolder: '/w', execGit });
  assert.ok(calls.length > 0);
  for (const args of calls) {
    assert.ok(['log', 'ls-tree'].includes(args[0]), args.join(' '));
    assert.ok(!args.some((a) => /^--(output|exec)|^-o$/.test(a)), args.join(' '));
  }
  assert.deepEqual(extractTriageSearchTerms([items[0].body]), ['lib/x.js', 'fooBar']);
  assert.deepEqual(tree.nodes.map((n) => [n.id, n.leaf]), [['root', false], ['leaf', true]]);
  // A failing Git is a diagnostic, never an exception.
  const failing = collectTodoTreeEvidence({ items, todoId: 'root', workspaceFolder: '/w', execGit: () => { throw Object.assign(new Error('boom'), { code: 'git_failed' }); } });
  assert.ok(failing.diagnostics.length > 0);
});

test('stage-2 validation: a proposal with an action outside the allowlist is rejected', () => {
  for (const action of ['delete_todo', 'push', 'merge', 'approve_plan', 'confirm_integration', 'rm_rf', '']) {
    const bad = proposalFor('t', { options: [{ id: 'x', label: 'X', effect: 'x', actions: [{ action }] }, options[1]], recommended: 'x' });
    assert.throws(() => normalizeTriageScoutProposal(bad), { code: 'VALIDATION' }, action);
  }
  assert.throws(() => normalizeTriageScoutProposal(proposalFor('t', { evidence: [{ kind: 'changelog', ref: 'note' }] })), /evidence/);
  assert.throws(() => normalizeTriageScoutProposal(proposalFor('t', { evidence: [{ kind: 'commit', ref: 'not-a-sha' }] })), /evidence/);
  assert.throws(() => normalizeTriageScoutProposal(proposalFor('t', { evidence: [{ kind: 'file', ref: '../secret' }] })), /evidence/);
  assert.throws(() => normalizeTriageScoutProposal(proposalFor('t', { sections: { ...sections, risk: '' } })), /sections.risk/);
  assert.throws(() => normalizeTriageScoutProposal(proposalFor('t', { recommended: 'nope' })), { code: 'VALIDATION' });
  const ok = normalizeTriageScoutProposal(proposalFor('t'));
  assert.match(ok.summary, /## What it is\nA tree\./);
  assert.equal(ok.recommended, 'resume');
});

test('text fallback: proposals are extracted from a fenced JSON block', () => {
  const text = `Done.\n\`\`\`json\n${JSON.stringify([proposalFor('a'), { title: 'finding', category: 'bug' }])}\n\`\`\``;
  assert.deepEqual(extractTriageProposalsFromText(text).map((p) => p.todo_id), ['a']);
  assert.deepEqual(extractTriageProposalsFromText('no json'), []);
});

test('candidates: oldest first, one per todo, open card dedupe, run and daily budget', () => {
  const items = ['a', 'b', 'c', 'd'].map((id) => ({ id }));
  const queue = queueOf('a', 'b', 'c', 'd', 'ghost');
  queue.entries.push({ ...queue.entries[0], signal: 'leaf_needs_human', key: 'x' });
  const cards = [{ kind: 'triage_proposal', status: 'pending', subject: { todoId: 'b' }, producer: 'scout', createdAt: '2026-11-28T01:00:00Z' }];
  const now = Date.parse('2026-11-28T12:00:00Z');
  const run = selectTriageScoutCandidates({ queue, items, cards, budget: { candidatesPerRun: 2, cardsPerDay: 5 }, now });
  assert.deepEqual(run.candidates.map((c) => c.todoId), ['a', 'c']);
  assert.deepEqual(run.candidates[0].signals.map((s) => s.signal).sort(), ['leaf_needs_human', 'stale_doing_tree']);
  assert.deepEqual(run.skipped, [{ todoId: 'b', reason: 'open_card' }, { todoId: 'd', reason: 'run_budget' }, { todoId: 'ghost', reason: 'todo_missing' }]);
  const daily = selectTriageScoutCandidates({ queue, items, cards, budget: { candidatesPerRun: 3, cardsPerDay: 2 }, now });
  assert.deepEqual(daily.candidates.map((c) => c.todoId), ['a'], 'one Scout card already created today');
  assert.equal(daily.skipped.find((s) => s.todoId === 'c').reason, 'daily_budget');
});

test('baseline: every package stays inside the allowlist and has a decision class', () => {
  const tree = { todoId: 't', title: 'T', signals: [{ signal: 'worktree_patch_conflict' }], commits: [], pickaxe: [], files: [], nodes: [
    { id: 't', leaf: false, status: 'doing', title: 'T', integration: { state: 'unconfirmed' } },
    { id: 'l', leaf: true, status: 'doing', title: 'L', integration: { state: 'unconfirmed' } },
  ] };
  const proposal = buildBaselineTriageProposal(tree);
  assert.equal(proposal.recommended, 'port');
  assert.equal(triageDecisionClass(proposal.options[0].actions), 'port');
  assert.doesNotThrow(() => normalizeTriageScoutProposal(proposal));
});

test('submit: server validates, checks candidacy, dedupes and applies the budget before creating cards', async () => {
  const ws = makeTempDir('cretli-scout-triage-submit-');
  const ids = [];
  for (const title of ['One', 'Two', 'Three']) ids.push((await addTodo(dataDir, ws, { title, status: 'ready', body: 'x' })).item.id);
  const outsider = (await addTodo(dataDir, ws, { title: 'Outsider', status: 'ready', body: 'x' })).item.id;
  upsertWorkspaceWatcher(ws, { mode: 'observe', policy: { triage: { scoutCandidatesPerRun: 2, scoutCardsPerDay: 2 } }, triageQueue: queueOf(...ids) }, { dataDir });
  const watcher = getWorkspaceWatcher(ws, { dataDir });
  assert.equal(watcher.triageQueue.entries.length, 3);
  const forbidden = proposalFor(ids[0], { options: [{ id: 'x', label: 'X', effect: 'x', actions: [{ action: 'push' }] }, options[1]], recommended: 'x' });
  const first = await submitTriageScoutProposals(ws, [forbidden, proposalFor(outsider), proposalFor(ids[0]), proposalFor(ids[0]), proposalFor(ids[1]), proposalFor(ids[2])], { dataDir, watcher });
  assert.deepEqual(first.rejected.map((r) => [r.todoId, r.reason]), [[ids[0], 'invalid'], [outsider, 'not_a_candidate']]);
  assert.deepEqual(first.created.map((c) => c.todoId), [ids[0], ids[1]]);
  assert.deepEqual(first.skipped, [{ todoId: ids[0], reason: 'open_card' }, { todoId: ids[2], reason: 'run_budget' }]);
  const cards = (await listDecisions(dataDir, ws)).filter((c) => c.kind === 'triage_proposal');
  assert.equal(cards.length, 2);
  assert.ok(cards.every((c) => c.producer === 'scout' && c.recommended === 'resume' && c.evidence.some((e) => e.kind === 'commit')));
  assert.ok(!cards.some((c) => JSON.stringify(c.subject.packages).includes('push')));
  // Second run the same day: the daily Scout budget (2) is spent.
  const second = await submitTriageScoutProposals(ws, [proposalFor(ids[2])], { dataDir, watcher });
  assert.deepEqual(second.skipped, [{ todoId: ids[2], reason: 'daily_budget' }]);
  assert.equal(second.created.length, 0);
});

test('signals: no triage candidate means no work (the scan is skipped) and a preview blocker', async () => {
  const ws = makeTempDir('cretli-scout-triage-empty-');
  upsertWorkspaceWatcher(ws, { mode: 'observe' }, { dataDir });
  const profile = materializeProfileFromTemplate('todo-hygiene');
  const signals = await collectScoutSignalsForProfile(profile, { workspaceFolder: ws, dataDir }, { execGit: () => '' });
  assert.equal(signals.hasFiles, false);
  assert.deepEqual(signals.triage.candidates, []);
  const preview = await buildScoutPreview(profile, { workspaceFolder: ws, dataDir }, { execGit: () => '' });
  assert.ok(preview.blockers.some((b) => b.code === 'no_triage_candidates'));
  assert.equal(preview.modelStarted, false);
  // A regular profile is unaffected: no triage block at all.
  const regular = await collectScoutSignalsForProfile(materializeProfileFromTemplate('docs'), { workspaceFolder: ws, dataDir }, { execGit: () => '' });
  assert.equal(regular.triage, undefined);
});

/** A workspace with one queued todo, for the submit-path regressions below. */
async function queuedWorkspace(prefix) {
  const ws = makeTempDir(prefix);
  const todoId = (await addTodo(dataDir, ws, { title: 'Queued hygiene subject', status: 'ready', body: 'x' })).item.id;
  upsertWorkspaceWatcher(ws, { mode: 'observe', triageQueue: queueOf(todoId) }, { dataDir });
  return { ws, todoId };
}
const fenced = (value) => `Result:\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

test('R1A1-F1: a text-path proposal creates a card and never becomes a finding', async () => {
  const { ws, todoId } = await queuedWorkspace('cretli-scout-triage-text-');
  const proposal = proposalFor(todoId, { title: 'Hygiene proposal via text' });
  const result = await submitScoutFindings(ws, { dataDir, text: fenced([proposal]), skipSubmitAuth: true, scanId: 'scan-text' });
  assert.equal(result.added, 0);
  assert.equal(result.triage.created.length, 1);
  assert.equal(listScoutFindings(ws, { dataDir }).length, 0);
  assert.equal((await listDecisions(dataDir, ws)).filter((c) => c.kind === 'triage_proposal').length, 1);
  // The parser itself never turns a proposal into a finding (runner text path).
  assert.deepEqual(parseScoutFindings(fenced([proposal])), []);
});

test('R1A1-F1: a mixed text block records the ordinary finding only', async () => {
  const { ws, todoId } = await queuedWorkspace('cretli-scout-triage-mixed-');
  const proposal = proposalFor(todoId, { title: 'Hygiene proposal in mixed block' });
  const finding = { title: 'Unhandled rejection in widget loader', category: 'bug', rationale: 'Evidence: stack trace in log.', files: ['lib/widget-loader.js'] };
  const result = await submitScoutFindings(ws, { dataDir, text: fenced([proposal, finding]), skipSubmitAuth: true, scanId: 'scan-mixed' });
  assert.equal(result.added, 1);
  assert.equal(result.triage.created.length, 1);
  const titles = listScoutFindings(ws, { dataDir }).map((f) => f.title);
  assert.deepEqual(titles, ['Unhandled rejection in widget loader']);
});

test('R1A1-F4: maximal sections keep all four headings on the created card', async () => {
  const { ws, todoId } = await queuedWorkspace('cretli-scout-triage-long-');
  const long = (c) => c.repeat(5000);
  const proposal = proposalFor(todoId, { sections: { what: long('a'), done: long('b'), remaining: long('c'), risk: long('d') } });
  const normalized = normalizeTriageScoutProposal(proposal);
  assert.ok(normalized.summary.length <= TRIAGE_SUMMARY_MAX, String(normalized.summary.length));
  assert.equal(normalized.sections.risk.length, TRIAGE_SECTION_MAX);
  const result = await submitTriageScoutProposals(ws, [proposal], { dataDir, watcher: getWorkspaceWatcher(ws, { dataDir }) });
  const card = (await listDecisions(dataDir, ws)).find((c) => c.id === result.created[0].cardId);
  for (const heading of ['## What it is', '## What was done', '## What remains', '## Risk']) assert.ok(card.summary.includes(heading), heading);
  assert.ok(card.summary.endsWith('d'.repeat(TRIAGE_SECTION_MAX)), 'the risk section is not truncated by stage 2');
});
