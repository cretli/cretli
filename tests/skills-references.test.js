/**
 * Guards for the repo-owned skills: every relative reference resolves, and the
 * invariants that must survive modularisation are still present in SKILL.md.
 */

import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { buildBatchWrapperPrompt, buildEntryRules } from '../lib/integrate-batch.js';
import {
  BASELINE_COMMIT, BASELINE_SIZES, SCENARIOS, findBrokenReferences, measureScenarios, readBaseline,
} from '../scripts/check-skills.js';
import { frontmatterString, oneLineFrontmatterValue, parseFrontmatter } from '../lib/skills/frontmatter.js';

const skillsDir = path.resolve(import.meta.dirname, '..', '.agents', 'skills');

/** Relative markdown links, excluding in-page anchors and external URLs. */
const LINK_PATTERN = /\[[^\]]*\]\(([^)]+)\)/g;

/**
 * @param {string} file
 * @returns {string[]}
 */
function relativeLinks(file) {
  const text = fs.readFileSync(file, 'utf8');
  const out = [];
  for (const match of text.matchAll(LINK_PATTERN)) {
    const target = match[1].trim();
    if (!target || target.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
    out.push(target.split('#')[0].trim());
  }
  return out.filter(Boolean);
}

test('every relative link inside a repo-owned skill resolves', () => {
  const missing = [];
  for (const entry of fs.readdirSync(skillsDir)) {
    const base = path.join(skillsDir, entry);
    if (!fs.statSync(base).isDirectory()) continue;
    const walk = (dir) => {
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, item.name);
        if (item.isDirectory()) {
          walk(full);
          continue;
        }
        if (!item.name.endsWith('.md')) continue;
        for (const target of relativeLinks(full)) {
          const resolved = path.resolve(path.dirname(full), target);
          if (!fs.existsSync(resolved)) missing.push(`${path.relative(skillsDir, full)} -> ${target}`);
        }
      }
    };
    walk(base);
  }
  assert.deepEqual(missing, []);
});

// Modularised or recently added skills: their catalog line is held to the short form.
const SHORT_DESCRIPTION_SKILLS = new Set(['cretli-diagnostics', 'cretli-integrate', 'cretli-multi-harness', 'cretli-todo', 'cretli-todo-refine-loop', 'cretli-watcher', 'cretli-widgets']);

test('each repo-owned skill declares a name matching its folder and a real description', () => {
  for (const entry of fs.readdirSync(skillsDir)) {
    const skillFile = path.join(skillsDir, entry, 'SKILL.md');
    if (!fs.existsSync(skillFile)) continue;
    const frontmatter = parseFrontmatter(fs.readFileSync(skillFile, 'utf8'));
    assert.ok(frontmatter, `${entry} has no frontmatter`);
    assert.equal(frontmatterString(frontmatter, 'name'), entry, `${entry} name mismatch`);
    const description = oneLineFrontmatterValue(frontmatterString(frontmatter, 'description'));
    assert.ok(description.length > 40, `${entry} description is too short to route on`);
    if (SHORT_DESCRIPTION_SKILLS.has(entry)) {
      assert.ok(description.length <= 240, `${entry} description is too long for a catalog line`);
    }
  }
});

test('modularised skills keep the invariants in SKILL.md', () => {
  const multiHarness = fs.readFileSync(path.join(skillsDir, 'cretli-multi-harness', 'SKILL.md'), 'utf8');
  for (const needle of ['review_subject', 'Never commit, push or merge', 'Never call Cursor `Task`', 'references/loop-protocol.md', 'references/model-picking.md', '`named`', '`loop`', '`fanout-review`', 'plan_gate', 'Sequential by default']) {
    assert.ok(multiHarness.includes(needle), `cretli-multi-harness lost: ${needle}`);
  }

  const refineLoop = fs.readFileSync(path.join(skillsDir, 'cretli-todo-refine-loop', 'SKILL.md'), 'utf8');
  for (const needle of ['review_subject: "plan"', 'plan.approvedAt', 'reviewer_session', 'references/round-protocol.md', 'references/decomposition.md']) {
    assert.ok(refineLoop.includes(needle), `cretli-todo-refine-loop lost: ${needle}`);
  }
  // Reading the whole second skill is no longer mandatory.
  assert.equal(/read that skill for the details/.test(refineLoop), false);
});

