/**
 * Shared card context format (docs/decision-cards.md, "Card context format").
 *
 * The decision store persists only `summary`, `evidence[]` and option `label`/`effect`, so the common format lives in
 * those fields, exactly like triage cards produced by the Scout (`lib/workspace-scout-triage.js`):
 * - `summary`: four markdown sections with the same headings ("What it is", "What was done", "What remains", "Risk");
 *   the UI translates them by section key, and cards stored before the English headings (Polish markers) still parse;
 * - `evidence[]`: `{ kind, ref, note }` entries (domain objects such as the integration summary stay first);
 * - option `effect`: the consequence of choosing that option.
 *
 * This module only formats text. It never resolves a card and never routes an option to the triage executor:
 * dispatch stays in `executeDecision` by card kind.
 */
import { summarizeTodoIntegration } from '../todo-integration-read.js';
import { normalizeTodoAttachments, todoAttachmentUrl } from '../todo-attachments.js';
import { msgLang } from '../messages.js';
import { resolveCommunicationLanguage } from '../communication-language.js';
import { samePath } from '../same-path.js';

/** Section text follows the communication language; headings stay English and the UI translates them. */
const tr = (lang, key, vars = null) => msgLang(lang, `decisions.${key}`, vars);

export const DECISION_CONTEXT_HEADINGS = Object.freeze({
  what: '## What it is',
  done: '## What was done',
  remaining: '## What remains',
  risk: '## Risk',
});
/** Polish markers written before the headings became English; read-only, so stored cards keep parsing. */
export const DECISION_CONTEXT_LEGACY_HEADINGS = Object.freeze({
  what: '## Co to jest',
  done: '## Co zrobione',
  remaining: '## Co zostało',
  risk: '## Ryzyko',
});
export const DECISION_CONTEXT_SECTIONS = Object.freeze(['what', 'done', 'remaining', 'risk']);
/** Same budget as the Scout triage format: 4 × 420 + headings stays below the 2000-character card summary limit. */
export const DECISION_CONTEXT_SECTION_MAX = 420;
const EVIDENCE_NOTE_MAX = 300;

const clip = (value, max) => {
  const source = String(value ?? '').replace(/\s+\n/g, '\n').trim();
  return source.length > max ? `${source.slice(0, max - 1)}…` : source;
};

/** Composes the four sections into the card summary (byte-identical layout to Scout triage summaries). */
export function composeDecisionContext(sections) {
  return DECISION_CONTEXT_SECTIONS.flatMap((key, index) => [
    ...(index ? [''] : []), DECISION_CONTEXT_HEADINGS[key], clip(sections?.[key], DECISION_CONTEXT_SECTION_MAX) || '—',
  ]).join('\n');
}

/** Parses a composed summary back into its sections (current or legacy headings); `null` when a heading is missing. */
export function parseDecisionContext(summary) {
  const source = String(summary ?? '');
  for (const headings of [DECISION_CONTEXT_HEADINGS, DECISION_CONTEXT_LEGACY_HEADINGS]) {
    const positions = DECISION_CONTEXT_SECTIONS.map((key) => source.indexOf(headings[key]));
    if (positions.some((pos) => pos < 0) || positions.some((pos, i) => i && pos < positions[i - 1])) continue;
    const out = {};
    DECISION_CONTEXT_SECTIONS.forEach((key, i) => {
      const start = positions[i] + headings[key].length;
      out[key] = source.slice(start, i + 1 < positions.length ? positions[i + 1] : undefined).trim();
    });
    return out;
  }
  return null;
}

/** One `{ kind, ref, note }` evidence entry (the Scout triage evidence shape). */
export function contextEvidence(kind, ref, note = '') {
  return { kind: String(kind), ref: clip(ref, 300), note: clip(note, EVIDENCE_NOTE_MAX) };
}

const todoRef = (row) => `todo:${row.id}`;
const lastChangelog = (row, count = 3) => (Array.isArray(row?.changelog) ? row.changelog.slice(-count) : [])
  .map((entry) => clip(`${entry?.kind || 'note'}: ${entry?.text || ''}`, 160)).filter(Boolean);
const todoScreenshotEvidence = (row) => (row?.id ? normalizeTodoAttachments(row.attachments).map((att) => ({
  kind: 'screenshot',
  label: att.filename,
  ...(row.title ? { note: clip(row.title, 160) } : {}),
  screenshotUrl: todoAttachmentUrl(row.id, att.id),
  mime: att.mime,
  width: att.width,
  height: att.height,
})) : []);

