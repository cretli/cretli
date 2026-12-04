/**
 * End-to-end check of the todo-hygiene Scout with the model step stubbed:
 * stage-1 candidate (real triage queue refresh) → Scout signals + prompt (todo-hygiene profile, `todoTrees`)
 * → stubbed model proposal → `scout_findings submit` path (server validation) → `triage_proposal` card
 * → human answer on the HTTP route → package actions → todo changelog token + decisions audit + operator journal.
 *
 * Isolation: temp data dir and temp workspace; never the real `data/`.
 */
import './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { makeTempDir } from './helpers/temp-dir.js';
import { setPassword, createSession, getCsrfTokenForSessionToken, AUTH_CSRF_HEADER, requireAuth } from '../lib/auth.js';
import { closeDecisionStores, listDecisions } from '../lib/decisions/decision-store.js';
import { registerDecisionsRoutes } from '../lib/routes/decisions-routes.js';
import { addTodo, getTodo, listTodos } from '../lib/persist/todos-store.js';
import { listOperatorNotes } from '../lib/persist/operator-journal-persist.js';
import { getWorkspaceWatcher, upsertWorkspaceWatcher } from '../lib/persist/workspace-watchers-persist.js';
import { refreshTriageQueue } from '../lib/workspace-watcher-triage-signals.js';
import { materializeProfileFromTemplate } from '../lib/workspace-scout-templates.js';
import { buildScoutPromptForProfile, collectScoutSignalsForProfile, submitScoutFindings } from '../lib/workspace-watcher-scout.js';
import { buildBaselineTriageProposal } from '../lib/workspace-scout-triage.js';

const ws = makeTempDir('cretli-scout-triage-e2e-');
setPassword('scout-triage-e2e');
const session = createSession();
const headers = (token) => ({ cookie: `cr_session=${encodeURIComponent(token)}`, [AUTH_CSRF_HEADER]: getCsrfTokenForSessionToken(token) });
const app = express();
app.use(express.json());
app.use(requireAuth);
registerDecisionsRoutes(app, { dataDir, getCurrentCwd: () => ws, claimLeaseMs: 0 });
const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
const base = `http://127.0.0.1:${server.address().port}`;
after(async () => { await new Promise((resolve) => server.close(resolve)); await closeDecisionStores(); });

const CHECKPOINT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
/** Read-only fake Git for the temp workspace: a checkpoint commit for the done leaf, nothing else. */
const gitCalls = [];
const execGit = (args) => {
  gitCalls.push(args);
  if (args[0] === 'log' && args.some((a) => a.startsWith('--grep='))) {
    return args.some((a) => a.includes(doneLeafId)) ? `${CHECKPOINT}\tCretli leaf checkpoint for ${doneLeafId}\n` : '';
  }
  if (args[0] === 'log') return '';
  if (args[0] === 'ls-tree') return args.at(-1).endsWith('lib/generic-e2e.js') ? 'lib/generic-e2e.js\n' : '';
  throw new Error(`unexpected git ${args.join(' ')}`);
};
let doneLeafId = '';