test('the watcher skill keeps the cycle rules and the old reference redirects to it', () => {
  const read = (...parts) => fs.readFileSync(path.join(skillsDir, ...parts), 'utf8').replace(/\s+/g, ' ');
  const entry = read('cretli-watcher', 'SKILL.md');
  for (const needle of [
    'watcher_report', 'Never start a second cycle', 'never commits, pushes, merges', '**Todo** widget', '**decision** widget',
    'references/cycle.md', 'references/plan-gate.md', 'references/worktree.md', 'references/recovery.md',
  ]) {
    assert.ok(entry.includes(needle), `cretli-watcher lost: ${needle}`);
  }
  const planGate = read('cretli-watcher', 'references', 'plan-gate.md');
  for (const needle of ['any ancestor', 'save_plan', 'type: "todo"', 'exactly **one** review round', 'No `save_plan`']) {
    assert.ok(planGate.includes(needle), `plan-gate lost: ${needle}`);
  }
  const worktree = read('cretli-watcher', 'references', 'worktree.md');
  for (const needle of ['Normal closing', 'Individual worktree', 'Tree leaf', 'stays `doing`', 'leaf checkpoint']) {
    assert.ok(worktree.includes(needle), `worktree lost: ${needle}`);
  }
  const redirect = read('cretli-multi-harness', 'references', 'watcher-autopilot.md');
  assert.match(redirect, /\(\.\.\/\.\.\/cretli-watcher\/SKILL\.md\)/);
});

test('delegation instructions keep the stage 1 review corrections', () => {
  const read = (name) => fs.readFileSync(
    path.join(skillsDir, 'cretli-multi-harness', 'references', name), 'utf8',
  ).replace(/\s+/g, ' ');
  assert.match(read('delegation-cycle.md'), /report of every child with `delegation_show`/);
  assert.match(read('recovery.md'), /omit `pick_fallback_from`/);
  assert.match(read('model-picking.md'), /conditions in \[recovery\]\(recovery\.md\)/);
  assert.match(read('review.md'), /After a FAIL only a fix changes that/);
});

// The exchange/collaborative procedure left the refine prompt and must live in the references.
{
  const fs = await import('node:fs');
  const text = fs.readFileSync(
    new URL('../.agents/skills/cretli-todo-refine-loop/references/round-protocol.md', import.meta.url),
    'utf8',
  );
  assert.match(text, /plan_reviewer_phase: "exchange"/);
  assert.match(text, /\/api\/plan-reviewer-sessions\/:sessionId\/messages/);
}

// Mechanical reviewer rotation: the rule, its filters and the recovery paths.
{
  const fs = await import('node:fs');
  const text = fs.readFileSync(
    new URL('../.agents/skills/cretli-todo-refine-loop/references/round-protocol.md', import.meta.url),
    'utf8',
  );
  for (const needle of [
    'review_subject=plan', 'phase=independent', 'session=-', 'uncertified=unknown',
    'minimum `queued`', 'no row has an active status', 'latest\n   finished round', 'next_cursor',
    'force_new', 'Worked example', 'only plan write', 'Nothing else is written to the plan or to workflow state',
  ]) {
    assert.ok(text.includes(needle), `round-protocol lost: ${needle}`);
  }
}

