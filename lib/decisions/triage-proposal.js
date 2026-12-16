/**
 * `triage_proposal` decision cards (docs/decision-cards.md, "Triage proposals"): 2–4 options, each carrying a
 * package of allowlisted actions on one todo. A producer (operator, Scout) only CREATES the card; the owner answers
 * on the human route `POST /api/decisions/:id` and the server runs the chosen package deterministically, without an
 * LLM. Closing actions never close anything themselves: their only effect is a human-only `integration` card.
 *
 * Execution model: the route claims the card (pending -> deciding). Step 1 compares the todo revision with
 * `subject.updatedAt`; every later step uses the `updatedAt` returned by its own previous write (revision chain).
 * A foreign change between steps is a CONFLICT: the package stops and the card ends `stale` with the steps done.
 * Before a step runs, its write-ahead intent (`triageProgress.pending`, with the chain revision) is recorded on the
 * card; after the step, `triageProgress.stepsDone` is. A resumed package (after a crash and the human-only reopen)
 * skips finished steps. Each step leaves a `[triage <cardId>#<n>]` token in the todo changelog (or integration
 * reason). A step whose intent was recorded and whose atomic receipt matches the exact current revision is adopted instead of
 * re-run — also the first step — and its effects outside the todo (Watcher reset, integration card) are completed
 * idempotently before it counts as done. Any other revision change is foreign and stops the package as stale.
 */
import { createHash } from 'node:crypto';
import { addTodo, getTodo, updateTodo } from '../persist/todos-store.js';
import { addOperatorNote } from '../persist/operator-journal-persist.js';
import { appendChatNotice } from '../persist/chat-history-service.js';
import { acceptWorkspaceWatcherScopeRequest } from '../workspace-watcher-cycle-close.js';
import { captureWatcherEffects, completeWatcherEffects } from '../persist/watcher-effect-recovery.js';
import { operationDigest, readTodoOperation, requireCurrentOperation } from '../persist/todo-operation.js';
import { rejectWorkspaceTodoIntegration } from '../workspace-watcher-integration.js';
import { summarizeTodoIntegration } from '../todo-integration-read.js';
import { readAutonomyState } from './decision-autonomy.js';
import { OTHER_ANSWER_ID } from './decision-request.js';
import { changeDecision, createDecision, listDecisions } from './decision-store.js';
import { OPERATOR_PROPOSAL_HUMAN_ONLY_ACTIONS } from './operator-proposal.js';
import { msgLang } from '../messages.js';
import { resolveCommunicationLanguage } from '../communication-language.js';

export const TRIAGE_PROPOSAL_KIND = 'triage_proposal';
/**
 * Server risk registry per action (docs/decision-cards.md, "Triage proposals"). The producer never supplies risk:
 * an option is as risky as its riskiest action, and never below the kind minimum (`medium`).
 */
export const TRIAGE_ACTION_RISK = Object.freeze({
  append_note: 'medium',
  set_ready: 'medium',
  defer_todo: 'medium',
  move_todo: 'medium',
  start_plan_review: 'medium',
  extend_scope: 'medium',
  create_port_leaf: 'medium',
  reject_stale_patch: 'high',
  close_with_commit: 'high',
  close_no_code: 'high',
});
export const TRIAGE_ACTIONS = Object.freeze(Object.keys(TRIAGE_ACTION_RISK));
/** Closing actions only create a human-only `integration` card; they must be the last action of a package. */
export const TRIAGE_CLOSE_ACTIONS = Object.freeze(['close_with_commit', 'close_no_code']);
/** Manual-only matters: never in a package (data cutover/migration, deletion, push/merge, security, secrets). */
export const TRIAGE_MANUAL_ONLY_ACTIONS = Object.freeze([
  ...OPERATOR_PROPOSAL_HUMAN_ONLY_ACTIONS,
  'delete_todo', 'delete', 'cutover', 'migrate_data', 'data_migration', 'push', 'merge', 'force_push',
  'security_setting', 'set_secret', 'secrets',
]);
export const DEFAULT_TRIAGE_DAILY_LIMIT = 10;
const MAX_ACTIONS_PER_OPTION = 8;
const TEXT_MAX = 2000;
const FILES_MAX = 50;
const RISK = { low: 0, medium: 1, high: 2 };

const invalid = (message) => Object.assign(new Error(message), { code: 'VALIDATION' });
const text = (value, max = TEXT_MAX) => String(value ?? '').trim().slice(0, max);

