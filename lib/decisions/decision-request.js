import { projectPermissionPolicy } from './project-permission-policy.js';
import { getWorkspaceWatcher, getWorkspaceWatcherActiveCycles } from '../persist/workspace-watchers-persist.js';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createDecision, getDecision } from './decision-store.js';
import { getTodoRepository } from '../persist/todo-repository.js';
import { getTodo } from '../persist/todos-store.js';
import { resolveTodoPlanGateApproval } from '../todo-plan-gate.js';
import { normalizeContextRefs, watcherHumanContext } from './decision-context.js';
import { removeDecisionScreenshotsDir, saveDecisionScreenshots } from './decision-screenshots.js';
import { samePath } from '../same-path.js';
import { msgLang } from '../messages.js';
import { resolveCommunicationLanguage } from '../communication-language.js';

export const DECISION_WAIT_MAX_MS = 24_000;
export const OTHER_ANSWER_ID = '__other__';
/** Answer id of a multiple-choice card resolved with several options; the chosen ids travel in `optionIds`. */
export const MULTI_ANSWER_ID = '__multi__';
/**
 * Options used when a producer sent no valid ones, in the communication language.
 *
 * @param {string} [lang]
 */
export function fallbackDecisionOptions(lang = resolveCommunicationLanguage()) {
  return [
    { id: 'reply', label: msgLang(lang, 'decisions.watcher.fallbackReplyLabel'), effect: msgLang(lang, 'decisions.watcher.fallbackReplyEffect') },
    { id: 'defer', label: msgLang(lang, 'decisions.watcher.fallbackDeferLabel'), effect: msgLang(lang, 'decisions.watcher.fallbackDeferEffect') },
  ];
}
export const DECISION_PROMPT_RULE = 'Never end with an open question. Prepare 2–4 options (label and effect), indicate a recommendation, and justify it in one sentence.';

/** Producer metadata cannot lower the registry classification. */
export function normalizeDecisionOptions(input) {
  const options = Array.isArray(input.options) ? input.options.map((o, i) => ({
    id: typeof o?.id === 'string' ? o.id.trim() : `option_${i + 1}`,
    label: typeof o?.label === 'string' ? o.label.trim() : '',
    effect: typeof o?.effect === 'string' ? o.effect.trim() : '',
    ...(o?.risk === 'high' ? { risk: 'high' } : {}),
    // Explicit producer intent; never inferred from label/effect text.
    ...(['resume', 'defer', 'none'].includes(o?.continuation) ? { continuation: o.continuation } : {}),
  })) : [];
  const valid = options.length >= 2 && options.length <= 4
    && options.every((o) => o.id && o.id !== OTHER_ANSWER_ID && o.id !== MULTI_ANSWER_ID && o.label && o.effect)
    && new Set(options.map((o) => o.id)).size === options.length
    && options.some((o) => o.id === input.recommended)
    && typeof input.why === 'string' && Boolean(input.why.trim());
  const extras = {
    ...(typeof input.blockerKey === 'string' && input.blockerKey.trim() ? { blockerKey: input.blockerKey.trim().slice(0, 200) } : {}),
    ...(typeof input.question === 'string' && input.question.trim() ? { question: input.question.trim().slice(0, 1000) } : {}),
  };
  return valid ? { options, recommended: input.recommended, why: input.why.trim(), violation: false, ...extras }
    : { ...extras, options: fallbackDecisionOptions(), recommended: 'reply', why: msgLang(resolveCommunicationLanguage(), 'decisions.watcher.fallbackWhy'), violation: true };
}

/**
 * Creation and scoped reading only; resolution has no agent-facing operation.
 * @param {string} dataDir
 * @param {Record<string, any>} input
 * @param {{signal?: AbortSignal}} [options]
 */