const PLAN_EFFECT_SECTION = /^##[ \t]+(?:Effect|Efekt)[ \t]*\r?\n([\s\S]*?)(?=^#{1,2}[ \t]|$(?![\s\S]))/im;

/** Reads only the Effect section, never labels elsewhere in the plan. */
export function parsePlanEffect(markdown) {
  const block = String(markdown ?? '').match(PLAN_EFFECT_SECTION)?.[1];
  if (!block) return null;
  const effect = {};
  const labels = { area: 'area', dotyczy: 'area', change: 'change', zmieni: 'change', risk: 'risk', 'może zepsuć': 'risk' };
  for (const line of block.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:[-*]\s+)?(?:\*\*)?(Area|Dotyczy|Change|Zmieni|Risk|Może zepsuć)(?:\*\*)?:\s*(.+)$/i);
    if (match) effect[labels[match[1].toLowerCase()]] = clip(match[2], 260);
  }
  return Object.keys(effect).length ? effect : null;
}

/** Bounded file hints for older plans; only scan a bounded source to keep card creation cheap. */
function legacyPlanHints(markdown) {
  const source = String(markdown ?? '').slice(0, 100000).replace(PLAN_EFFECT_SECTION, '');
  const tokens = source.match(/[\w@./-]+/g) || [];
  const files = [...new Set(tokens.filter((token) => /\w/.test(token)
    && (token.includes('/') || /\.(?:js|ts|scss|md)$/i.test(token))))].slice(0, 5);
  const steps = (source.match(/^\s*(?:\d+[.)]|[-*])\s+\S/gm) || []).length;
  return { files, steps };
}

/** Context, evidence and option consequences for a `plan_approval` card (human-only, high risk). */
export function planApprovalContext(row, planRevision = '', lang = resolveCommunicationLanguage(), leafCount = null) {
  const plan = row?.plan || {};
  const reviewState = String(row?.review?.plan?.state || 'none');
  const effect = parsePlanEffect(plan.markdown);
  const hints = legacyPlanHints(plan.markdown);
  const body = String(row?.body || '').trim().split(/\r?\n\s*\r?\n/)[0];
  const gate = tr(lang, leafCount === 0 ? 'plan.gateSelf' : Number.isInteger(leafCount) ? 'plan.gateCount' : 'plan.gate', { count: leafCount });
  const summary = composeDecisionContext({
    what: [clip(row?.title || row?.id, 140), effect?.area || hints.files.join(', ')].filter(Boolean).join(': '),
    done: effect?.change || [clip(body, 280), tr(lang, 'plan.legacySteps', { count: hints.steps })].filter(Boolean).join(' '),
    remaining: tr(lang, 'plan.afterApproval'),
    risk: [clip(effect?.risk || tr(lang, 'plan.unknownRisk'), 260), gate].join(' '),
  });
  const evidence = [
    ...todoScreenshotEvidence(row),
    { kind: 'plan', ref: todoRef(row), note: clip(plan.markdown, 1200) },
    contextEvidence('details', todoRef(row), tr(lang, 'plan.done', { revision: planRevision || 'unknown', chars: String(plan.markdown || '').length, review: reviewState })),
    contextEvidence('review', `plan:${reviewState}`, tr(lang, reviewState === 'passed' ? 'plan.reviewPassed' : 'plan.reviewMissing')),
    ...lastChangelog(row).map((line) => contextEvidence('changelog', todoRef(row), line)),
  ];
  const options = [
    { id: 'approve', label: tr(lang, 'plan.approveLabel'), effect: tr(lang, 'plan.approveEffect') },
    { id: 'reject', label: tr(lang, 'plan.rejectLabel'), effect: tr(lang, 'plan.rejectEffect') },
  ];
  return { summary, evidence, options, title: tr(lang, 'plan.title', { title: row?.title || '' }) };
}

/** Option id prefix of "attest this branch commit"; the rest of the id is the full SHA. */
export const CONFIRM_COMMIT_PREFIX = 'confirm_commit_';