/** Validates one action of a package and returns its normalized `{ action, params }`. */
export function validateTriageAction(entry) {
  const action = String(entry?.action ?? '');
  if (TRIAGE_MANUAL_ONLY_ACTIONS.includes(action)) throw invalid(`Action is manual-only and never part of a package: ${action}`);
  if (!TRIAGE_ACTIONS.includes(action)) throw invalid(`Unsupported triage action: ${action || '(empty)'}`);
  const params = entry?.params && typeof entry.params === 'object' && !Array.isArray(entry.params) ? entry.params : {};
  const reason = text(params.reason, 1000);
  switch (action) {
    case 'append_note': {
      const note = text(params.text);
      if (!note) throw invalid('append_note: params.text required');
      return { action, params: { text: note } };
    }
    case 'set_ready':
      return { action, params: { note: text(params.note) } };
    case 'defer_todo': {
      const until = text(params.until, 40);
      if (until && !Number.isFinite(Date.parse(until))) throw invalid('defer_todo: until must be an ISO date');
      if (!reason) throw invalid('defer_todo: params.reason required');
      return { action, params: { reason, until } };
    }
    case 'move_todo': {
      if (typeof params.parentId !== 'string') throw invalid('move_todo: params.parentId required (empty string = root)');
      return { action, params: { parentId: params.parentId.trim() } };
    }
    case 'extend_scope': {
      if (params.files == null) return { action, params: { files: null, reason } };
      if (!Array.isArray(params.files) || !params.files.length
        || params.files.some((file) => typeof file !== 'string' || !file.trim() || file.length > 300)) {
        throw invalid('extend_scope: files must be a non-empty array of strings');
      }
      if (params.files.length > FILES_MAX) throw invalid('extend_scope: too many files');
      return { action, params: { files: params.files.map((file) => file.trim()), reason } };
    }
    case 'create_port_leaf':
      return { action, params: { title: text(params.title, 300), note: text(params.note) } };
    case 'close_with_commit': {
      const commit = text(params.commit, 64);
      if (commit && !/^[0-9a-f]{7,40}$/i.test(commit)) throw invalid('close_with_commit: commit must be a 7–40 character hex sha');
      return { action, params: { commit, reason } };
    }
    default:
      // start_plan_review, reject_stale_patch, close_no_code
      return { action, params: { reason } };
  }
}

/** Validates a package (1..8 actions, a closing action only last) and returns it normalized. */
export function validateTriagePackage(actions) {
  if (!Array.isArray(actions) || !actions.length || actions.length > MAX_ACTIONS_PER_OPTION) {
    throw invalid(`Each option needs 1–${MAX_ACTIONS_PER_OPTION} actions`);
  }
  const clean = actions.map(validateTriageAction);
  clean.forEach((step, index) => {
    if (TRIAGE_CLOSE_ACTIONS.includes(step.action) && index !== clean.length - 1) {
      throw invalid(`${step.action} must be the last action of its package`);
    }
  });
  return clean;
}

/** Option risk from the server registry: the riskiest action, never below the kind minimum. */
export function packageRisk(actions) {
  return actions.reduce((risk, step) => (RISK[TRIAGE_ACTION_RISK[step.action]] > RISK[risk] ? TRIAGE_ACTION_RISK[step.action] : risk), 'medium');
}

/** Validates the producer input (2–4 options with packages, recommendation, justification). */
export function validateTriageProposal(input = {}) {
  const raw = Array.isArray(input.options) ? input.options : [];
  if (raw.length < 2 || raw.length > 4) throw invalid('A triage proposal needs 2–4 options');
  const options = raw.map((option, index) => {
    const id = text(option?.id, 64) || `option_${index + 1}`;
    const label = text(option?.label, 200);
    const effect = text(option?.effect, 500);
    if (!label || !effect) throw invalid('Each option needs label and effect');
    if (id === OTHER_ANSWER_ID) throw invalid('Option id is reserved');
    return { id, label, effect, actions: validateTriagePackage(option?.actions) };
  });
  if (new Set(options.map((o) => o.id)).size !== options.length) throw invalid('Option ids must be unique');
  const recommended = text(input.recommended, 64);
  if (!options.some((o) => o.id === recommended)) throw invalid('recommended must name one of the options');
  const why = text(input.why, 500);
  if (!why) throw invalid('why required');
  return { options, recommended, why };
}

