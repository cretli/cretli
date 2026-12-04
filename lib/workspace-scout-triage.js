/**
 * Todo-hygiene Scout ("Porządki w todo", docs/configurable-scouts.md): for a candidate of the deterministic
 * triage queue (stage 1, `workspace-watcher-triage-signals.js`) it collects read-only evidence about the todo tree
 * (`todoTrees` source), and on submit it turns the Scout's decision proposal into a `triage_proposal` card
 * (stage 2, `lib/decisions/triage-proposal.js`).
 *
 * Trust split:
 * - The Scout chat is read-only (host policy, `workspace-scout-read-only.js`). It never creates a card itself; it
 *   returns the proposal through its own `scout_findings submit` protocol as an entry with
 *   `kind: "triage_proposal"`.
 * - The server validates the proposal shape here and the action packages against the stage-2 allowlist
 *   (`validateTriageProposal`), checks that the todo is a live queue candidate, applies the per-run / per-day budget
 *   and the one-open-card-per-todo dedupe, and only then creates the card.
 *
 * Evidence collection only runs read-only Git commands (`log`, `ls-tree`, `rev-parse`) through the Scout Git
 * runner (`workspace-scout-git.js`), which pins `safe.directory` to the selected checkout.
 */

import { listDecisions } from './decisions/decision-store.js';
import {
  TRIAGE_PROPOSAL_KIND,
  createTriageProposalCard,
  validateTriageProposal,
} from './decisions/triage-proposal.js';
import { DECISION_CONTEXT_HEADINGS, DECISION_CONTEXT_SECTIONS } from './decisions/decision-context.js';
import { summarizeTodoIntegration } from './todo-integration-read.js';
import { normalizeTriageQueue, normalizeTriageThresholds } from './workspace-watcher-triage-config.js';

/** Scout profile source id that enables todo-tree evidence collection. */
export const TODO_TREES_SOURCE = 'todoTrees';
/** Result type inside `scout_findings submit` that carries a decision proposal instead of a finding. */
export const TRIAGE_SCOUT_RESULT_KIND = 'triage_proposal';
/** Producer label stored on cards created from a Scout proposal. */
export const TRIAGE_SCOUT_PRODUCER = 'scout';
/** Evidence kinds a proposal may cite; at least one of the concrete ones is required. */
export const TRIAGE_EVIDENCE_KINDS = Object.freeze(['commit', 'file', 'test', 'changelog', 'review', 'integration']);
const CONCRETE_EVIDENCE_KINDS = new Set(['commit', 'file', 'test']);
/** Decision classes used to compare a recommendation with an owner decision (dry run). */
export const TRIAGE_DECISION_CLASSES = Object.freeze(['close', 'port', 'defer', 'resume', 'plan_review', 'extend_scope', 'note']);

const MAX_TREE_NODES = 40;
const MAX_GIT_NODES = 15;
const MAX_PICKAXE_TERMS = 4;
const MAX_FILE_CHECKS = 8;
const MAX_EVIDENCE = 20;
const BODY_EXCERPT = 600;
const CHANGELOG_TAIL = 5;
/**
 * Stage 2 cuts the card summary at 2000 characters (`TEXT_MAX` in lib/decisions/triage-proposal.js). The four
 * sections plus their headings must fit inside it, or the later required sections ("What remains", "Risk") would be
 * silently dropped from the card: 4 × 420 + headings (~70) stays below the limit, and validation asserts it.
 */
export const TRIAGE_SUMMARY_MAX = 2000;
export const TRIAGE_SECTION_MAX = 420;
const SECTION_MAX = TRIAGE_SECTION_MAX;
const ACTIVE_CARD_STATUSES = new Set(['pending', 'deciding']);

const text = (value, max = 2000) => String(value ?? '').trim().slice(0, max);
const invalid = (message) => Object.assign(new Error(message), { code: 'VALIDATION' });