// Fixture: the documented rotation procedure applied to RENDERED list text lines.
{
  const ACTIVE = new Set(['queued', 'starting', 'running', 'waiting_for_input', 'cancelling']);
  const parseLine = (line) => {
    const [status, id, model, ...rest] = line.trim().split(/\s+/);
    const tokens = Object.fromEntries(rest.map((t) => t.split('=')).map(([k, ...v]) => [k, v.join('=')]));
    return { status, id, model, ...tokens };
  };
  const selectExclusions = (lines, leaf) => {
    const rows = lines.map(parseLine).filter((r) => r.leaf === leaf
      && r.review_subject === 'plan' && r.phase === 'independent' && r.session && r.session !== '-');
    const rounds = new Map();
    for (const r of rows) {
      if (!rounds.has(r.session)) rounds.set(r.session, []);
      rounds.get(r.session).push(r);
    }
    const finished = [...rounds.entries()].map(([session, list]) => ({
      session, list, time: list.map((r) => r.queued).sort()[0],
    })).filter((r) => !r.list.some((row) => ACTIVE.has(row.status)));
    finished.sort((a, b) => (a.time === b.time ? (a.session < b.session ? 1 : -1) : (a.time < b.time ? 1 : -1)));
    const latest = finished[0];
    if (!latest) return [];
    const validFail = (r) => r.verdict === 'FAIL' && r.report === '1' && r.err === '0' && r.interrupt === '-';
    const excluded = [];
    for (const r of latest.list) {
      const otherFail = latest.list.some((o) => o !== r && validFail(o));
      if (r.verdict === 'PASS' && r.status !== 'interrupted' && otherFail) excluded.push(r.model);
      if (r.uncertified === 'true') excluded.push(r.model);
    }
    return excluded;
  };
  const row = (status, model, o = {}) => `${status} id-${model} ${model} verdict=${o.verdict || 'PASS'} review_subject=${o.subject || 'plan'}`
    + ` session=${o.session || 's1'} phase=${o.phase || 'independent'} uncertified=${o.unc || 'false'} leaf=${o.leaf || 'T'}`
    + ` outcome=success interrupt=${o.interrupt || '-'} err=${o.err || 0} report=${o.report ?? 1} queued=${o.queued || '2026-01-01T10:00:00Z'}`;
  assert.deepEqual(selectExclusions([row('completed', 'a'), row('completed', 'b', { verdict: 'FAIL' })], 'T'), ['a']);
  assert.deepEqual(selectExclusions([row('completed', 'a'), row('completed', 'b', { verdict: 'FAIL', err: 1 })], 'T'), []);
  assert.deepEqual(selectExclusions([row('completed', 'a'), row('completed', 'b', { verdict: 'FAIL', interrupt: 'x' })], 'T'), []);
  assert.deepEqual(selectExclusions([
    row('interrupted', 'a', { verdict: 'FAIL', interrupt: 'x' }), row('completed', 'b'), row('completed', 'c', { verdict: 'FAIL' }),
  ], 'T'), ['b']);
  for (const active of ['starting', 'waiting_for_input', 'cancelling']) {
    assert.deepEqual(selectExclusions([row(active, 'a'), row('completed', 'b', { verdict: 'FAIL' })], 'T'), []);
  }
  assert.deepEqual(selectExclusions([
    row('completed', 'a', { phase: 'exchange' }), row('completed', 'b', { verdict: 'FAIL', session: '-' }),
    row('completed', 'c', { verdict: 'FAIL', subject: 'other' }), row('completed', 'd', { verdict: 'FAIL', leaf: 'X' }),
  ], 'T'), []);
  assert.deepEqual(selectExclusions([
    row('completed', 'a', { session: 's1', queued: '2026-01-01T10:00:00Z' }),
    row('completed', 'b', { session: 's1', verdict: 'FAIL', queued: '2026-01-01T10:00:00Z' }),
    row('completed', 'c', { session: 's2', queued: '2026-01-01T11:00:00Z' }),
    row('completed', 'd', { session: 's2', verdict: 'FAIL', queued: '2026-01-01T11:00:00Z' }),
  ], 'T'), ['c']);
  assert.deepEqual(selectExclusions([
    row('completed', 'a', { session: 's1' }), row('completed', 'b', { session: 's1', verdict: 'FAIL' }),
    row('completed', 'c', { session: 's2' }), row('completed', 'd', { session: 's2', verdict: 'FAIL' }),
  ], 'T'), ['c']);
}