/** Context, evidence and option consequences for an `integration` card (human-only, high risk). */
export function integrationContext(row, lang = resolveCommunicationLanguage(), blocker = '', merged = null) {
  const integration = summarizeTodoIntegration(row);
  const codeReview = String(row?.review?.code?.state || 'none');
  const target = integration.targetBranch || tr(lang, 'integration.defaultTarget');
  const summary = composeDecisionContext({
    what: tr(lang, 'integration.what', {
      title: row?.title || row?.id,
      state: `${integration.state}${integration.detail ? `, ${integration.detail}` : ''}`,
    }),
    done: [
      integration.sourceCommit ? tr(lang, 'integration.sourceCommit', { commit: integration.sourceCommit }) : tr(lang, 'integration.noSourceCommit'),
      integration.appliedAt ? tr(lang, 'integration.applied', { at: integration.appliedAt }) : '',
      tr(lang, 'integration.codeReview', { review: codeReview }),
    ].filter(Boolean).join(' '),
    remaining: merged
      ? tr(lang, 'integration.remainingMerged', { commit: merged.commit.slice(0, 9), target: merged.branch })
      : tr(lang, blocker ? 'integration.remainingBlocked' : 'integration.remaining', { target }),
    risk: tr(lang, 'integration.risk'),
  });
  const evidence = [
    integration,
    ...todoScreenshotEvidence(row),
    contextEvidence('review', `code:${codeReview}`, tr(lang, codeReview === 'passed' ? 'integration.reviewPassed' : 'integration.reviewMissing')),
    ...(integration.sourceCommit ? [contextEvidence('commit', integration.sourceCommit, `target ${target}`)] : []),
    ...lastChangelog(row).map((line) => contextEvidence('changelog', todoRef(row), line)),
  ];
  const options = [
    ...(blocker ? [{ id: 'smart_merge', label: tr(lang, 'integration.smartMergeLabel'), effect: tr(lang, 'integration.smartMergeEffect') }] : []),
    merged
      ? {
        id: `${CONFIRM_COMMIT_PREFIX}${merged.commit}`,
        label: tr(lang, 'integration.confirmCommitLabel', { commit: merged.commit.slice(0, 9) }),
        effect: [
          tr(lang, 'integration.confirmCommitEffect', { commit: merged.commit.slice(0, 9), target: merged.branch }),
          merged.dirty.length ? tr(lang, 'integration.confirmCommitDirty', { files: merged.dirty.slice(0, 5).join(', ') }) : '',
        ].filter(Boolean).join(' '),
      }
      : { id: 'confirm', label: tr(lang, 'integration.confirmLabel'), effect: tr(lang, blocker ? 'integration.confirmBlockedEffect' : 'integration.confirmEffect') },
    { id: 'reject', label: tr(lang, 'integration.rejectLabel'), effect: tr(lang, 'integration.rejectEffect') },
    { id: 'no_code', label: tr(lang, 'integration.noCodeLabel'), effect: tr(lang, 'integration.noCodeEffect') },
  ];
  return { summary, evidence, options, title: tr(lang, 'integration.title', { title: row?.title || '' }) };
}

/** Harness usage-limit signals in a report text (quota, usage / rate limit, HTTP 429). */
const LIMIT_PATTERN = /\b(quota|usage[ _-]?limit|rate[ _-]?limit(?:ed)?|limit[ _-]?(?:hit|reached|exceeded)|429|resource[ _-]?exhausted)\b/i;
const HARNESSES = ['antigravity', 'codex', 'claude', 'opencode', 'openrouter', 'deepseek', 'qwen', 'cursor', 'codebuddy', 'mistral'];

/** Harness-limit classification of a free-text report, or `null`. */
export function detectHarnessLimit(message) {
  const source = String(message ?? '');
  const match = source.match(LIMIT_PATTERN);
  if (!match) return null;
  const harness = HARNESSES.find((name) => new RegExp(`\\b${name}\\b`, 'i').test(source)) || '';
  return { harness, signal: match[0] };
}

/**
 * Context and evidence for a Watcher `needs_human` card built from a blocked report. Options stay the producer's
 * (or the fallback ones): their `effect` is already the consequence, written by the orchestrator.
 *
 * @param {Record<string, any>} report stored Watcher report entry
 * @param {Array<Record<string, any>>} todos rows of `report.todoIds` that still exist
 */