export function triageDailyLimit(dataDir) {
  const { policy } = readAutonomyState(dataDir);
  return Number.isFinite(policy.triageDailyLimit) ? policy.triageDailyLimit : DEFAULT_TRIAGE_DAILY_LIMIT;
}

/** Triage cards created in the workspace during the UTC day of `now`. */
export function triageCardsCreatedToday(cards, now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  return cards.filter((card) => card.kind === TRIAGE_PROPOSAL_KIND && String(card.createdAt || '').slice(0, 10) === day).length;
}

/** Creation runs one at a time per workspace so two producers cannot both pass the daily limit check. */
const createTails = new Map();
function serialize(key, task) {
  const run = (createTails.get(key) || Promise.resolve()).then(task, task);
  const tail = run.catch(() => {});
  createTails.set(key, tail);
  void tail.then(() => { if (createTails.get(key) === tail) createTails.delete(key); });
  return run;
}

/**
 * Producer-facing creation. The same todo revision and packages give one card (dedupeKey); a new card past the
 * daily limit is refused with code `TRIAGE_DAILY_LIMIT`.
 */
export async function createTriageProposalCard(dataDir, input) {
  const { workspaceFolder, todoId, producer = 'operator', operatorChatId = '', now = Date.now() } = input;
  const clean = validateTriageProposal(input);
  const todo = await getTodo(dataDir, workspaceFolder, todoId);
  if (!todo) throw invalid('Todo not found');
  for (const option of clean.options) {
    for (const step of option.actions) {
      if (step.action === 'move_todo' && step.params.parentId === todo.id) throw invalid('move_todo: a todo cannot be its own parent');
    }
  }
  const hash = createHash('sha256').update(JSON.stringify(clean.options.map((o) => [o.id, o.actions]))).digest('hex').slice(0, 16);
  const dedupeKey = `triage_proposal:${workspaceFolder}:${todo.id}:${hash}`;
  return serialize(workspaceFolder, async () => {
    const cards = await listDecisions(dataDir, workspaceFolder);
    const existing = cards.find((card) => card.dedupeKey === dedupeKey && card.subject?.updatedAt === todo.updatedAt);
    if (existing) return existing;
    const limit = triageDailyLimit(dataDir);
    if (triageCardsCreatedToday(cards, now) >= limit) {
      throw Object.assign(new Error(`Daily triage card limit reached (${limit})`), { code: 'TRIAGE_DAILY_LIMIT', limit });
    }
    const packages = Object.fromEntries(clean.options.map((o) => [o.id, o.actions]));
    return createDecision(dataDir, {
      kind: TRIAGE_PROPOSAL_KIND, workspaceFolder, producer, recommended: clean.recommended, why: clean.why,
      options: clean.options.map(({ id, label, effect, actions }) => ({ id, label, effect, risk: packageRisk(actions), reversible: false })),
      onTimeout: 'nothing',
      subject: { todoId: todo.id, updatedAt: todo.updatedAt, packages, operatorChatId: text(operatorChatId, 128) },
      title: text(input.title, 300) || `Triage: ${todo.title}`,
      summary: text(input.summary),
      evidence: Array.isArray(input.evidence) ? input.evidence.slice(0, 20) : [],
      dedupeKey,
      harnessChatId: operatorChatId || todo.orchestratorChatId || todo.chatId || '',
    });
  });
}

const tokenOf = (card, index) => `[triage ${card.id}#${index + 1}]`;
/** Stable logical request identity; the storage receipt binds it to an exact input/output revision. */
export function triageStepOperation(card, index, optionId, chain) {
  return { operationId: `triage:${card.id}:${index + 1}`,
    requestDigest: operationDigest({ workspace: card.workspaceFolder, todoId: card.subject.todoId,
      optionId, index, step: card.subject.packages[optionId][index], expectedRevision: chain }) };
}
const itemOf = (doc, id) => (Array.isArray(doc?.items) ? doc.items.find((row) => row.id === id) : null) || null;
const conflict = (message) => Object.assign(new Error(message), { code: 'CONFLICT' });

function localizedIntegrationText() {
  const lang = resolveCommunicationLanguage();
  const text = (key) => msgLang(lang, `decisions.triage.${key}`);
  return {
    options: [
      { id: 'confirm', label: text('confirmLabel'), effect: text('confirmEffect') },
      { id: 'no_code', label: text('noCodeLabel'), effect: text('noCodeEffect') },
    ],
    title: (title) => msgLang(lang, 'decisions.triage.title', { title }),
  };
}

