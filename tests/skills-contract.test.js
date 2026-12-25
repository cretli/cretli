/**
 * Contract guards between the orchestration skills (`cretli-multi-harness`,
 * `cretli-watcher`) and the server: the codes and limits they name must exist,
 * and they must stay self-contained (other projects receive the skill folders,
 * not `docs/`).
 */

import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseSync } from '@babel/core';
import { isQueueableDelegationConflict } from '../lib/delegation-width.js';
import { DELEGATION_STATUSES, isTerminalDelegationStatus } from '../lib/delegation-status.js';
import { buildTodoFullOrchestratorPrompt, buildTodoRefineInitialPrompt } from '../lib/todo-agent.js';
import { buildWorkspaceWatcherCyclePromptPlan } from '../lib/workspace-watcher-prompt.js';
import {
  NON_TOOL_IDENTIFIERS,
  SKILLS_DIR,
  extractToolCalls,
  findBrokenReferences,
  findSkillToolProblems,
  findToolProblems,
  loadCatalogTools,
  markdownFiles,
} from '../scripts/check-skills.js';

const root = path.resolve(import.meta.dirname, '..');
const skillDir = path.join(root, '.agents', 'skills', 'cretli-multi-harness');
const referencesDir = path.join(skillDir, 'references');
const entry = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
const references = fs.readdirSync(referencesDir).filter((name) => name.endsWith('.md'));
const watcherDir = path.join(root, '.agents', 'skills', 'cretli-watcher');
const allText = [
  entry,
  ...references.map((name) => fs.readFileSync(path.join(referencesDir, name), 'utf8')),
  fs.readFileSync(path.join(watcherDir, 'SKILL.md'), 'utf8'),
  ...fs.readdirSync(path.join(watcherDir, 'references'))
    .map((name) => fs.readFileSync(path.join(watcherDir, 'references', name), 'utf8')),
].join('\n');

/**
 * @param {unknown} node
 * @param {Set<string>} out
 */
function collect(node, out) {
  if (Array.isArray(node)) {
    for (const child of node) collect(child, out);
    return;
  }
  if (!node || typeof node !== 'object' || typeof node.type !== 'string') return;
  if (node.type === 'StringLiteral') out.add(node.value);
  if (node.type === 'TemplateElement') out.add(String(node.value.cooked || ''));
  if (node.type === 'ObjectProperty' && node.key.type === 'Identifier') out.add(node.key.name);
  for (const [key, child] of Object.entries(node)) {
    if (!/comments$/i.test(key) && child && typeof child === 'object') collect(child, out);
  }
}

/**
 * Identifiers the server really uses: string literals and property names from
 * the parsed sources, so a code mentioned only in a comment or in prose does not
 * count.
 *
 * @param {string} dir
 * @param {Set<string>} [out]
 * @returns {Set<string>}
 */
function codeIdentifiers(dir, out = new Set()) {
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name);
    if (item.isDirectory()) {
      codeIdentifiers(full, out);
      continue;
    }
    if (!/\.(js|ts)$/.test(item.name)) continue;
    const ast = parseSync(fs.readFileSync(full, 'utf8'), {
      babelrc: false,
      configFile: false,
      filename: full,
      parserOpts: { plugins: full.endsWith('.ts') ? ['typescript'] : [] },
    });
    collect(ast, out);
  }
  return out;
}

test('the entry stays short and links every reference directly', () => {
  assert.ok(entry.trimEnd().split('\n').length <= 80, 'SKILL.md exceeds 80 lines');
  for (const name of references) {
    assert.ok(entry.includes(`(references/${name})`), `SKILL.md does not link references/${name}`);
  }
});