export async function requestDecision(dataDir, input, { signal } = {}) {
  let card;
  if (input.decisionId) {
    card = await getDecision(dataDir, input.decisionId);
    if (!card || card.workspaceFolder !== input.workspaceFolder || card.subject.chatId !== input.chatId) {
      throw Object.assign(new Error('Decision outside calling chat'), { code: 'OUT_OF_SCOPE' });
    }
  } else {
    if (input.kind === 'settings_change') {
      throw Object.assign(new Error('Use settings_set to propose a change'), { code: 'OUT_OF_SCOPE' });
    }
    const permission = projectPermissionPolicy(input.kind);
    if (permission) {
      throw Object.assign(new Error('Use ' + permission.tool + ' to request this permission'), { code: 'OUT_OF_SCOPE' });
    }
    if (input.kind === 'operator_proposal') {
      throw Object.assign(new Error('Use operator_propose to create an operator proposal'), { code: 'OUT_OF_SCOPE' });
    }
    if (input.kind === 'triage_proposal') {
      throw Object.assign(new Error('Use operator_triage_propose to create a triage proposal'), { code: 'OUT_OF_SCOPE' });
    }
    if (input.kind === 'doc_proposal') {
      throw Object.assign(new Error('Use doc_propose_* to create a Docs proposal'), { code: 'OUT_OF_SCOPE' });
    }
    if (!input.chatId || !input.idempotencyKey || !input.title) {
      throw Object.assign(new Error('chatId, title and idempotencyKey required'), { code: 'VALIDATION_ERROR' });
    }
    const normalized = normalizeDecisionOptions(input);
    if (normalized.violation) throw Object.assign(new Error('Provide 2–4 options, recommended option id and why'), { code: 'VALIDATION_ERROR' });
    // Refuse bad context references before any screenshot is written.
    const context = normalizeContextRefs(input.context);
    const hasScreenshots = Array.isArray(input.screenshots) && input.screenshots.length > 0;
    const preId = hasScreenshots ? randomUUID() : undefined;
    let screenshotEvidence = [];
    if (hasScreenshots && preId) {
      screenshotEvidence = await saveDecisionScreenshots(dataDir, preId, input.screenshots, {
        workspaceFolder: input.workspaceFolder,
        chatId: input.chatId,
        optionIds: normalized.options.map((o) => o.id),
      });
    }
    const baseEvidence = Array.isArray(input.evidence) ? input.evidence : [];
    // Several answers are only delivered to the asking chat; a todo-bound needs_human card resumes one continuation.
    const multiple = input.multiple === true && (input.kind || 'question') !== 'needs_human';
    try {
      card = await createDecision(dataDir, {
        ...input, ...normalized, multiple, context,
        ...(preId ? { id: preId } : {}),
        evidence: [...screenshotEvidence, ...baseEvidence],
        kind: input.kind || 'question',
        subject: { chatId: input.chatId, updatedAt: input.idempotencyKey },
        dedupeKey: `request:${input.workspaceFolder}:${input.chatId}:${input.idempotencyKey}`,
        producer: input.chatId,
      });
      // If dedupe returned an existing card with another id, drop the unused files we just wrote.
      if (preId && card?.id && card.id !== preId) removeDecisionScreenshotsDir(dataDir, preId);
    } catch (error) {
      if (preId) removeDecisionScreenshotsDir(dataDir, preId);
      throw error;
    }
  }
  const waitMs = Math.min(DECISION_WAIT_MAX_MS, Math.max(0, Number(input.waitMs) || 0));
  const deadline = Date.now() + waitMs;
  while (['pending', 'deciding'].includes(card.status) && Date.now() < deadline && !signal?.aborted) {
    try { await delay(Math.min(200, deadline - Date.now()), undefined, { signal }); }
    catch (error) { if (error.name !== 'AbortError') throw error; break; }
    card = await getDecision(dataDir, card.id);
  }
  const pending = ['pending', 'deciding'].includes(card.status);
  if (!pending && card.status === 'decided' && input.chatId && card.subject?.chatId === input.chatId) {
    const { findMailboxByIdempotencyKey } = await import('../persist/delegation-mailbox-persist.js');
    const queued = findMailboxByIdempotencyKey(`decision:${card.id}`);
    if (queued?.status === 'queued' && queued.toChatId === input.chatId) {
      const { consumeQueuedHumanAnswer } = await import('./decision-chat-wake.js');
      await consumeQueuedHumanAnswer({ requestId: `decision:${card.id}`, chatId: input.chatId }).catch(() => false);
    }
  }
  // The target project's task list belongs to the human picker, never to the requesting agent.
  if (card.kind === 'project_todo_start' && card.subject.choices) {
    const { choices, ...subject } = card.subject;
    return { ok: true, decision: { ...card, subject }, pending };
  }
  return { ok: true, decision: card, pending };
}

/**
 * Workspace-scoped, read-only lookup of one card (used by the `decision` chat widget). Unlike
 * `requestDecision` it does not require the calling chat to be the card's producer: any chat of the
 * same workspace may display it, e.g. a card raised by an ephemeral Watcher orchestrator chat.
 * It never waits, never creates and never resolves; a missing card or another workspace is `OUT_OF_SCOPE`.
 * @param {string} dataDir
 * @param {{ decisionId: string, workspaceFolder: string }} input
 */