test('candidate → scout proposal → card → answer → actions → changelog + audit', async () => {
  // A stale `doing` tree: one leaf done (checkpoint on HEAD), one still open.
  const root = (await addTodo(dataDir, ws, { title: 'Generic e2e feature', status: 'doing', body: 'Touches `lib/generic-e2e.js`.' })).item;
  const done = (await addTodo(dataDir, ws, { title: 'Generic e2e stage 1', status: 'done', parentId: root.id, body: 'Stage 1.' })).item;
  await addTodo(dataDir, ws, { title: 'Generic e2e stage 2', status: 'ready', parentId: root.id, body: 'Stage 2.' });
  doneLeafId = done.id;

  // Stage 1: the deterministic queue sees the stale tree (8 days later).
  upsertWorkspaceWatcher(ws, { mode: 'observe' }, { dataDir });
  const later = Date.now() + 8 * 24 * 3_600_000;
  const items = (await listTodos(dataDir, ws)).items;
  const queue = await refreshTriageQueue(ws, { dataDir, now: later, items, worktreeRecords: [] });
  assert.ok(queue.entries.some((e) => e.todoId === root.id && e.signal === 'stale_doing_tree'), JSON.stringify(queue.entries));

  // Scout side: the todo-hygiene profile collects read-only evidence and builds the prompt.
  const profile = materializeProfileFromTemplate('todo-hygiene', { enabled: true });
  const signals = await collectScoutSignalsForProfile(profile, { workspaceFolder: ws, dataDir, watcher: getWorkspaceWatcher(ws, { dataDir }), now: later }, { execGit });
  assert.equal(signals.hasFiles, true, 'a triage candidate is work even with no files in scope');
  assert.deepEqual(signals.triage.candidates.map((c) => c.todoId), [root.id]);
  const tree = signals.triage.evidence[0];
  assert.deepEqual(tree.commits.map((c) => c.sha), [CHECKPOINT]);
  assert.ok(gitCalls.every((args) => ['log', 'ls-tree'].includes(args[0])), 'evidence uses read-only git only');
  const prompt = buildScoutPromptForProfile(profile, { workspaceFolder: ws, signals, scanId: 'scan-e2e', submitToken: 'tok' });
  assert.match(prompt, /kind: "triage_proposal"/);
  assert.match(prompt, /Allowed actions \(anything else is rejected by the server\): append_note/);
  assert.ok(prompt.includes(root.id));

  // Stubbed model: the deterministic baseline proposal for the tree.
  const proposal = buildBaselineTriageProposal(tree);
  assert.equal(proposal.recommended, 'resume');

  // An unauthorized submit (no active scan credentials) is refused and creates no card.
  await assert.rejects(submitScoutFindings(ws, { dataDir, now: later, findings: [proposal], scanId: 'forged', scoutSubmitToken: 'forged' }));
  assert.equal((await listDecisions(dataDir, ws)).filter((c) => c.kind === 'triage_proposal').length, 0);

  // The runner's internal submit path: the server validates and creates the card.
  const forbidden = { ...proposal, todo_id: root.id, options: [{ id: 'x', label: 'X', effect: 'x', actions: [{ action: 'delete_todo' }] }, proposal.options[1]], recommended: 'x' };
  const submitted = await submitScoutFindings(ws, { dataDir, now: later, findings: [forbidden, proposal], skipSubmitAuth: true, scanId: 'scan-e2e' });
  assert.equal(submitted.added, 0, 'a proposal is never recorded as a finding');
  assert.equal(submitted.triage.created.length, 1);
  assert.equal(submitted.triage.rejected[0].reason, 'invalid', 'the out-of-allowlist proposal is rejected');
  const card = (await listDecisions(dataDir, ws)).find((c) => c.id === submitted.triage.created[0].cardId);
  assert.equal(card.kind, 'triage_proposal');
  assert.equal(card.producer, 'scout');
  assert.equal(card.recommended, 'resume');
  assert.ok(card.why);
  assert.ok(card.evidence.some((e) => e.kind === 'commit' && e.ref === CHECKPOINT));
  assert.match(card.summary, /## What it is[\s\S]*## What was done[\s\S]*## What remains[\s\S]*## Risk/);

  // A replay of the same scan does not create a second card for the todo.
  const replay = await submitScoutFindings(ws, { dataDir, now: later, findings: [proposal], skipSubmitAuth: true, scanId: 'scan-e2e' });
  assert.deepEqual(replay.triage.skipped, [{ todoId: root.id, reason: 'open_card' }]);

  // Human answer → the server runs the package.
  const response = await fetch(`${base}/api/decisions/${card.id}`, {
    method: 'POST', headers: { ...headers(session), 'content-type': 'application/json' },
    body: JSON.stringify({ optionId: 'resume', expectedRevision: card.revision, detailsOpened: true }),
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.decision.status, 'decided');
  assert.deepEqual(body.decision.response.stepsDone, [1]);
  const saved = await getTodo(dataDir, ws, root.id);
  assert.ok((saved.changelog || []).some((e) => String(e.text).includes(`[triage ${card.id}#1]`)), 'changelog carries the step token');
  const audit = fs.readFileSync(path.join(dataDir, 'approvals', 'decisions-audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(audit.some((row) => row.id === card.id && row.kind === 'triage_proposal' && row.optionId === 'resume'));
  assert.ok(listOperatorNotes(ws).some((n) => n.todoId === root.id && /Triage proposal applied: option resume/.test(n.text)));
});