export function watcherHumanContext(report, todos = [], lang = resolveCommunicationLanguage()) {
  const message = String(report?.message || '').trim() || tr(lang, 'watcher.noMessage');
  const limit = detectHarnessLimit(message);
  const titles = todos.map((row) => `"${row.title || row.id}" (${row.status || 'unknown'})`);
  const summary = composeDecisionContext({
    what: limit
      ? tr(lang, 'watcher.whatLimit', { harness: limit.harness ? ` (${limit.harness})` : '', message })
      : tr(lang, 'watcher.what', { message }),
    done: tr(lang, 'watcher.done', { todos: titles.length ? tr(lang, 'watcher.doneTodos', { titles: titles.join(', ') }) : '' }),
    remaining: tr(lang, 'watcher.remaining'),
    risk: tr(lang, limit ? 'watcher.riskLimit' : 'watcher.risk'),
  });
  const evidence = [
    ...todos.flatMap((row) => todoScreenshotEvidence(row)),
    contextEvidence('report', `watcher:${report?.cycleId || ''}`, `${report?.outcome || 'blocked'} / ${report?.reasonCode || 'needs_human'}${report?.at ? ` at ${report.at}` : ''}`),
    ...(limit ? [contextEvidence('harness_limit', limit.harness || 'unknown', `signal "${limit.signal}" in the report`)] : []),
    ...todos.map((row) => contextEvidence('todo', todoRef(row), `${row.status || 'unknown'}: ${row.title || ''}`)),
    ...todos.flatMap((row) => lastChangelog(row, 2).map((line) => contextEvidence('changelog', todoRef(row), line))),
  ];
  return { summary, evidence, harnessLimit: limit };
}

/** Context per host-gate kind that has no context of its own (currently `rescope` slot confirmation). */
export function gateContext(gate, lang = resolveCommunicationLanguage()) {
  if (gate?.kind !== 'rescope' || !gate.subject?.delegationId) return null;
  const { delegationId, updatedAt } = gate.subject;
  const summary = composeDecisionContext({
    what: tr(lang, 'rescope.what', { id: delegationId }),
    done: tr(lang, 'rescope.done', { revision: updatedAt }),
    remaining: tr(lang, 'rescope.remaining'),
    risk: tr(lang, 'rescope.risk'),
  });
  const consequences = {
    confirm: tr(lang, 'rescope.confirmEffect'),
    wait: tr(lang, 'rescope.waitEffect'),
  };
  return {
    summary,
    evidence: [contextEvidence('delegation', delegationId, `revision ${updatedAt}, slot cancel_unconfirmed`)],
    options: (gate.options || []).map((option) => (consequences[option.id] ? { ...option, effect: consequences[option.id] } : option)),
  };
}

/**
 * Read-only resources a card can show its reader (`card.context`), a subset of the relation types.
 * `relations.refs` records where a card came from; `card.context` is what to show the human.
 */
export const CONTEXT_REF_TYPES = Object.freeze(['todo', 'chat', 'delegation']);
export const CONTEXT_REFS_MAX = 5;
const SUMMARY_TITLE_MAX = 80;
const SUMMARY_LINE_MAX = 120;
const SUMMARY_LINES_MAX = 3;

/**
 * Validates `card.context`: known type, non-empty id, duplicates collapsed, at most five entries.
 * @param {unknown} input
 * @returns {{ type: string, id: string }[]}
 */
export function normalizeContextRefs(input) {
  if (input === undefined || input === null) return [];
  const invalid = (message) => Object.assign(new Error(message), { code: 'VALIDATION' });
  if (!Array.isArray(input)) throw invalid('context must be an array');
  const out = new Map();
  for (const ref of input) {
    const type = typeof ref?.type === 'string' ? ref.type : '';
    const id = typeof ref?.id === 'string' ? ref.id.trim() : '';
    if (!CONTEXT_REF_TYPES.includes(type) || !id || id.length > 512) throw invalid('Invalid decision context reference');
    out.set(`${type}\u0000${id}`, { type, id });
  }
  if (out.size > CONTEXT_REFS_MAX) throw invalid(`context holds at most ${CONTEXT_REFS_MAX} references`);
  return [...out.values()];
}