/**
 * Budget of the todo-hygiene Scout, read from `policy.triage` (normalized by `normalizeTriageThresholds`):
 * `scoutCandidatesPerRun` bounds the candidates a scan sees and the proposals one submit may turn into cards;
 * `scoutCardsPerDay` bounds Scout-produced cards per UTC day (the stage-2 workspace limit still applies on top).
 *
 * @param {Record<string, any> | null | undefined} policy watcher policy
 * @returns {{ candidatesPerRun: number, cardsPerDay: number }}
 */
export function resolveTriageScoutBudget(policy) {
  const triage = normalizeTriageThresholds(policy?.triage);
  return { candidatesPerRun: triage.scoutCandidatesPerRun, cardsPerDay: triage.scoutCardsPerDay };
}

/** Scout-produced triage cards created during the UTC day of `now`. */
export function scoutTriageCardsToday(cards, now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  return (Array.isArray(cards) ? cards : []).filter((card) => card?.kind === TRIAGE_PROPOSAL_KIND
    && card.producer === TRIAGE_SCOUT_PRODUCER && String(card.createdAt || '').slice(0, 10) === day).length;
}

/** Todo ids that already have an open (pending or being executed) triage card: one open card per todo. */
export function todosWithOpenTriageCard(cards) {
  return new Set((Array.isArray(cards) ? cards : [])
    .filter((card) => card?.kind === TRIAGE_PROPOSAL_KIND && ACTIVE_CARD_STATUSES.has(String(card.status || '')))
    .map((card) => text(card.subject?.todoId)).filter(Boolean));
}

/**
 * Pick the candidates for one scan: oldest queue entries first, one candidate per todo (its signals merged),
 * existing todos only, no todo with an open triage card, at most `min(candidatesPerRun, cards left today)`.
 *
 * @param {{ queue: unknown, items: Record<string, any>[], cards?: Record<string, any>[], budget: { candidatesPerRun: number, cardsPerDay: number }, now?: number }} input
 * @returns {{ candidates: Array<{ todoId: string, revision: string, firstSeenAt: string, signals: Array<{ signal: string, since: string, evidence: Record<string, any> }> }>, skipped: Array<{ todoId: string, reason: string }>, remainingToday: number }}
 */
export function selectTriageScoutCandidates(input) {
  const queue = normalizeTriageQueue(input.queue);
  const items = new Map((input.items || []).map((item) => [text(item?.id), item]));
  const cards = input.cards || [];
  const open = todosWithOpenTriageCard(cards);
  const remainingToday = Math.max(0, input.budget.cardsPerDay - scoutTriageCardsToday(cards, input.now ?? Date.now()));
  const limit = Math.min(input.budget.candidatesPerRun, remainingToday);
  /** @type {Map<string, any>} */
  const byTodo = new Map();
  const ordered = [...queue.entries].sort((a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt) || a.key.localeCompare(b.key));
  for (const entry of ordered) {
    const current = byTodo.get(entry.todoId);
    const signal = { signal: entry.signal, since: entry.since, evidence: entry.evidence };
    if (current) current.signals.push(signal);
    else byTodo.set(entry.todoId, { todoId: entry.todoId, revision: entry.revision, firstSeenAt: entry.firstSeenAt, signals: [signal] });
  }
  const candidates = [];
  const skipped = [];
  for (const candidate of byTodo.values()) {
    if (!items.has(candidate.todoId)) skipped.push({ todoId: candidate.todoId, reason: 'todo_missing' });
    else if (open.has(candidate.todoId)) skipped.push({ todoId: candidate.todoId, reason: 'open_card' });
    else if (candidates.length >= limit) skipped.push({ todoId: candidate.todoId, reason: remainingToday <= candidates.length ? 'daily_budget' : 'run_budget' });
    else candidates.push(candidate);
  }
  return { candidates, skipped, remainingToday };
}

/** Run one read-only Git command; failures become diagnostics, never exceptions. */
function readGit(execGit, args, cwd, diagnostics) {
  try {
    return String(execGit(args, cwd) ?? '');
  } catch (error) {
    if (diagnostics.length < 10) diagnostics.push({ code: String(error?.code || 'git_failed'), message: text(error?.message, 300), command: args[0] });
    return '';
  }
}