export async function readDecisionInWorkspace(dataDir, { decisionId, workspaceFolder } = /** @type {any} */ ({})) {
  const id = String(decisionId || '').trim();
  const folder = String(workspaceFolder || '').trim();
  const card = id && folder ? await getDecision(dataDir, id) : null;
  if (!card || !card.workspaceFolder || !samePath(card.workspaceFolder, folder)) {
    throw Object.assign(new Error('Decision outside calling workspace'), { code: 'OUT_OF_SCOPE' });
  }
  return { ok: true, decision: card, pending: ['pending', 'deciding'].includes(card.status) };
}

/**
 * Pure scope-version formatter over already-loaded todos so callers that already fetched the rows
 * (or require strict error handling without `.catch(() => null)`) compute the exact same token.
 *
 * @param {string[]} todoIds
 * @param {Map<string, Record<string, any> | null> | Record<string, Record<string, any> | null>} todos
 */
export function formatDecisionScopeVersion(todoIds, todos) {
  const ids = [...new Set((todoIds || []).map(String))].sort();
  const lookup = todos instanceof Map ? todos : new Map(Object.entries(todos || {}));
  const parts = [];
  for (const id of ids) {
    const row = lookup.get(id) || null;
    // Plan revision plus a hash of the todo text: an edited body changes what the answer was given for.
    const text = row ? createHash('sha1').update(`${row.title || ''}\u0000${row.body || row.description || ''}`).digest('hex').slice(0, 12) : '';
    parts.push(row ? `${id}:${row.plan?.markdownUpdatedAt || row.plan?.updatedAt || '0'}:${text}` : `${id}:missing`);
  }
  return parts.join('|') || 'none';
}

/** Version of the scope a question was raised for: the plan revision of each related todo. */
export async function computeDecisionScopeVersion(dataDir, workspaceFolder, todoIds) {
  const ids = [...new Set((todoIds || []).map(String))].sort();
  // Lazy: the todo stack is not loaded with every importer of the request helpers.
  const { getTodo } = await import('../persist/todos-store.js');
  /** @type {Map<string, Record<string, any> | null>} */
  const todos = new Map();
  for (const id of ids) {
    todos.set(id, await getTodo(dataDir, workspaceFolder, id).catch(() => null));
  }
  return formatDecisionScopeVersion(ids, todos);
}

/** Relation types a decision may reference; anything else is refused instead of stored untyped. */
export const DECISION_REF_TYPES = Object.freeze(['todo', 'chat', 'cycle', 'delegation', 'scout_finding', 'patch', 'material', 'git_commit']);

/**
 * Validate typed source references. Entries need a known `type` and a non-empty string `id`; duplicates collapse.
 * @param {unknown} refs
 * @returns {{ type: string, id: string }[]}
 */
export function normalizeDecisionRefs(refs) {
  if (refs === undefined || refs === null) return [];
  if (!Array.isArray(refs)) throw Object.assign(new Error('relations.refs must be an array'), { code: 'VALIDATION' });
  const seen = new Set();
  const out = [];
  for (const ref of refs) {
    const type = typeof ref?.type === 'string' ? ref.type : '';
    const id = typeof ref?.id === 'string' ? ref.id.trim() : '';
    if (!DECISION_REF_TYPES.includes(type) || !id || id.length > 512) throw Object.assign(new Error('Invalid decision relation reference'), { code: 'VALIDATION' });
    if (seen.has(`${type}\u0000${id}`)) continue;
    seen.add(`${type}\u0000${id}`);
    out.push({ type, id });
  }
  return out;
}

/** Identity of what a card proposes: changed question, options or effects make a new proposal version. */
export function computeProposalHash(normalized) {
  const body = JSON.stringify({
    q: normalized.question || '',
    o: (normalized.options || []).map((o) => [o.id, o.label, o.effect, o.continuation || '']),
  });
  return createHash('sha1').update(body).digest('hex').slice(0, 12);
}

/** Rows of the report todos that still exist; a failed read only drops that todo from the context. */
async function reportTodos(dataDir, workspaceFolder, todoIds) {
  const rows = await Promise.all((Array.isArray(todoIds) ? todoIds.slice(0, 5) : [])
    .map((id) => getTodo(dataDir, workspaceFolder, id).catch(() => null)));
  return rows.filter(Boolean);
}

/**
 * True when every todo of a new card still waits behind a closed plan gate: such a card was raised
 * before the plan was approved and a later approval makes it moot (`plan_approved`). A read failure
 * returns undefined, which leaves the card on the legacy rule instead of guessing.
 *
 * @param {string} dataDir
 * @param {string} workspaceFolder
 * @param {string[]} todoIds
 * @param {Record<string, any>} policy
 * @returns {Promise<boolean | undefined>}
 */