const oneLine = (value, max) => clip(String(value ?? '').replace(/\s+/g, ' '), max);
const bodyLines = (text) => String(text ?? '').split(/\r?\n/)
  .map((line) => line.replace(/^\s*(?:#{1,6}|[-*>]|\d+[.)])\s+/, '').trim()).filter(Boolean);
const inWorkspace = (row, workspaceFolder) => Boolean(row?.workspaceFolder && workspaceFolder
  && samePath(row.workspaceFolder, workspaceFolder));

/** Per type: reads the resource inside the card's workspace and returns its raw summary, or null. */
const SUMMARIZERS = {
  async todo(id, workspaceFolder, deps) {
    // The todo read is already scoped to the workspace's todo home.
    const row = await deps.getTodo(workspaceFolder, id);
    return row ? { title: row.title || id, lines: bodyLines(row.body), status: row.status || 'idea', icon: 'todo' } : null;
  },
  async chat(id, workspaceFolder, deps) {
    const chat = await deps.getChat(id);
    if (!inWorkspace(chat, workspaceFolder)) return null;
    return {
      title: chat.title || id,
      lines: [[chat.agentTransport, chat.model].filter(Boolean).join(' · ')],
      status: chat.archivedAt || chat.archived ? 'archived' : 'active',
      icon: 'chat',
    };
  },
  async delegation(id, workspaceFolder, deps) {
    const row = await deps.getDelegation(id);
    if (!inWorkspace(row, workspaceFolder)) return null;
    return {
      title: [row.requestedRole || row.role || 'delegation', row.executor?.harness].filter(Boolean).join(' · '),
      lines: [row.executor?.model, row.reportVerdict ? `VERDICT: ${row.reportVerdict}` : ''],
      status: row.status || 'queued',
      icon: 'delegation',
      ...(row.childChatId ? { chatId: String(row.childChatId) } : {}),
    };
  },
};

/**
 * Lightweight read-only summary of one reference. A missing resource, a resource of another workspace
 * or a failed read yields `status: 'unavailable'` with no content.
 *
 * @param {{ type: string, id: string }} ref
 * @param {{ workspaceFolder: string, getTodo: Function, getChat: Function, getDelegation: Function }} deps
 * @returns {Promise<{ type: string, id: string, title: string, lines: string[], status: string, icon?: string, chatId?: string }>}
 */
export async function summarizeWidgetRef(ref, deps) {
  const base = { type: ref.type, id: ref.id };
  let found = null;
  try {
    found = deps.workspaceFolder ? await SUMMARIZERS[ref.type]?.(ref.id, deps.workspaceFolder, deps) : null;
  } catch { found = null; }
  if (!found) return { ...base, title: '', lines: [], status: 'unavailable' };
  const { title, lines, status, ...rest } = found;
  return {
    ...base,
    ...rest,
    title: oneLine(title, SUMMARY_TITLE_MAX),
    lines: lines.filter(Boolean).slice(0, SUMMARY_LINES_MAX).map((line) => oneLine(line, SUMMARY_LINE_MAX)),
    status: String(status),
  };
}

/** Store readers, loaded on demand so importers of the text formatters do not pull the persistence stack. */
function defaultContextReaders(dataDir) {
  return {
    getTodo: async (workspaceFolder, id) => (await import('../persist/todos-store.js')).getTodo(dataDir, workspaceFolder, id),
    getChat: async (id) => (await import('../persist/chats-persist.js')).getChatByIdAsync(id),
    getDelegation: async (id) => (await import('../persist/delegations-persist.js')).getDelegationById(id),
  };
}

/**
 * Summaries of a card's context references, always filtered to the card's own workspace.
 *
 * @param {Record<string, any>} card
 * @param {{ dataDir?: string, getTodo?: Function, getChat?: Function, getDelegation?: Function }} [deps]
 */
export async function resolveCardContext(card, deps = {}) {
  let refs;
  // Stored cards are already validated; a malformed one must not break the card read.
  try { refs = normalizeContextRefs(card?.context); } catch { return []; }
  if (!refs.length) return [];
  const readers = { ...defaultContextReaders(deps.dataDir), ...deps, workspaceFolder: String(card.workspaceFolder || '') };
  return Promise.all(refs.map((ref) => summarizeWidgetRef(ref, readers)));
}

/** Card read model with `contextSummaries`, computed at read time and never stored. */
export async function withContextSummaries(dataDir, card) {
  if (!card?.context?.length) return card;
  return { ...card, contextSummaries: await resolveCardContext(card, { dataDir }) };
}