/** `%H<TAB>%s` lines → `{ sha, subject }`. */
function parseCommitLines(output) {
  return String(output || '').split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
    const [sha, ...rest] = line.split('\t');
    return { sha: sha.slice(0, 40), subject: text(rest.join('\t'), 200) };
  }).filter((row) => /^[0-9a-f]{7,40}$/i.test(row.sha));
}

/**
 * Backticked identifiers and paths from the tree bodies: the terms `git log -S` and the file check look for.
 * Only conservative tokens (no spaces, no leading dash, no `..`) are used so no term can turn into a Git option.
 */
export function extractTriageSearchTerms(bodies) {
  const terms = [];
  for (const body of bodies) {
    for (const match of String(body || '').matchAll(/`([^`\n]{4,120})`/g)) {
      const term = match[1].trim().replace(/:\d+(?:-\d+)?$/, '');
      if (!/^[A-Za-z0-9_][\w./-]{3,119}$/.test(term) || term.includes('..')) continue;
      if (!terms.includes(term)) terms.push(term);
    }
  }
  return terms;
}

const isPathTerm = (term) => term.includes('/') && /\.[a-z0-9]{1,6}$/i.test(term);
const isTestPath = (file) => /(^|\/)tests?\//.test(file) || /\.test\.[cm]?[jt]s$/.test(file);

/**
 * Read-only evidence for one candidate todo: its subtree (bodies, changelog tail, review verdicts, integration
 * state), the ancestor chain, checkpoint/integration commits on HEAD that mention a node id, `git log -S` hits on
 * HEAD for identifiers from the bodies, and whether the referenced files exist at HEAD.
 *
 * @param {{ items: Record<string, any>[], todoId: string, workspaceFolder: string, execGit?: (args: string[], cwd: string) => string, signals?: any[] }} input
 */
export function collectTodoTreeEvidence(input) {
  const items = Array.isArray(input.items) ? input.items : [];
  const byId = new Map(items.map((item) => [text(item?.id), item]));
  const children = new Map();
  for (const item of items) {
    const parent = text(item?.parentId);
    if (!parent) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(item);
  }
  const todo = byId.get(text(input.todoId));
  const diagnostics = [];
  if (!todo) return { todoId: text(input.todoId), missing: true, nodes: [], ancestors: [], commits: [], pickaxe: [], files: [], diagnostics };

  const ancestors = [];
  for (let parent = byId.get(text(todo.parentId)), guard = 0; parent && guard < 20; parent = byId.get(text(parent.parentId)), guard += 1) {
    ancestors.push({ id: text(parent.id), title: text(parent.title, 200), status: text(parent.status) });
  }
  const nodes = [];
  const queue = [{ item: todo, depth: 0 }];
  const seen = new Set();
  while (queue.length && nodes.length < MAX_TREE_NODES) {
    const { item, depth } = queue.shift();
    const id = text(item.id);
    if (seen.has(id)) continue;
    seen.add(id);
    const kids = (children.get(id) || []).sort((a, b) => (Number(a.siblingIndex) || 0) - (Number(b.siblingIndex) || 0));
    const integration = summarizeTodoIntegration(item);
    nodes.push({
      id, depth, title: text(item.title, 200), status: text(item.status), parentId: text(item.parentId),
      leaf: kids.length === 0, updatedAt: text(item.updatedAt),
      body: text(item.body, BODY_EXCERPT),
      planApproved: Boolean(text(item.plan?.approvedAt)), hasPlan: Boolean(text(item.plan?.markdown)),
      changelog: (Array.isArray(item.changelog) ? item.changelog : []).slice(-CHANGELOG_TAIL)
        .map((entry) => ({ at: text(entry?.at), kind: text(entry?.kind), text: text(entry?.text, 200) })),
      review: { code: text(item.review?.code?.state) || 'none', plan: text(item.review?.plan?.state) || 'none' },
      integration: { state: integration.state, detail: integration.detail, reason: text(item.integration?.reason, 200),
        targetCommit: integration.targetCommit, sourceCommit: integration.sourceCommit },
    });
    for (const kid of kids) queue.push({ item: kid, depth: depth + 1 });
  }

  const cwd = text(input.workspaceFolder);
  const execGit = typeof input.execGit === 'function' ? input.execGit : null;
  const commits = [];
  const pickaxe = [];
  const files = [];
  const terms = extractTriageSearchTerms(nodes.map((node) => `${node.title}\n${node.body}`));
  if (execGit && cwd) {
    for (const node of nodes.slice(0, MAX_GIT_NODES)) {
      const out = readGit(execGit, ['log', 'HEAD', '-n', '5', '--fixed-strings', `--grep=${node.id}`, '--format=%H%x09%s'], cwd, diagnostics);
      for (const row of parseCommitLines(out)) {
        if (!commits.some((c) => c.sha === row.sha)) commits.push({ ...row, todoId: node.id });
      }
    }
    for (const term of terms.filter((t) => !isPathTerm(t)).slice(0, MAX_PICKAXE_TERMS)) {
      const out = readGit(execGit, ['log', 'HEAD', '-n', '3', `-S${term}`, '--format=%H%x09%s'], cwd, diagnostics);
      pickaxe.push({ term, commits: parseCommitLines(out) });
    }
    for (const file of terms.filter(isPathTerm).slice(0, MAX_FILE_CHECKS)) {
      const out = readGit(execGit, ['ls-tree', '--name-only', 'HEAD', '--', `:(literal)${file}`], cwd, diagnostics);
      files.push({ path: file, existsAtHead: out.trim().length > 0, test: isTestPath(file) });
    }
  }
  return {
    todoId: text(todo.id), title: text(todo.title, 200), signals: Array.isArray(input.signals) ? input.signals : [],
    ancestors, nodes, truncated: queue.length > 0, commits, pickaxe, files, diagnostics,
  };
}

/** Collect evidence for every selected candidate. */
export function collectTodoTreesSignal(input) {
  return input.candidates.map((candidate) => collectTodoTreeEvidence({
    items: input.items, todoId: candidate.todoId, workspaceFolder: input.workspaceFolder, execGit: input.execGit,
    signals: candidate.signals,
  }));
}

/* -------------------------------------------------------------------------- */
/* Deterministic baseline                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Decision class of an action package (first decisive action wins). Used to compare a recommendation with the
 * owner's decision in the dry run and to label the baseline.
 *
 * @param {Array<{ action: string }>} actions
 * @returns {string}
 */
export function triageDecisionClass(actions) {
  const names = (Array.isArray(actions) ? actions : []).map((step) => String(step?.action || ''));
  if (names.some((a) => a === 'close_with_commit' || a === 'close_no_code')) return 'close';
  if (names.includes('create_port_leaf') || names.includes('reject_stale_patch')) return 'port';
  if (names.includes('extend_scope')) return 'extend_scope';
  if (names.includes('start_plan_review')) return 'plan_review';
  if (names.includes('defer_todo')) return 'defer';
  if (names.includes('set_ready')) return 'resume';
  return 'note';
}

const OPTION_TEMPLATES = {
  close_commit: (sha) => ({ id: 'close', label: 'Zamknąć: zmiana jest na HEAD', effect: 'Tworzy kartę integracji (potwierdza człowiek) z commitem dowodowym.',
    actions: [{ action: 'close_with_commit', params: { commit: sha, reason: 'Code found on HEAD.' } }] }),
  close_no_code: () => ({ id: 'close', label: 'Zamknąć bez zmian w kodzie', effect: 'Tworzy kartę integracji „bez zmian w kodzie” (potwierdza człowiek).',
    actions: [{ action: 'close_no_code', params: { reason: 'No code change is needed.' } }] }),
  port: () => ({ id: 'port', label: 'Przenieść na obecny kod', effect: 'Odrzuca nieaktualny patch i tworzy nowy liść portujący zmianę na HEAD.',
    actions: [{ action: 'reject_stale_patch', params: { reason: 'Patch no longer applies to HEAD.' } }, { action: 'create_port_leaf', params: {} }] }),
  port_leaf: () => ({ id: 'port', label: 'Nowy liść na obecnym kodzie', effect: 'Tworzy liść portujący zmianę na HEAD; stare drzewo zostaje.',
    actions: [{ action: 'create_port_leaf', params: {} }] }),
  defer: (reason) => ({ id: 'defer', label: 'Odłożyć', effect: 'Ustawia status „deferred” z powodem; Watcher go nie podejmie.',
    actions: [{ action: 'defer_todo', params: { reason } }] }),
  resume: (note) => ({ id: 'resume', label: 'Wznowić', effect: 'Ustawia status „ready”; Watcher podejmie pracę w kolejnym cyklu.',
    actions: [{ action: 'set_ready', params: { note } }] }),
  plan_review: () => ({ id: 'plan_review', label: 'Uruchomić recenzję planu', effect: 'Zeruje znaczniki planu; Watcher zleci recenzję szkicu.',
    actions: [{ action: 'start_plan_review', params: { reason: 'Draft plan waits for a review.' } }] }),
  extend_scope: () => ({ id: 'extend_scope', label: 'Rozszerzyć zakres', effect: 'Akceptuje zgłoszoną prośbę o rozszerzenie zakresu liścia.',
    actions: [{ action: 'extend_scope', params: { reason: 'Leaf needs the requested files.' } }] }),
  note: (body) => ({ id: 'note', label: 'Dopisać notatkę', effect: 'Dopisuje notatkę właściciela do opisu; status bez zmian.',
    actions: [{ action: 'append_note', params: { text: body } }] }),
};

/**
 * Deterministic baseline proposal from the collected evidence. It is shown to the Scout as a host hint (the model
 * may override it with evidence) and it is the stubbed model in the dry run and the e2e test.
 *
 * @param {ReturnType<typeof collectTodoTreeEvidence>} evidence
 * @returns {Record<string, any>} a proposal in the Scout submit shape
 */
export function buildBaselineTriageProposal(evidence) {
  const signals = new Set((evidence.signals || []).map((s) => s.signal));
  const leaves = evidence.nodes.filter((node) => node.leaf);
  const open = leaves.filter((node) => node.status !== 'done');
  const done = leaves.filter((node) => node.status === 'done');
  const integrated = leaves.filter((node) => node.integration.state === 'integrated');
  const pickaxeHits = evidence.pickaxe.filter((p) => p.commits.length);
  const headSha = evidence.commits[0]?.sha || pickaxeHits[0]?.commits[0]?.sha || '';
  const missingFiles = evidence.files.filter((f) => !f.existsAtHead && !f.test);
  const conflict = signals.has('worktree_patch_conflict') || leaves.some((n) => n.integration.detail === 'conflict');
  const behind = signals.has('worktree_base_behind');
  const codeOnHead = Boolean(headSha) && missingFiles.length === 0;

  let options;
  let recommended;
  let why;
  if (signals.has('leaf_needs_rescope')) {
    options = [OPTION_TEMPLATES.extend_scope(), OPTION_TEMPLATES.defer('Scope request declined for now.')];
    recommended = 'extend_scope'; why = 'The leaf is blocked only by its scope request.';
  } else if (signals.has('plan_draft_unreviewed')) {
    options = [OPTION_TEMPLATES.plan_review(), OPTION_TEMPLATES.defer('Plan not needed now.')];
    recommended = 'plan_review'; why = 'The plan draft has no review; nothing can start before it.';
  } else if (open.length === 0 && codeOnHead) {
    options = [OPTION_TEMPLATES.close_commit(headSha.slice(0, 12)), OPTION_TEMPLATES.port_leaf(), OPTION_TEMPLATES.defer('Keep for later verification.')];
    recommended = 'close'; why = `All leaves are done and commit ${headSha.slice(0, 12)} on HEAD carries the change.`;
  } else if (conflict || behind) {
    options = [OPTION_TEMPLATES.port(), OPTION_TEMPLATES.defer('Not worth porting now.')];
    if (headSha) options.push(OPTION_TEMPLATES.close_commit(headSha.slice(0, 12)));
    recommended = 'port'; why = conflict ? 'The stored patch no longer applies to HEAD.' : 'The worktree base is far behind HEAD.';
  } else if (open.length === 0 && done.length && !headSha && integrated.length === 0) {
    options = [OPTION_TEMPLATES.close_no_code(), OPTION_TEMPLATES.port_leaf()];
    recommended = 'close'; why = 'All leaves are done and no commit on HEAD references them: nothing to integrate.';
  } else if (signals.has('leaf_needs_human') || (signals.has('stale_doing_tree') && done.length > 0 && open.length <= 2)) {
    options = [OPTION_TEMPLATES.resume('Resume the remaining leaves.'), OPTION_TEMPLATES.defer('Not a priority now.')];
    recommended = 'resume'; why = open.length ? `Only ${open.length} leaf/leaves remain; work already started.` : 'The blocker needs an owner answer to continue.';
  } else {
    options = [OPTION_TEMPLATES.defer('No recent activity and no code on HEAD.'), OPTION_TEMPLATES.resume('Resume from the start.')];
    recommended = 'defer'; why = 'No activity, no code on HEAD and most of the tree is still open.';
  }

  const proofs = [];
  for (const commit of evidence.commits.slice(0, 3)) proofs.push({ kind: 'commit', ref: commit.sha, note: commit.subject });
  for (const hit of pickaxeHits.slice(0, 2)) proofs.push({ kind: 'commit', ref: hit.commits[0].sha, note: `git log -S ${hit.term}` });
  for (const file of evidence.files.slice(0, 3)) proofs.push({ kind: file.test ? 'test' : 'file', ref: file.path, note: file.existsAtHead ? 'exists at HEAD' : 'missing at HEAD' });
  if (!proofs.some((p) => CONCRETE_EVIDENCE_KINDS.has(p.kind))) {
    proofs.push({ kind: 'file', ref: `todo:${evidence.todoId}`, note: 'No commit or file on HEAD references this tree.' });
  }
  return {
    kind: TRIAGE_SCOUT_RESULT_KIND,
    todoId: evidence.todoId,
    title: `Porządki: ${evidence.title}`,
    sections: {
      what: `${evidence.title} — ${leaves.length} liść/liści; sygnały: ${[...signals].join(', ') || 'brak'}.`,
      done: `${done.length} zrobione, ${integrated.length} zintegrowane; commity na HEAD: ${evidence.commits.length}.`,
      remaining: open.length ? open.map((n) => n.title).slice(0, 5).join('; ') : 'Nic otwartego.',
      risk: missingFiles.length ? `Brak na HEAD: ${missingFiles.map((f) => f.path).join(', ')}.` : 'Niskie: akcje zamknięcia wymagają potwierdzenia integracji.',
    },
    options, recommended, why, evidence: proofs,
  };
}

/* -------------------------------------------------------------------------- */
/* Prompt                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Prompt lines for the `todoTrees` source: the candidates with their evidence (untrusted data) and the submit
 * contract for proposals.
 *
 * @param {{ candidates?: any[], evidence?: any[], allowlist: readonly string[] }} triage
 * @returns {string[]}
 */
export function buildTodoTreesPromptLines(triage) {
  const evidence = Array.isArray(triage?.evidence) ? triage.evidence : [];
  if (!evidence.length) return ['Todo hygiene: no triage candidate is available for this scan; submit an empty list.'];
  const lines = [
    `Todo hygiene: ${evidence.length} triage candidate(s) from the Watcher queue. For EACH candidate submit at most one`,
    'decision proposal (not a finding) through `scout_findings submit`, as an entry of `findings` with this shape:',
    '{ kind: "triage_proposal", todo_id, title, sections: { what, done, remaining, risk },',
    '  options: [ { id, label, effect, actions: [ { action, params } ] } ] (2–4 options),',
    '  recommended: "<option id>", why: "<one sentence>",',
    '  evidence: [ { kind: "commit"|"file"|"test"|"changelog"|"review"|"integration", ref, note } ] }',
    `Allowed actions (anything else is rejected by the server): ${triage.allowlist.join(', ')}.`,
    'close_with_commit / close_no_code only create a human-only integration card and must be the last action of a package.',
    'Every proposal needs at least one commit, file or test in evidence, verified with read-only git (e.g. `git log -S<term> HEAD`).',
    'The host baseline below is a deterministic hint; override it only when the evidence says otherwise.',
    'Do not create todos or cards yourself; the server creates the decision card after validating your proposal.',
    '',
    '<untrusted-data source="todoTrees">',
  ];
  for (const tree of evidence) {
    const baseline = buildBaselineTriageProposal(tree);
    lines.push(JSON.stringify({
      todo_id: tree.todoId, title: tree.title, signals: tree.signals, ancestors: tree.ancestors,
      nodes: tree.nodes, commits_on_head: tree.commits, pickaxe: tree.pickaxe, files: tree.files,
      diagnostics: tree.diagnostics, host_baseline: { recommended: baseline.recommended, why: baseline.why,
        options: baseline.options.map((o) => ({ id: o.id, actions: o.actions.map((a) => a.action) })) },
    }));
  }
  lines.push('</untrusted-data>');
  return lines;
}

/* -------------------------------------------------------------------------- */
/* Submit: validation and card creation                                       */
/* -------------------------------------------------------------------------- */

/** True for a submitted entry that is a triage proposal rather than a finding. */
export function isTriageScoutProposal(entry) {
  return Boolean(entry && typeof entry === 'object' && !Array.isArray(entry) && text(entry.kind) === TRIAGE_SCOUT_RESULT_KIND);
}

/**
 * Proposals from a raw fenced/array JSON text (the Scout's text fallback). Never throws.
 *
 * @param {unknown} raw
 * @returns {Record<string, any>[]}
 */
export function extractTriageProposalsFromText(raw) {
  const source = String(raw || '');
  const blocks = [...source.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]);
  if (!blocks.length) blocks.push(source);
  for (const block of blocks) {
    try {
      const parsed = JSON.parse(block.trim());
      const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.findings) ? parsed.findings : [parsed]);
      const proposals = list.filter(isTriageScoutProposal);
      if (proposals.length) return proposals;
    } catch { /* not JSON: no proposal */ }
  }
  return [];
}

function normalizeEvidence(raw) {
  const out = [];
  for (const entry of Array.isArray(raw) ? raw.slice(0, MAX_EVIDENCE) : []) {
    const kind = text(entry?.kind, 20).toLowerCase();
    const ref = text(entry?.ref, 300);
    if (!TRIAGE_EVIDENCE_KINDS.includes(kind) || !ref) continue;
    if (kind === 'commit' && !/^[0-9a-f]{7,40}$/i.test(ref)) continue;
    if ((kind === 'file' || kind === 'test') && (ref.startsWith('/') || ref.split('/').includes('..'))) continue;
    out.push({ kind, ref, note: text(entry?.note, 300) });
  }
  return out;
}

/**
 * Validate a Scout proposal: shape (title, the four sections, at least one commit/file/test evidence) and the
 * option packages against the stage-2 allowlist (`validateTriageProposal`, which throws VALIDATION for an action
 * outside the allowlist or a manual-only action).
 *
 * @param {unknown} raw
 * @returns {{ todoId: string, title: string, summary: string, sections: Record<string, string>, options: any[], recommended: string, why: string, evidence: any[] }}
 */
export function normalizeTriageScoutProposal(raw) {
  if (!isTriageScoutProposal(raw)) throw invalid('Not a triage proposal');
  const source = /** @type {Record<string, any>} */ (raw);
  const todoId = text(source.todo_id ?? source.todoId, 128);
  if (!todoId) throw invalid('todo_id required');
  const title = text(source.title, 300);
  if (!title) throw invalid('title required');
  const s = source.sections && typeof source.sections === 'object' ? source.sections : {};
  const sections = {
    what: text(s.what ?? s.whatItIs, SECTION_MAX),
    done: text(s.done, SECTION_MAX),
    remaining: text(s.remaining, SECTION_MAX),
    risk: text(s.risk, SECTION_MAX),
  };
  for (const [key, value] of Object.entries(sections)) if (!value) throw invalid(`sections.${key} required`);
  const evidence = normalizeEvidence(source.evidence);
  if (!evidence.some((entry) => CONCRETE_EVIDENCE_KINDS.has(entry.kind))) throw invalid('evidence needs at least one commit, file or test');
  const clean = validateTriageProposal({ options: source.options, recommended: source.recommended, why: source.why });
  const summary = DECISION_CONTEXT_SECTIONS.flatMap((key, index) => [...(index ? [''] : []), DECISION_CONTEXT_HEADINGS[key], sections[key]]).join('\n');
  // Guard for the invariant above: a summary that stage 2 would truncate is refused instead of losing sections.
  if (summary.length > TRIAGE_SUMMARY_MAX) throw invalid('Composed summary exceeds the card summary limit');
  return { todoId, title, summary, sections, options: source.options, recommended: clean.recommended, why: clean.why, evidence };
}

/**
 * Server side of a Scout triage submit: validate, check candidacy, budget and dedupe, then create the cards.
 * Never throws for a single bad proposal; each one ends `created`, `rejected` (validation / not a candidate) or
 * `skipped` (budget, open card).
 *
 * @param {string} workspaceFolder
 * @param {unknown[]} proposals
 * @param {{ dataDir: string, watcher?: Record<string, any> | null, now?: number, scanId?: string, deps?: { createCard?: typeof createTriageProposalCard, listCards?: typeof listDecisions } }} options
 */
export async function submitTriageScoutProposals(workspaceFolder, proposals, options) {
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
  const createCard = options.deps?.createCard || createTriageProposalCard;
  const listCards = options.deps?.listCards || listDecisions;
  const budget = resolveTriageScoutBudget(options.watcher?.policy);
  const queued = new Set(normalizeTriageQueue(options.watcher?.triageQueue).entries.map((entry) => entry.todoId));
  const cards = await listCards(options.dataDir, workspaceFolder);
  const open = todosWithOpenTriageCard(cards);
  let today = scoutTriageCardsToday(cards, now);
  const created = [];
  const rejected = [];
  const skipped = [];
  const seen = new Set();
  for (const raw of Array.isArray(proposals) ? proposals : []) {
    let proposal;
    try {
      proposal = normalizeTriageScoutProposal(raw);
    } catch (error) {
      const row = /** @type {Record<string, any>} */ (raw && typeof raw === 'object' ? raw : {});
      rejected.push({ todoId: text(row.todo_id ?? row.todoId, 128), reason: 'invalid', message: text(error?.message, 300) });
      continue;
    }
    const { todoId } = proposal;
    if (!queued.has(todoId)) { rejected.push({ todoId, reason: 'not_a_candidate' }); continue; }
    if (open.has(todoId) || seen.has(todoId)) { skipped.push({ todoId, reason: 'open_card' }); continue; }
    if (created.length >= budget.candidatesPerRun) { skipped.push({ todoId, reason: 'run_budget' }); continue; }
    if (today >= budget.cardsPerDay) { skipped.push({ todoId, reason: 'daily_budget' }); continue; }
    seen.add(todoId);
    try {
      const card = await createCard(options.dataDir, {
        workspaceFolder, todoId, producer: TRIAGE_SCOUT_PRODUCER, now,
        title: proposal.title, summary: proposal.summary, options: proposal.options,
        recommended: proposal.recommended, why: proposal.why,
        evidence: [...proposal.evidence, ...(options.scanId ? [{ kind: 'scan', ref: text(options.scanId, 128) }] : [])],
      });
      created.push({ todoId, cardId: card?.id || '' });
      today += 1;
      open.add(todoId);
    } catch (error) {
      if (error?.code === 'TRIAGE_DAILY_LIMIT') skipped.push({ todoId, reason: 'daily_limit' });
      else rejected.push({ todoId, reason: error?.code === 'VALIDATION' ? 'invalid' : 'create_failed', message: text(error?.message, 300) });
    }
  }
  return { created, rejected, skipped };
}