async function planUnapprovedForAll(dataDir, workspaceFolder, todoIds, policy) {
  if (!todoIds.length) return false;
  try {
    const items = await getTodoRepository(dataDir).gateClosure(workspaceFolder, todoIds);
    return todoIds.every((id) => {
      const row = items.find((item) => String(item?.id || '') === id);
      if (!row) return false;
      const gate = resolveTodoPlanGateApproval(items, row, policy);
      return gate.gated && !gate.approvedAt;
    });
  } catch {
    return undefined;
  }
}

export async function createWatcherHumanDecision(dataDir, workspaceFolder, report) {
  const watcher = getWorkspaceWatcher(workspaceFolder, { dataDir });
  const cycle = getWorkspaceWatcherActiveCycles(watcher).find((row) => row.cycleId === report.cycleId && row.chatId === report.chatId);
  const closed = watcher?.cycleChats?.find((row) => row.cycleId === report.cycleId && row.id === report.chatId);
  if ((cycle?.planOnly === true || closed?.mode === 'plan') && String(report.blockerKey || '').startsWith('plan_approval:')) {
    return { warning: 'plan_wait_is_not_a_decision' };
  }
  const normalized = normalizeDecisionOptions(report);
  const todoIds = [...new Set((report.todoIds || []).map(String))].sort();
  const blockerKey = normalized.blockerKey || '';
  const scopeVersion = await computeDecisionScopeVersion(dataDir, workspaceFolder, todoIds);
  const planUnapprovedAtCreation = await planUnapprovedForAll(dataDir, workspaceFolder, todoIds, watcher?.policy || {});
  // A stable blocker key makes the question independent of the cycle: the same blocker on the same todos
  // reuses one card until the scope changes. Reports without a key keep the legacy per-cycle card.
  const dedupeKey = blockerKey ? `watcher:${workspaceFolder}:${todoIds.join(',')}:${blockerKey}` : `watcher:${workspaceFolder}:${report.cycleId}`;
  const proposalHash = computeProposalHash(normalized);
  const refs = normalizeDecisionRefs([
    ...todoIds.map((id) => ({ type: 'todo', id })),
    ...(report.chatId ? [{ type: 'chat', id: String(report.chatId) }] : []),
    ...(report.cycleId ? [{ type: 'cycle', id: String(report.cycleId) }] : []),
    ...(Array.isArray(report.sources) ? report.sources : []),
  ]);
  const { summary, evidence } = watcherHumanContext(report, await reportTodos(dataDir, workspaceFolder, todoIds));
  const card = await createDecision(dataDir, {
    ...normalized, kind: 'needs_human', workspaceFolder,
    // The proposal hash is part of the revision: a changed question/options supersedes the earlier card.
    subject: { chatId: report.chatId, updatedAt: blockerKey ? `scope:${scopeVersion}:${proposalHash}` : report.reportId, todoIds },
    title: normalized.question || msgLang(resolveCommunicationLanguage(), 'decisions.watcher.title'), summary, evidence,
    dedupeKey, producer: report.chatId,
    origin: { schemaVersion: 1, kind: 'watcher_report', cycleId: report.cycleId || '', chatId: report.chatId || '', reportId: report.reportId || '' },
    relations: {
      schemaVersion: 2, todoIds, chatId: report.chatId || '', cycleId: report.cycleId || '', scopeVersion, proposalHash,
      structured: Boolean(blockerKey), refs,
      ...(typeof planUnapprovedAtCreation === 'boolean' ? { planUnapprovedAtCreation } : {}),
      journeyId: `journey:${createHash('sha1').update(`${workspaceFolder}\u0000${todoIds.join(',')}\u0000${blockerKey || report.cycleId || ''}`).digest('hex').slice(0, 16)}`,
    },
  });
  return { decision: card, ...(normalized.violation || report.violation ? {
    warning: 'needs_human requires 2–4 options, recommended and why; fallback options used.',
  } : {}) };
}

/**
 * Distinct option ids of a multiple-choice answer, or null when the card does not allow several answers
 * or any id is not one of its options.
 *
 * @param {Record<string, any>} card
 * @param {unknown} optionIds
 * @returns {string[] | null}
 */
export function validMultiOptionIds(card, optionIds) {
  if (card?.multiple !== true || !Array.isArray(optionIds)) return null;
  const known = new Set((card.options || []).map((option) => option.id));
  const ids = [...new Set(optionIds.filter((id) => typeof id === 'string'))];
  if (!ids.length || ids.length !== optionIds.length || ids.some((id) => !known.has(id))) return null;
  // Card order, not click order, so the answer reads the same way as the card.
  return card.options.map((option) => option.id).filter((id) => ids.includes(id));
}