/** The human-only `integration` card a closing action leads to; deduplicated with the gate-derived card. */
async function ensureIntegrationCard(dataDir, card, todo, step) {
  const localized = localizedIntegrationText();
  const created = await createDecision(dataDir, {
    kind: 'integration', workspaceFolder: card.workspaceFolder, producer: 'triage-proposal',
    subject: {
      todoId: todo.id, updatedAt: todo.updatedAt, origin: TRIAGE_PROPOSAL_KIND, triageDecisionId: card.id,
      ...(step.params.commit ? { commit: step.params.commit } : {}),
    },
    title: localized.title(todo.title), summary: step.params.reason || String(todo.title || ''),
    evidence: [summarizeTodoIntegration(todo), { action: step.action, ...step.params }],
    dedupeKey: `integration:${card.workspaceFolder}:${todo.id}`, options: localized.options,
    recommended: step.action === 'close_no_code' ? 'no_code' : 'confirm', onTimeout: 'nothing',
    harnessChatId: todo.orchestratorChatId || todo.chatId || '',
  });
  return created?.id || '';
}

function portLeafBody(old, note, card) {
  return [
    '## Wynik',
    `Przenieść zmianę z liścia "${old.title}" (${old.id}) na obecny kod.`,
    '',
    '## Zakres',
    '- Odtworzyć intencję starego liścia na bieżącym HEAD zamiast nakładać stary patch.',
    '- Zachować kryteria odbioru starego liścia.',
    ...(note ? ['', '## Uwagi właściciela', note] : []),
    '',
    `Źródło: karta triage ${card.id}.`,
  ].join('\n');
}

/**
 * Runs one step. Returns `{ updatedAt, result }` with the subject revision after the step. Every write carries the
 * expected revision of the chain and the step token.
 */
async function runStep(dataDir, card, index, step, chain, operation) {
  const ws = card.workspaceFolder;
  const todoId = card.subject.todoId;
  const token = tokenOf(card, index);
  const note = (body) => ({ kind: 'note', text: `${body} ${token}`.slice(0, 1000) });
  const write = async (patch, result = {}) => {
    const doc = await updateTodo(dataDir, ws, todoId, { ...patch, operation: { ...operation, result }, expectedUpdatedAt: chain });
    return readTodoOperation(itemOf(doc, todoId), operation, chain).resultRevision;
  };
  switch (step.action) {
    case 'append_note': {
      const current = await getTodo(dataDir, ws, todoId);
      const body = `${String(current?.body || '').replace(/\s*$/, '')}\n\n## Owner note (triage)\n${step.params.text}\n`;
      return { updatedAt: await write({ body, appendChangelog: note('Owner note added (triage).') }) };
    }
    case 'set_ready': {
      const current = await getTodo(dataDir, ws, todoId);
      const body = step.params.note
        ? `${String(current?.body || '').replace(/\s*$/, '')}\n\n## Owner note (triage)\n${step.params.note}\n` : undefined;
      return { updatedAt: await write({ status: 'ready', ...(body ? { body } : {}), appendChangelog: note('Set ready by owner (triage).') }) };
    }
    case 'defer_todo':
      return { updatedAt: await write({
        status: 'deferred', deferredReason: step.params.reason, ...(step.params.until ? { deferredUntil: step.params.until } : {}),
        appendChangelog: note(`Deferred by owner (triage): ${step.params.reason}`),
      }) };
    case 'move_todo':
      return { updatedAt: await write({
        parentId: step.params.parentId || null,
        appendChangelog: note(`Moved by owner (triage) ${step.params.parentId ? `under ${step.params.parentId}` : 'to root level'}.`),
      }) };
    case 'start_plan_review': {
      const watcherEffects = captureWatcherEffects(dataDir, ws, [['planRequests', todoId], ['planRequests', `${todoId}#plan-review`]]);
      return { updatedAt: await write({ appendChangelog: note(`Plan review requested by owner (triage)${step.params.reason ? `: ${step.params.reason}` : ''}.`) }, { watcherEffects }) };
    }
    case 'extend_scope': {
      const result = await acceptWorkspaceWatcherScopeRequest({
        dataDir, workspaceFolder: ws, todoId, files: step.params.files ?? undefined,
        operation, expectedUpdatedAt: chain, actor: `owner via triage card ${token}`,
      });
      if (result.ok === false) {
        if (result.code === 'CONFLICT') throw conflict(result.message);
        throw Object.assign(new Error(result.message || 'Scope request not accepted'), { code: result.code || 'VALIDATION' });
      }
      return { updatedAt: result.updatedAt || (await getTodo(dataDir, ws, todoId))?.updatedAt || '' };
    }
    case 'reject_stale_patch': {
      const result = await rejectWorkspaceTodoIntegration({
        dataDir, workspaceFolder: ws, todoId, operation, expectedUpdatedAt: chain,
        reason: `Stale patch rejected by owner (triage)${step.params.reason ? `: ${step.params.reason}` : ''} ${token}`.slice(0, 1000),
      });
      if (!result?.ok) {
        if (result?.reason === 'conflict') throw conflict('Todo changed');
        throw Object.assign(new Error(`reject_stale_patch: ${result?.reason || 'failed'}`), { code: 'VALIDATION' });
      }
      // Only the todo's own integration target is supported: the write used the chain revision of this todo.
      return { updatedAt: result.item?.id === todoId ? result.item.updatedAt : (await getTodo(dataDir, ws, todoId))?.updatedAt || '' };
    }
    case 'create_port_leaf': {
      // Idempotent (keyed) creation before the token write: a crash in between re-runs the step without a duplicate.
      const portId = await addPortLeaf(dataDir, card, index, step, operation);
      const updatedAt = await write({ appendChangelog: note(`Port leaf ${portId} created by owner (triage).`) }, { createdTodoId: portId });
      return { updatedAt, result: { createdTodoId: portId } };
    }
    case 'close_with_commit':
    case 'close_no_code':
      // The integration card is created by finishStep (also on a resumed step).
      return { updatedAt: await write({ appendChangelog: note(`Closing proposed by owner (triage, ${step.action}); integration card created.`) }) };
    default:
      throw invalid(`Unsupported triage action: ${step.action}`);
  }
}