test('refine skill: conditional promotion, verify recovery and cursor rules', async () => {
  const skill = fs.readFileSync(path.join(skillsDir, 'cretli-todo-refine-loop', 'SKILL.md'), 'utf8');
  const protocol = fs.readFileSync(
    path.join(skillsDir, 'cretli-todo-refine-loop', 'references', 'round-protocol.md'),
    'utf8',
  );
  const flat = skill.replace(/\s+/g, ' ');
  assert.match(flat, /only when the start message contains no limit such as "do not change the todo status"/);
  assert.match(flat, /leave the status and state in the final report/);
  const { buildTodoRefineInitialPrompt } = await import('../lib/todo-agent.js');
  const prompt = buildTodoRefineInitialPrompt({ id: 't1', title: 'T', status: 'idea' }, 'c1');
  assert.ok(prompt.includes('do not change the todo status'));
  const flatProtocol = protocol.replace(/\s+/g, ' ');
  const fresh = flatProtocol.indexOf('A fresh result');
  const wait = flatProtocol.indexOf('while `verify_running`');
  const again = flatProtocol.indexOf('call `delegation_verify` again once');
  assert.ok(fresh >= 0 && fresh < wait && wait < again);
  assert.ok(flatProtocol.includes('no confirmation yet'));
  assert.match(flat, /copied verbatim from the previous response's `next_cursor`; never invent one/);
});

// cretli-todo: a short entry whose facts match the server's todo contract.
test('cretli-todo keeps a short entry and states the server contract', async () => {
  const dir = path.join(skillsDir, 'cretli-todo');
  const entry = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
  assert.ok(entry.trimEnd().split('\n').length <= 80, 'cretli-todo SKILL.md exceeds 80 lines');
  const refs = ['tools.md', 'tree.md', 'plan-and-decisions.md'];
  for (const name of refs) assert.ok(entry.includes(`(references/${name})`), `entry does not link ${name}`);
  const flat = [entry, ...refs.map((name) => fs.readFileSync(path.join(dir, 'references', name), 'utf8'))].join('\n').replace(/\s+/g, ' ');
  for (const needle of [
    'expected_updated_at', '`CONFLICT`', '`deferred`', 'deferred_until', 'deferred_reason', 'Never set it', '`todo.review`',
    'plan.approvedAt', '`sibling_index`', '`run_mode: parallel`', '## Leaf scope', 'disjoint', 'strictest',
    'track_downgrade_human_only', 'widget_show', 'decision_request', 'cretli-widget id=', 'pending_decision',
    'a plan PASS never closes a leaf', 'never approves a plan',
    'A review write does not change `updated_at`', '`planning: none` or `draft` does not require human approval',
    'Deferring a container cascades to its open descendants; restoring the container returns them to `idea`',
    '### `todo_create`', 'It does **not** accept `plan`, `body_append`, `watcher_phases`, `move_to_later`, `restore_to_tree` or `attachments_remove`',
  ]) {
    assert.ok(flat.includes(needle), `cretli-todo lost: ${needle}`);
  }
  // Statuses and patch keys named by the skill exist in the server.
  const { TODO_STATUSES } = await import('../lib/persist/todos-persist.js');
  assert.deepEqual(TODO_STATUSES, ['idea', 'ready', 'doing', 'done', 'deferred']);
  const source = fs.readFileSync(path.resolve(skillsDir, '..', '..', 'lib', 'mcp', 'builtin', 'todo-tools.js'), 'utf8');
  for (const key of ['body_append', 'deferred_until', 'deferred_reason', 'move_to_later', 'restore_to_tree', 'sibling_index', 'run_mode',
    'non_blocking', 'reviewer_pair', 'watcher_phases', 'source_todo_id', 'attachments_add', 'expected_updated_at']) {
    assert.ok(source.includes(key), `server has no todo key ${key}`);
  }
  // The patch schema must not offer the server-owned fields the skill forbids.
  assert.equal(/review: \{ type/.test(source.slice(source.indexOf("name: 'todo_update'"))), false);
  assert.equal(/approvedAt: \{ type/.test(source), false);
});

// The refine loop reuses the shared delegation procedure and points only at real places.
test('refine loop points at the shared delegation references that own each step', () => {
  const loopDir = path.join(skillsDir, 'cretli-todo-refine-loop');
  const files = [path.join(loopDir, 'SKILL.md'), path.join(loopDir, 'references', 'round-protocol.md')];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(/`((?:\.\.\/)+[\w./-]+\.md)`/g)) {
      assert.ok(fs.existsSync(path.resolve(path.dirname(file), match[1])), `${path.basename(file)} -> ${match[1]}`);
    }
  }
  const flat = files.map((file) => fs.readFileSync(file, 'utf8')).join('\n').replace(/\s+/g, ' ');
  for (const needle of ['references/delegation-cycle.md', 'references/ratings.md', 'references/recovery.md', 'references/model-picking.md']) {
    assert.ok(flat.includes(needle), `refine loop does not use ${needle}`);
  }
  assert.equal(flat.includes('("No silent fallback to local subagents")'), false, 'stale heading pointer');
  assert.equal(/wait, verdict → next\s+step/.test(flat), false);
  assert.match(flat, /"No silent fallback" paragraph of `cretli-multi-harness`/);
  // The shared files really hold what the loop delegates to them.
  const shared = (name) => fs.readFileSync(path.join(skillsDir, 'cretli-multi-harness', 'references', name), 'utf8');
  assert.match(shared('delegation-cycle.md'), /## Wait/);
  assert.match(shared('delegation-cycle.md'), /delegation_ack/);
  assert.match(shared('ratings.md'), /caught_bug/);
  assert.match(shared('recovery.md'), /One\*\* infra retry/);
  assert.match(fs.readFileSync(path.join(skillsDir, 'cretli-multi-harness', 'SKILL.md'), 'utf8'), /\*\*No silent fallback:\*\*/);
});

// Plan review and code review stay apart; skills never write server-owned fields.
test('plan review skills never write review or approvedAt and keep code review separate', () => {
  const read = (...parts) => fs.readFileSync(path.join(skillsDir, ...parts), 'utf8').replace(/\s+/g, ' ');
  const loop = read('cretli-todo-refine-loop', 'SKILL.md');
  assert.match(loop, /never sets `plan\.approvedAt`/);
  assert.match(loop, /`todo\.review` is server-owned: never write it with `todo_update`/);
  assert.match(loop, /A plan PASS is not a code review and never closes an implementation leaf/);
  assert.match(loop, /Every review start passes `review_subject: "plan"`/);
  for (const file of fs.readdirSync(skillsDir)) {
    const dir = path.join(skillsDir, file);
    if (!['cretli-todo', 'cretli-todo-refine-loop'].includes(file)) continue;
    const walk = (current) => {
      for (const item of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, item.name);
        if (item.isDirectory()) walk(full);
        else if (item.name.endsWith('.md')) {
          // No example patch may carry a review or approval value.
          assert.equal(/patch:\s*\{[^}]*(review|approvedAt|approvedBy)\s*:/.test(fs.readFileSync(full, 'utf8')), false, full);
        }
      }
    };
    walk(dir);
  }
});

// Instruction-content contract: checks that the skill text states each rule the prompt relies on
// (session, revision, modes, rotation, pairs, one round, extra round, re-review, verify, status
// ban). It does not execute the loop.
test('refine loop instructions state session, revision, modes, rotation, pair, full loop and extra round', () => {
  const read = (...parts) => fs.readFileSync(path.join(skillsDir, 'cretli-todo-refine-loop', ...parts), 'utf8').replace(/\s+/g, ' ');
  const loop = read('SKILL.md');
  const protocol = read('references', 'round-protocol.md');
  // Full loop: the six steps of a round run in order.
  const steps = ['**Prepare the version session**', '**Pick two reviewers**', '**Start both reviews**', '**Wait, read, verify, ack, rate**', '**Judge the findings**', '**Rewrite the plan**']
    .map((marker) => loop.indexOf(marker));
  assert.ok(steps.every((index) => index >= 0) && steps.every((index, i) => i === 0 || index > steps[i - 1]), 'round steps out of order');
  assert.match(loop, /do \*\*not\*\* ask "shall I run the next round\?"/);
  // Session from the prompt and revision change.
  assert.match(loop, /The prompt carries the cooperation mode and, when the server already opened one, a plan-reviewer session id for the current plan revision: use that id for the first round, and prepare a new session \(`reviewer_session`\) after every plan rewrite/);
  assert.doesNotMatch(loop, /not a session id/);
  // Human-resumed round: exactly one round, unchanged plan, session from the prompt, no plan save.
  assert.match(loop, /## Human-resumed round/);
  assert.match(loop, /run exactly one round on the unchanged plan, using the session id from the prompt\. Do not save or edit the plan, do not open another session, then report/);
  assert.match(protocol, /Never reuse a session id after a plan change; ask `reviewer_session` again/);
  assert.match(protocol, /Preserve the requested cooperation mode across all versions/);
  assert.match(protocol, /`stale`, reload the canonical plan and prepare its session before retrying/);
  // Cooperation modes.
  assert.match(loop, /cooperation_mode: <mode from prompt, default independent>/);
  assert.match(protocol, /Exchange mode: wait until the session phase is `exchange` before starting delegations with `plan_reviewer_phase: "exchange"`\. Collaborative mode:/);
  assert.match(protocol, /`plan_reviewer_phase: "independent"`/);
  // Rotation and pair policy.
  assert.match(protocol, /Keep one reviewer whose FAIL drove this revision/);
  assert.match(protocol, /reviewer_pair_enabled` \+ two `reviewer_pair_members`/);
  assert.match(protocol, /excludes above still\s+win/);
  // Exactly one additional round, only through a plan save.
  assert.match(protocol, /Extra round on an unchanged plan version/);
  assert.match(protocol, /A closed session cannot be reopened by calling `reviewer_session` again/);
  assert.match(protocol, /requires a plan save/);
  assert.match(protocol, /This is the only plan write the rotation procedure allows/);
  assert.match(loop, /for one extra round/);
  // Re-review without edits is not a new round on the same session.
  assert.match(protocol, /Earlier reviews become stale by design/);
  // Required verify and the ban on a status change from the prompt.
  assert.match(protocol, /A PASS with missing verify does not count, and the plan review state is `unknown` \(`verify_missing`\), not `failed`, until verify runs/);
  assert.match(loop, /only when the start message contains no limit such as "do not change the todo status"/);
  assert.match(loop, /It never sets `plan\.approvedAt`/);
});

test('cretli-integrate: a short entry routes each mode to its own reference and keeps the hard rules', () => {
  const dir = path.join(skillsDir, 'cretli-integrate');
  const entry = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
  const flat = entry.replace(/\s+/g, ' ');
  assert.ok(entry.trimEnd().split('\n').length <= 80, 'SKILL.md exceeds 80 lines');
  const references = fs.readdirSync(path.join(dir, 'references')).filter((name) => name.endsWith('.md')).sort();
  assert.deepEqual(references, ['batch.md', 'common-rules.md', 'git-branch.md', 'limits.md', 'smart-merge.md', 'verify.md']);
  for (const name of references) assert.ok(entry.includes(`(references/${name})`), `SKILL.md does not link references/${name}`);
  for (const mode of ['`smart-merge`', '`git-branch`', '`verify`', 'bulk batch (`integrate_next`)']) assert.ok(entry.includes(mode), mode);
  for (const sentence of [
    'Starting the action is the user\'s attestation for this one integration; it never extends to anything else.',
    'Never push, `reset --hard`, force anything, stash, or discard local changes.',
    'Never delete the worktree or its branch.',
    'Unrelated uncommitted files, other people\'s staged entries and foreign hunks are not yours: leave them untouched.',
    'a path with foreign content or a merge or rebase in progress means stop and report, change nothing.',
    'Commits that landed after the base are not a blocker: merge them three-way by intent.',
    'Never confirm integration when the task change is not in HEAD or a commit failed.',
    'report first, confirm second, and only after you saw the change in HEAD.',
    'Ambiguity about scope, hashes, intent or which hunks are yours: stop and report the path and the reason. Do not guess.',
    'Server hints in a prompt are unverified. Check Git yourself.',
  ]) assert.ok(flat.includes(sentence), `SKILL.md lost: ${sentence}`);
});

test('cretli-integrate references state scope, hash, foreign-change, report-before-confirm, proof and stop rules', () => {
  const read = (name) => fs.readFileSync(path.join(skillsDir, 'cretli-integrate', 'references', name), 'utf8').replace(/\s+/g, ' ');
  const expectations = {
    'common-rules.md': [
      'Only paths the task authorized may be touched: `files[].path` and `files[].oldPath` of the scope file (a rename has both).',
      'hash the patch yourself (`sha256sum <patch>`) and compare with `patchSha256`.',
      'A mismatch means the patch changed after the scope was written: the scope file does not authorize anything and nothing is applied from that patch.',
      'Three places can hold someone else\'s edits: commits that landed after the worktree base, uncommitted working-tree edits, and the index (staged edits). All three survive.',
      'Uncommitted and staged foreign work is never merged: a task path is either clean or you stop.',
      'Never use `git add -A`, `git add .`, `git commit -a`, `git stash`, `git reset`, `git checkout -- <path>`, `git restore` or `git push`.',
      '### Commit of the clean task paths',
      'git --literal-pathspecs commit -m "<message>" -- PATHS',
      'The server answers `not_ready` once it is no longer awaiting, for example after a confirm.',
      'A leaf checkpoint commit on a worktree branch, a patch file or a worktree state is not proof of presence in HEAD.',
      'A todo with changed files is never `no_code`.',
      'the scope cannot be established (no trusted patch and no worktree);',
      'on task paths that are clean in the main folder, do the three-way merge (step 3b).',
      'never take one side wholesale',
    ],
    'smart-merge.md': [
      'You apply and commit only task paths that are clean in the main folder',
      'a task path (also the old side of a rename) has any staged, unstaged, untracked or ignored entry',
      'Never `git add -A`, `git add .` or `git commit -a`, never a path outside the scope.',
      'Order of the prompt\'s finish steps: commit, report, confirm.',
      'On `merged` only, with the change in HEAD:',
    ],
    'git-branch.md': [
      'Do not call `todo_integration` in this mode.',
      'Nothing may stay uncommitted in the worktree.',
      '`git merge --no-ff <branch>`',
      'no `reset --hard`, no force, no deleting the worktree or its branch.',
    ],
    'verify.md': [
      'Never conclude "missing" from a path or commit search alone.',
      'A todo whose work is visible in the repository is not `no_code`.',
      'do not confirm; explain what is missing',
    ],
    'batch.md': [
      '`pending_confirm`: finish the confirmation and repeat the same report;',
      'the third consecutive one fails the entry as `unconfirmed`.',
      '`stop`: stop immediately and do nothing else',
    ],
    'limits.md': [
      'It does not run this skill.',
      'It never pushes, merges, rebases, resets or cherry-picks.',
      'It is not a parent commit, not a push and not proof of integration.',
      'A tree leaf closes `done` without its own integration; the work waits for root-level integration.',
    ],
  };
  for (const [name, sentences] of Object.entries(expectations)) {
    const text = read(name);
    for (const sentence of sentences) assert.ok(text.includes(sentence), `${name} lost: ${sentence}`);
  }
});

test('cretli-integrate batch.md matches the protocol the batch prompt and entry rules send', () => {
  const batchDoc = fs.readFileSync(path.join(skillsDir, 'cretli-integrate', 'references', 'batch.md'), 'utf8');
  const batch = { id: 'batch-1', epoch: 1, workspaceFolder: '/workspace', baseUrl: 'https://127.0.0.1:3011', entries: [{ mode: 'verify', title: 'finished', todoId: 'todo-1' }] };
  const wrapper = buildBatchWrapperPrompt(batch, 'secret');
  const errors = wrapper.match(/An ([a-z_]+(?: \/ [a-z_]+)+) error/)?.[1].split(' / ') || [];
  assert.ok(errors.length >= 5, 'the wrapper lists the stop errors');
  for (const error of errors) assert.ok(batchDoc.includes(`\`${error}\``), `batch.md does not name the stop error ${error}`);
  for (const action of ['entry', 'pending_confirm', 'stop', 'resolved']) assert.ok(batchDoc.includes(`\`${action}\``), action);
  for (const outcome of ['merged', 'verified', 'no_code', 'failed']) assert.ok(batchDoc.includes(`\`${outcome}\``), outcome);
  const flatDoc = batchDoc.replace(/\s+/g, ' ');
  const smartRules = buildEntryRules('smart-merge');
  const verifyRules = buildEntryRules('verify');
  for (const tool of ['smart_merge_report', 'integrate_next', 'todo_integration']) {
    assert.ok(smartRules.includes(tool), `server smart-merge rules no longer name ${tool}`);
    assert.ok(flatDoc.includes(tool), `batch.md does not name ${tool}`);
  }
  assert.match(verifyRules, /There is no smart_merge_report for a verify entry\./);
  assert.ok(flatDoc.includes('There is no `smart_merge_report` for it.'));
  assert.ok(flatDoc.includes('Smart-merge entry: commit the listed task paths unless already in HEAD,'));
});

test('cretli-integrate stays self-contained: no pointer to repository docs', () => {
  const dir = path.join(skillsDir, 'cretli-integrate');
  const files = [path.join(dir, 'SKILL.md'), ...fs.readdirSync(path.join(dir, 'references')).map((name) => path.join(dir, 'references', name))];
  for (const file of files) assert.equal(/\bdocs\/[\w./-]+\.md/.test(fs.readFileSync(file, 'utf8')), false, `${path.basename(file)} points at repo docs`);
});

test('cretli-integrate commit procedure: no script, clean paths only, stops on foreign content, no destructive undo', () => {
  const dir = path.join(skillsDir, 'cretli-integrate', 'references');
  const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8').replace(/\s+/g, ' ');
  assert.equal(fs.existsSync(path.join(dir, 'isolated-commit.sh')), false, 'the script was removed');
  const common = read('common-rules.md');
  for (const needle of [
    'git --literal-pathspecs status --porcelain=v1 --untracked-files=all --ignored=matching -- PATHS',
    'git apply --check --include=P1 --include=P2 ... PATCH',
    'git --literal-pathspecs rm -q --cached --',
    'git --literal-pathspecs commit -m "<message>" -- PATHS',
    'The `status` must print nothing',
    'If you stop or something fails after step 3 started',
    'git apply --3way --include=P1 --include=P2 ... PATCH',
    'git --literal-pathspecs ls-files -u -- PATHS',
    'do not try to undo it',
  ]) assert.ok(common.includes(needle), `common-rules.md lost ${needle}`);
  const smart = read('smart-merge.md');
  assert.ok(smart.includes('Report `failed` and change nothing when:'));
  assert.ok(smart.includes('a merge, rebase, cherry-pick or revert is in progress'));
  const verify = read('verify.md');
  assert.ok(verify.includes('equals exactly what the verified task patch produces from HEAD'));
  assert.ok(verify.includes('cmp -s -- "$D/$P" "$P"') && verify.includes('git -c core.autocrlf=false apply'));
  for (const name of ['smart-merge.md', 'batch.md', 'verify.md']) {
    assert.ok(read(name).includes('common-rules.md'), `${name} points at the shared commit procedure`);
  }
  const branch = read('git-branch.md');
  assert.ok(branch.includes('git status --porcelain') && branch.includes('separate unrelated edits first'));
  const limits = read('limits.md');
  assert.ok(limits.includes('The agent modes never merge a mixed scoped file'));
});

test('backticked and linked references resolve, also across skills', () => {
  assert.deepEqual(findBrokenReferences(skillsDir), []);
});

test('every scenario file exists and the named scenario is shorter than at the baseline', () => {
  for (const scenario of SCENARIOS) {
    for (const file of scenario.after) assert.ok(fs.existsSync(path.join(skillsDir, file)), `${scenario.id}: ${file}`);
  }
  const rows = new Map(measureScenarios().map((row) => [row.id, row]));
  for (const id of ['named entry only', 'named']) assert.ok(rows.get(id).after < rows.get(id).before, id);
  // loop and Watcher cycle are measured and recorded only, not bounded.
  assert.ok(rows.get('loop').after > 0 && rows.get('Watcher cycle').after > 0);
});

test('the stored baseline sizes match the baseline commit', (t) => {
  // Shallow clones do not carry the commit; the comparison above still runs.
  if (readBaseline(SCENARIOS[0].before[0]) === null) return t.skip(`${BASELINE_COMMIT} is not available`);
  for (const scenario of SCENARIOS) {
    const size = scenario.before.reduce((sum, file) => sum + readBaseline(file).length, 0);
    assert.equal(BASELINE_SIZES[scenario.id], size, scenario.id);
  }
});