test('refusal and queue codes named by the skill exist in the server', () => {
  const server = codeIdentifiers(path.join(root, 'lib'));
  const codes = [
    'queue_full', 'workspace_busy', 'global_limit', 'tree_slot_limit', 'nested_delegation_denied',
    'tree_budget_exceeded', 'workflow_budget_exhausted', 'workflow_rounds_exhausted', 'same_findings',
    'active_delegation_exists', 'review_fanout_full', 'parallel_implement_fanout_full',
    'automatic_start_requires_pick', 'automatic_pick_rejected', 'fallback_requires_new_pick',
    'fallback_not_allowed', 'fallback_already_used', 'review_not_independent',
    'review_recheck_no_material_change', 'verify_failed_before_review', 'verify_pending',
    'leaf_id_required_for_session_reuse', 'idempotency_conflict', 'interrupted_no_retry',
    'interrupted_retry_exhausted', 'invalid_fallback', 'review_uncertified', 'MODEL_UNAVAILABLE',
    'adapter_timeout', 'adapter_incomplete', 'adapter_no_verdict', 'run_deadline_exceeded',
    'server_restart', 'reviewer_timeout', 'cost_ceiling', 'cancel_unconfirmed',
    'reuse_not_pool_member', 'pair_duplicate_reviewer', 'pair_unsatisfiable',
    'fixed_pair_unavailable', 'fixed_pair_member_replaced', 'no_independent_reviewer',
    'diverse_harness_shortfall', 'self_model_rating_denied', 'contradictory_rating',
    'review_verdict_required', 'child_running', 'review_missing', 'review_gate_exhausted',
    'takeover_watcher_cycle_active', 'tree_owned_by_live_orchestrator',
    'watcher_held_by_orchestrator', 'plan_rereview', 'phase_disabled',
  ];
  for (const code of codes) {
    assert.ok(allText.includes(code), `skill no longer documents ${code}`);
    assert.ok(
      server.has(code) || [...server].some((literal) => literal.startsWith(`${code}:`)),
      `skill names a code the server does not have: ${code}`,
    );
  }
});

test('the skill separates queued conflicts from hard refusals like the server', () => {
  const parallelism = fs.readFileSync(path.join(referencesDir, 'parallelism.md'), 'utf8');
  const [queuedSection, hardSection] = parallelism.split('## Hard refusals');
  for (const code of ['active_delegation_exists', 'review_fanout_full', 'parallel_implement_fanout_full']) {
    assert.equal(isQueueableDelegationConflict(code), true, code);
    assert.ok(queuedSection.includes(code), `${code} missing from the queued table`);
  }
  for (const code of ['queue_full', 'workspace_busy', 'global_limit', 'tree_slot_limit']) {
    assert.equal(isQueueableDelegationConflict(code), false, code);
    assert.ok(hardSection.includes(code), `${code} missing from the hard refusals`);
  }
});

test('operational instructions do not depend on repository docs or volatile data', () => {
  assert.equal(/\bdocs\/[\w./-]+\.md/.test(allText), false, 'a skill file points at repo docs');
  assert.equal(/waited_ms|Trial log/.test(allText), false, 'timeout trials belong in docs/skill-maintenance.md');
  const modelIds = /\b(gpt-\d|o[34]-mini|claude-(opus|sonnet|haiku|fable)-|(opus|sonnet|haiku)-\d|gemini-\d|deepseek-(chat|reasoner|[rv]\d)|qwen\d|kimi-k|glm-\d|grok-\d|llama-\d|codestral|mistral-(large|medium|small))/i;
  assert.equal(modelIds.test(allText), false, 'model ids drift');
  assert.equal(/quality \.\d|cost \.\d/.test(allText), false, 'weights drift');
});