async function addPortLeaf(dataDir, card, index, step, operation) {
  const old = await getTodo(dataDir, card.workspaceFolder, card.subject.todoId);
  const added = await addTodo(dataDir, card.workspaceFolder, {
    title: step.params.title || `Przenieść na obecny kod: ${old.title}`.slice(0, 300),
    body: portLeafBody(old, step.params.note, card), status: 'idea',
    creationOperation: operation,
    sourceTodoId: old.id, idempotencyKey: `triage-port-${card.id}-${index + 1}`,
  });
  if (!added?.item?.id) throw new Error('Port leaf creation did not return its id');
  return added.item.id;
}

/**
 * Complete the continuation captured atomically in the todo receipt. Replaying these effects
 * is conditional on their original domain generations; progress is recorded only after completion.
 * Port results are recovered from their durable identity, never from an unverified token.
 */
async function finishStep(dataDir, card, index, step, operation, chain) {
  const ws = card.workspaceFolder;
  const todoId = card.subject.todoId;
  const todo = await getTodo(dataDir, ws, todoId);
  const receipt = readTodoOperation(todo, operation, chain);
  if (!receipt) throw new Error('Missing operation receipt');
  if (!['append_note', 'set_ready', 'defer_todo', 'move_todo'].includes(step.action)) requireCurrentOperation(todo, receipt);
  switch (step.action) {
    case 'start_plan_review':
      completeWatcherEffects(dataDir, ws, receipt.result.watcherEffects);
      return {};
    case 'extend_scope':
      await acceptWorkspaceWatcherScopeRequest({ dataDir, workspaceFolder: ws, todoId,
        operation, expectedUpdatedAt: chain, files: step.params.files ?? undefined });
      return {};
    case 'reject_stale_patch':
      await rejectWorkspaceTodoIntegration({ dataDir, workspaceFolder: ws, todoId, operation, expectedUpdatedAt: chain });
      return {};
    case 'close_with_commit':
    case 'close_no_code':
      return { integrationDecisionId: await ensureIntegrationCard(dataDir, card, todo, step) };
    case 'create_port_leaf': {
      const createdTodoId = receipt.result.createdTodoId;
      const port = createdTodoId && await getTodo(dataDir, ws, createdTodoId);
      if (!port || port.sourceTodoId !== todoId) throw new Error('Port leaf result is unavailable');
      return { createdTodoId };
    }
    default:
      return {};
  }
}

function journal(card, body, dataDir) {
  try {
    addOperatorNote({ workspaceFolder: card.workspaceFolder, clientId: 'decision_card', clientName: 'decision card', sessionId: card.id },
      { kind: 'decision', text: body.slice(0, 2000), todoId: card.subject.todoId }, { dataDir });
  } catch (error) { console.error('[decisions] operator journal write failed:', error?.message || error); }
}

/** A card with recorded progress (steps done or a started step) is resumable and bound to its option. */
export function hasTriageProgress(card) {
  const progress = card?.triageProgress;
  return Boolean(progress && typeof progress === 'object' && (progress.stepsDone?.length || progress.pending?.step));
}

/**
 * Effect of a human answer on a `triage_proposal` card. `claim` is the route's mutable `{ revision }` of the
 * `deciding` claim: progress writes advance it so the route's final transition still compares-and-swaps.
 * Returns `{ ok, response }`, or `{ ok: false, reason, cardDetails }` (reason `stale` ends the card stale).
 */
export async function executeTriageProposal(card, optionId, dataDir, reason = '', claim = null,
  hooks = /** @type {{ checkpoint?: (phase: string, step: number) => void | Promise<void> }} */ ({})) {
  const subject = card.subject || {};
  const progress = card.triageProgress && typeof card.triageProgress === 'object' ? card.triageProgress : null;
  if (hasTriageProgress(card) && progress.optionId !== optionId) return { ok: false, reason: 'stale', cardDetails: { staleReason: 'partial_other_option' } };
  if (optionId === OTHER_ANSWER_ID) {
    const answer = text(reason, 4000);
    if (!answer) return { ok: false, reason: 'answer_required' };
    const todo = await getTodo(dataDir, card.workspaceFolder, subject.todoId);
    const chatId = subject.operatorChatId || todo?.orchestratorChatId || todo?.chatId || todo?.createdByChatId || '';
    if (!chatId) return { ok: false, reason: 'answer_required' };
    const response = { decisionId: card.id, kind: card.kind, optionId, option: null, text: answer, todoIds: [subject.todoId] };
    const delivered = await appendChatNotice(chatId, `${card.title || 'Decision'} → ${answer}`,
      { action: 'decision_response', decisionId: card.id, todoId: String(subject.todoId || '') });
    return delivered?.ok ? { ok: true, response } : { ok: false, reason: 'chat_delivery_failed' };
  }
  const rawPackage = subject.packages?.[optionId];
  if (!rawPackage) return { ok: false, reason: 'unknown_option' };
  let steps;
  // A stored package that no longer validates (forged or the allowlist shrank) is terminal: stale, no effect.
  try { steps = validateTriagePackage(rawPackage); } catch { return { ok: false, reason: 'stale', cardDetails: { staleReason: 'invalid_package' } }; }

  const stepsDone = [...(progress?.stepsDone || [])];
  const results = [...(progress?.results || [])];
  let chain = progress?.chainUpdatedAt || subject.updatedAt;
  // Write-ahead intent of a step that was started but not recorded (crash between its effect and `record`).
  let pending = progress?.pending && progress.pending.chainUpdatedAt === chain ? progress.pending.step : 0;
  const ref = claim || { revision: card.revision };
  const save = async (triageProgress) => {
    const next = await changeDecision(dataDir, card.id, ref.revision, 'deciding', { triageProgress }, 'deciding');
    if (!next) throw conflict('Decision claim changed during execution');
    ref.revision = next.revision;
  };
  const record = () => save({
    optionId, stepsDone: [...stepsDone], results: [...results], chainUpdatedAt: chain, updatedAt: new Date().toISOString(),
    ...(pending ? { pending: { step: pending, chainUpdatedAt: chain } } : {}),
  });
  const stopped = (staleReason, index, message = '') => ({
    ok: false, reason: 'stale',
    cardDetails: { staleReason, triageStoppedAt: { step: index + 1, action: steps[index].action, message: String(message).slice(0, 300) } },
    stepsDone: [...stepsDone],
  });
  /**
   * A step threw. Nothing of it written: the intent is dropped; with no step done the card goes back to pending and
   * any option may be chosen, otherwise the package stops stale with the steps done. Its todo write landed but a
   * later effect failed: the intent stays and the card goes back to pending, so answering the same option again
   * adopts the write and completes the step.
   */
  const failed = async (index, error) => {
    const message = String(error?.message || error);
    const todo = await getTodo(dataDir, card.workspaceFolder, subject.todoId).catch(() => null);
    if (todo?.updatedAt === chain && steps[index].action !== 'create_port_leaf') {
      pending = 0;
      if (stepsDone.length) {
        await record();
        return stopped('step_failed', index, message);
      }
      await save(null);
    }
    return { ok: false, reason: `step_failed: ${steps[index].action}: ${message.slice(0, 200)}`, stepsDone: [...stepsDone] };
  };

  for (let index = 0; index < steps.length; index += 1) {
    if (stepsDone.includes(index + 1)) continue;
    const step = steps[index];
    const todo = await getTodo(dataDir, card.workspaceFolder, subject.todoId);
    if (!todo) return stopped('todo_missing', index);
    const operation = triageStepOperation(card, index, optionId, chain);
    let receipt;
    try { receipt = readTodoOperation(todo, operation, chain); }
    catch (error) { return stopped('conflict', index, error.message); }
    if (todo.updatedAt !== chain) {
      // Crash after the step's todo write but before its progress record. Adopt the step only when this card
      // announced it (write-ahead `pending` on the same chain revision) and its receipt proves the exact
      // current revision; any other change is foreign and stops the package. finishStep completes the step's other effects.
      if (pending === index + 1 && receipt && todo.updatedAt === receipt.resultRevision) {
        try {
          const result = await finishStep(dataDir, card, index, step, operation, chain);
          requireCurrentOperation(await getTodo(dataDir, card.workspaceFolder, subject.todoId), receipt);
          chain = todo.updatedAt;
          pending = 0;
          stepsDone.push(index + 1);
          results.push({ step: index + 1, action: step.action, resumed: true, ...result });
        } catch (error) {
          if (error?.code === 'CONFLICT') return stopped('conflict', index, error.message);
          return failed(index, error);
        }
        await record();
        if ((await getTodo(dataDir, card.workspaceFolder, subject.todoId))?.updatedAt !== chain) return stopped('conflict', index, 'Todo changed by someone else');
        continue;
      }
      return stopped('conflict', index, 'Todo changed by someone else');
    }
    await hooks.checkpoint?.('before_intent', index + 1);
    pending = index + 1;
    await record();
    await hooks.checkpoint?.('intent_recorded', index + 1);
    let out;
    try {
      out = await runStep(dataDir, card, index, step, chain, operation);
    } catch (error) {
      if (error?.code === 'CONFLICT') return stopped('conflict', index, error.message);
      return failed(index, error);
    }
    // Test failure-injection seams bracket committed state; they are never serialized or exposed over HTTP.
    await hooks.checkpoint?.('todo_committed', index + 1);
    let result;
    try {
      result = await finishStep(dataDir, card, index, step, operation, chain);
    } catch (error) {
      if (error?.code === 'CONFLICT') return stopped('conflict', index, error.message);
      return failed(index, error);
    }
    await hooks.checkpoint?.('effects_completed', index + 1);
    chain = out.updatedAt || chain;
    pending = 0;
    stepsDone.push(index + 1);
    results.push({ step: index + 1, action: step.action, ...result });
    await record();
    await hooks.checkpoint?.('progress_recorded', index + 1);
    if (index === steps.length - 1 && (await getTodo(dataDir, card.workspaceFolder, subject.todoId))?.updatedAt !== chain) {
      return stopped('conflict', index, 'Todo changed by someone else');
    }
  }
  if ((await getTodo(dataDir, card.workspaceFolder, subject.todoId))?.updatedAt !== chain) {
    return stopped('conflict', steps.length - 1, 'Todo changed after recorded progress');
  }
  journal(card, `Triage proposal applied: option ${optionId} (${steps.map((s) => s.action).join(', ')}) on todo ${subject.todoId}`, dataDir);
  return { ok: true, response: { text: text(reason, 4000), optionId, actions: steps.map((s) => s.action), stepsDone, results } };
}

/** Oldest pending triage card: the single head the server-side review mode shows to every client. */
export function triageReviewHead(pendingCards) {
  return [...pendingCards].filter((card) => card.kind === TRIAGE_PROPOSAL_KIND)
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))[0] || null;
}