test('codes and fields named by cretli-integrate exist in the server', () => {
  const dir = path.join(root, '.agents', 'skills', 'cretli-integrate');
  const text = [path.join(dir, 'SKILL.md'), ...fs.readdirSync(path.join(dir, 'references')).map((name) => path.join(dir, 'references', name))]
    .map((file) => fs.readFileSync(file, 'utf8')).join('\n');
  const server = codeIdentifiers(path.join(root, 'lib'));
  const names = [
    'detached_head', 'branch_missing', 'same_branch', 'worktree_missing', 'dirty_workspace', 'merge_in_progress', 'workspace_busy',
    'nothing_committed', 'worktree_uncommitted', 'not_merged', 'git_merge_unverified', 'smart_merge_failed',
    'not_done', 'worktree_live', 'descendants_awaiting', 'integration_ready', 'already_integrated', 'reason_required',
    'patch_invalid', 'head_changed', 'integration_conflict', 'protected_workspace_change', 'protected_workspace_index_lock',
    'protected_workspace_symlink', 'unsupported_symlink', 'WORKTREE_GIT_FAILED', 'worktree_changes_not_integrated', 'target_commit_not_on_branch',
    'target_ref_missing', 'integration_locked', 'unconfirmed', 'no_code_with_changes', 'pending_confirm', 'not_ready',
    'invalid_token', 'stale_epoch', 'unknown_entry', 'stale_attempt', 'entry_not_running', 'batch_paused',
    'autoIntegrate', 'autoIntegrateMaxPerHour', 'autoIntegrateMaxFailures', 'patchSha256', 'scopeUnavailable',
  ];
  for (const name of names) {
    assert.ok(text.includes(name), `cretli-integrate no longer documents ${name}`);
    assert.ok(
      server.has(name) || [...server].some((literal) => literal.startsWith(`${name}:`)),
      `cretli-integrate names something the server does not have: ${name}`,
    );
  }
});

test('cretli-integrate mode names match the modes the server prompts ask for', () => {
  const source = ['lib/workspace-watcher-integration.js', 'lib/worktree-merge.js']
    .map((file) => fs.readFileSync(path.join(root, file), 'utf8')).join('\n');
  const modes = [...source.matchAll(/Run the skill @cretli-integrate in mode ([a-z-]+)/g)].map((match) => match[1]).sort();
  assert.deepEqual(modes, ['git-branch', 'smart-merge', 'verify']);
  for (const mode of modes) {
    assert.ok(fs.existsSync(path.join(root, '.agents', 'skills', 'cretli-integrate', 'references', `${mode}.md`)), mode);
    const entry = fs.readFileSync(path.join(root, '.agents', 'skills', 'cretli-integrate', 'SKILL.md'), 'utf8');
    assert.ok(entry.includes(`\`${mode}\``), `SKILL.md does not route mode ${mode}`);
  }
});

const catalog = await loadCatalogTools();
const skillTexts = markdownFiles(SKILLS_DIR).map((file) => fs.readFileSync(file, 'utf8'));

test('every tool name and example argument in every skill matches the MCP catalog', () => {
  assert.deepEqual(findSkillToolProblems(SKILLS_DIR, catalog), []);
  const calls = skillTexts.flatMap(extractToolCalls).filter((call) => catalog.has(call.name));
  assert.ok(calls.length >= 30, `only ${calls.length} example calls parsed; the check went blind`);
});

test('every model_pick example for a review names its review_subject', () => {
  const reviews = skillTexts.flatMap(extractToolCalls)
    .filter((call) => call.name === 'model_pick' && /role:\s*["']review["']/.test(call.args));
  assert.ok(reviews.length >= 4, `only ${reviews.length} review picks parsed; the check went blind`);
  for (const call of reviews) assert.match(call.args, /\breview_subject\b/, `model_pick(${call.args})`);
});

test('the non-tool identifier list holds no tool and no unused entry', () => {
  const all = skillTexts.join('\n');
  for (const name of NON_TOOL_IDENTIFIERS) {
    assert.equal(catalog.has(name), false, `${name} is a real tool`);
    assert.ok(all.includes(name), `${name} is no longer used by any skill`);
  }
});

test('negative: a removed tool, a wrong argument and a broken cross-reference fail the checks', () => {
  const problems = (text) => findToolProblems(text, catalog, 'x.md');
  assert.deepEqual(problems('call `delegation_poll` now'), ['x.md: unknown tool delegation_poll']);
  assert.deepEqual(problems('delegation_poll({ ids })'), ['x.md: unknown tool delegation_poll']);
  assert.deepEqual(problems('delegation_wait({ delegation_ids, until: "all" })'), ['x.md: delegation_wait: unknown argument delegation_ids']);
  assert.deepEqual(problems('todo_update({ patch: { approvedAt: "now" } })'), ['x.md: todo_update.patch: unknown argument approvedAt']);
  assert.deepEqual(problems('delegation_start({ review_subject: "diff" })'), ['x.md: delegation_start: review_subject does not accept "diff"']);
  assert.deepEqual(problems('`todo_list state=deferred`'), ['x.md: todo_list: unknown argument state']);
  assert.deepEqual(problems('delegation_wait({ ids, until: "all" })'), []);

  // Single and double quotes are read alike, for keys and values.
  for (const quote of ['"', "'"]) {
    const q = (word) => `${quote}${word}${quote}`;
    assert.deepEqual(problems(`delegation_start({ review_subject: ${q('diff')} })`), ['x.md: delegation_start: review_subject does not accept "diff"']);
    assert.deepEqual(problems(`delegation_wait({ ${q('delegation_ids')}: ids })`), ['x.md: delegation_wait: unknown argument delegation_ids']);
    assert.deepEqual(problems(`delegation_start({ review_subject: ${q('a}, b')} })`), ['x.md: delegation_start: review_subject does not accept "a}, b"']);
    assert.deepEqual(problems(`\`delegation_start review_subject=${q('diff')}\``), ['x.md: delegation_start: review_subject does not accept "diff"']);
    assert.deepEqual(problems(`delegation_start({ review_subject: ${q('code')} })`), []);
  }
  assert.deepEqual(problems('delegation_wait({ ids, ???: 1 })'), ['x.md: delegation_wait: unrecognized field ???: 1']);
  assert.deepEqual(problems("delegation_wait({ ids: <the chat's jobs>, until: \"all\" })"), []);

  // Arrays of values and of objects are checked too.
  assert.deepEqual(problems('delegation_rate({ delegation_id, score: 5, tags: ["great", "nice"] })'), ['x.md: delegation_rate: tags does not accept "nice"']);
  assert.deepEqual(problems('todo_update({ patch: { reviewer_pair: { members: [{ harness, modle }] } } })'), ['x.md: todo_update.patch.reviewer_pair.members: unknown argument modle']);

  // An argument name is not a tool, except where it is documented in call form.
  assert.deepEqual(problems('idempotency_key { a }'), ['x.md: unknown tool idempotency_key']);
  assert.deepEqual(problems('scope_request { files }'), []);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-skill-links-'));
  try {
    fs.cpSync(SKILLS_DIR, dir, { recursive: true });
    assert.deepEqual(findBrokenReferences(dir), []);
    fs.rmSync(path.join(dir, 'cretli-watcher', 'references', 'cycle.md'));
    assert.ok(findBrokenReferences(dir).includes(`${path.join('cretli-watcher', 'SKILL.md')} -> references/cycle.md`));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('negative: a renamed tool fails the check under every spelling', () => {
  for (const [former, current] of [['workspace_memory_add', 'wmem_add'], ['workspace_watcher_show', 'watcher_show']]) {
    const expected = [`x.md: renamed tool ${former}, use ${current}`];
    for (const text of [`call \`${former}\``, `${former}({})`, `mcp__cretli__${former}`]) {
      assert.deepEqual(findToolProblems(text, catalog, 'x.md'), expected, text);
    }
  }
});

test('negative: a link resolves from its own file and must stay inside the skills directory', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-skill-scope-'));
  try {
    const dir = path.join(base, 'skills');
    const references = path.join(dir, 'demo', 'references');
    fs.mkdirSync(references, { recursive: true });
    fs.writeFileSync(path.join(base, 'outside.md'), '');
    fs.writeFileSync(path.join(references, 'b.md'), '');
    fs.writeFileSync(path.join(references, 'a.md'), '`references/b.md` [ok](b.md)');
    assert.deepEqual(findBrokenReferences(dir), []);
    fs.writeFileSync(path.join(references, 'a.md'), '[x](references/b.md) [y](../../../outside.md)');
    const file = path.join('demo', 'references', 'a.md');
    assert.deepEqual(findBrokenReferences(dir), [
      `${file} -> references/b.md`,
      `${file} -> ../../../outside.md (outside the skills directory)`,
    ]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('delegation states named by the skills are the server states', () => {
  const read = (name) => fs.readFileSync(path.join(referencesDir, name), 'utf8').replace(/\s+/g, ' ');
  const names = (sentence) => [...sentence.matchAll(/`([a-z_]+)`/g)].map((match) => match[1]).sort();
  const terminal = /Terminal statuses are ([^.]+)\./.exec(read('delegation-cycle.md'))[1];
  assert.deepEqual(names(terminal), DELEGATION_STATUSES.filter((status) => isTerminalDelegationStatus(status)).sort());
  const protocol = fs.readFileSync(path.join(root, '.agents', 'skills', 'cretli-todo-refine-loop', 'references', 'round-protocol.md'), 'utf8');
  const active = /\((`queued`[^)]+)\)/.exec(protocol.replace(/\s+/g, ' '))[1];
  assert.deepEqual(names(active), DELEGATION_STATUSES.filter((status) => !isTerminalDelegationStatus(status)).sort());
});

test('the real Watcher, orchestrator and refine prompts use catalog tools and existing skills', () => {
  const watcher = (extra) => buildWorkspaceWatcherCyclePromptPlan({
    workspaceFolder: '/w', watcher: { policy: { requirePlanApproval: true } }, decision: {},
    todo: { id: 'leaf', title: 'leaf' }, ...extra,
  }).prompt;
  const todo = { id: 't1', title: 'T', status: 'idea' };
  const prompts = {
    implement: watcher({}),
    planOnly: watcher({ decision: { kind: 'plan_gate', planOnly: true, planTargetId: 'root' } }),
    rereview: watcher({ decision: { planOnly: true, planTargetId: 'root', planRereview: { holderId: 'root' } } }),
    worktree: watcher({ executionMode: 'worktree' }),
    sensitive: watcher({ decision: { effectiveTrack: 'sensitive' } }),
    orchestrator: buildTodoFullOrchestratorPrompt(todo, 'c1'),
    refine: buildTodoRefineInitialPrompt(todo, 'c1'),
  };
  for (const [name, prompt] of Object.entries(prompts)) {
    assert.deepEqual(findToolProblems(prompt, catalog, name), []);
    for (const match of prompt.matchAll(/(?:@|\()(cretli-[a-z-]+)(?: skill)?/g)) {
      if (!match[0].startsWith('@') && !match[0].endsWith(' skill')) continue;
      assert.ok(fs.existsSync(path.join(SKILLS_DIR, match[1], 'SKILL.md')), `${name} names ${match[1]}`);
    }
  }
  // The variants the Watcher skill routes on are the ones the server renders.
  const cycle = fs.readFileSync(path.join(watcherDir, 'references', 'cycle.md'), 'utf8');
  for (const [name, marker] of [['planOnly', 'PLAN ONLY'], ['rereview', 'PLAN RE-REVIEW ONLY']]) {
    assert.ok(prompts[name].includes(marker), `${name} prompt lost ${marker}`);
    assert.ok(cycle.includes(`\`${marker}\``), `cycle.md does not route ${marker}`);
  }
});
