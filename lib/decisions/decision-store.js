import { PROJECT_PERMISSION_KINDS } from './project-permission-policy.js';
import { randomUUID } from 'node:crypto';
import { openDecisionsRuntime } from '../persist/decisions-runtime.js';
import { getChatByIdAsync } from '../persist/chats-persist.js';
import { broadcastDecisionsChanged } from './decision-live.js';
import { msgLang } from '../messages.js';
import { resolveCommunicationLanguage } from '../communication-language.js';

const POLICY = Object.freeze({
  settings_change: { risk: 'high', reversible: false, humanOnly: true },
  ...Object.fromEntries(PROJECT_PERMISSION_KINDS.map(kind => [kind, { risk: 'high', reversible: false, humanOnly: true }])),
  doc_proposal: { risk: 'medium', reversible: false, humanOnly: true },
  plan_approval: { risk: 'high', reversible: false, humanOnly: true },
  integration: { risk: 'high', reversible: false, humanOnly: true },
  policy_upgrade: { risk: 'high', reversible: false, humanOnly: true },
  needs_human: { risk: 'medium', reversible: false, humanOnly: false },
  permission: { risk: 'medium', reversible: false, humanOnly: false },
  question: { risk: 'medium', reversible: false, humanOnly: false },
  browser_consent: { risk: 'medium', reversible: false, humanOnly: false },
  scout_finding: { risk: 'medium', reversible: false, humanOnly: false },
  lesson_candidate: { risk: 'medium', reversible: false, humanOnly: false },
  rescope: { risk: 'medium', reversible: false, humanOnly: false },
  operator_proposal: { risk: 'medium', reversible: false, humanOnly: false },
  triage_proposal: { risk: 'medium', reversible: false, humanOnly: false },
});
const RISK = { low: 0, medium: 1, high: 2 };
/** One worker-backed runtime per data directory, opened lazily on first use. */
const runtimes = new Map();
const idle = new Map();
const active = new Map();
/** Release a lazily opened worker after an idle period, including in short-lived MCP clients. */
async function withStore(dataDir, operation) {
  return withRuntime(dataDir, (runtime) => operation(runtime.store));
}
async function withRuntime(dataDir, operation) {
  clearTimeout(idle.get(dataDir));
  idle.delete(dataDir);
  active.set(dataDir, (active.get(dataDir) || 0) + 1);
  try { return await operation(await runtimeFor(dataDir)); }
  finally {
    const remaining = (active.get(dataDir) || 1) - 1;
    if (remaining) active.set(dataDir, remaining);
    else {
      active.delete(dataDir);
      const timer = setTimeout(() => {
        idle.delete(dataDir);
        const opening = runtimes.get(dataDir);
        runtimes.delete(dataDir);
        void opening?.then((runtime) => runtime.close()).catch(() => {});
      }, 5000);
      timer.unref();
      idle.set(dataDir, timer);
    }
  }
}
function runtimeFor(dataDir) {
  if (!runtimes.has(dataDir)) {
    // Retention runs from startDecisionReceiptsRetention: a runtime opened here closes after 5 s idle, before
    // its own retention timer would ever fire.
    const opening = openDecisionsRuntime({ dataDir, hostOptions: { noReceiptsRetention: true } });
    opening.catch(() => { if (runtimes.get(dataDir) === opening) runtimes.delete(dataDir); });
    runtimes.set(dataDir, opening);
  }
  return runtimes.get(dataDir);
}
/** Long-lived server processes prune old command receipts periodically (see lib/storage/receipts-retention.js). */
const retentionTimers = new Map();
export function startDecisionReceiptsRetention(dataDir, { startDelayMs = 2 * 60 * 1000, intervalMs = 60 * 60 * 1000 } = {}) {
  if (process.env.CRETLI_RECEIPTS_RETENTION === '0' || retentionTimers.has(dataDir)) return;
  const run = () => {
    void withRuntime(dataDir, (runtime) => runtime.retention.runOnce())
      .catch((err) => console.error('[receipts-retention] decisions run failed:', err?.message ?? err))
      .finally(() => {
        if (!retentionTimers.has(dataDir)) return;
        const timer = setTimeout(run, intervalMs);
        timer.unref();
        retentionTimers.set(dataDir, timer);
      });
  };
  const timer = setTimeout(run, startDelayMs);
  timer.unref();
  retentionTimers.set(dataDir, timer);
}
/** Hooks run before the workers close (e.g. the post-response effects runner stops and drains). */
const closeHooks = new Set();
/** @param {() => (void | Promise<void>)} hook @returns {() => void} unregister */
export function onDecisionStoresClose(hook) {
  closeHooks.add(hook);
  return () => closeHooks.delete(hook);
}
/** Close every opened decisions worker (tests, shutdown). */
export async function closeDecisionStores() {
  const hooks = [...closeHooks];
  closeHooks.clear();
  await Promise.allSettled(hooks.map((hook) => hook()));
  for (const timer of retentionTimers.values()) clearTimeout(timer);
  retentionTimers.clear();
  for (const timer of idle.values()) clearTimeout(timer);
  idle.clear();
  const opened = [...runtimes.values()];
  runtimes.clear();
  await Promise.all(opened.map((opening) => opening.then((runtime) => runtime.close(), () => {})));
}
/** Diff size from producer evidence: a numeric `diffSize`/`linesChanged`/`filesChanged`, or a `N insertions/deletions` stat string. */
export function deriveDiffSize(evidence) {
  for (const item of Array.isArray(evidence) ? evidence : []) {
    for (const key of ['diffSize', 'linesChanged', 'filesChanged']) if (Number.isFinite(item?.[key])) return item[key];
    const stat = typeof item?.diffStat === 'string' ? item.diffStat : '';
    const lines = [...stat.matchAll(/(\d+) (?:insertion|deletion)/g)].reduce((sum, m) => sum + Number(m[1]), 0);
    if (lines) return lines;
  }
  return null;
}
/** Harness of the chat that raised or orchestrates the card, when that chat is known. */
export async function deriveHarness(input) {
  for (const id of [input.harnessChatId, input.subject?.chatId]) {
    const transport = id ? (await getChatByIdAsync(id))?.agentTransport : '';
    if (transport) return String(transport);
  }
  return '';
}
export function classifyDecision(kind, producer = {}) {
  const base = typeof kind === 'string' && Object.hasOwn(POLICY, kind) ? POLICY[kind] : null;
  if (!base) throw Object.assign(new Error('Unknown decision kind'), { code: 'VALIDATION' });
  const risk = RISK[producer.risk] > RISK[base.risk] ? producer.risk : base.risk;
  return { risk, reversible: base.reversible && producer.reversible !== false, humanOnly: base.humanOnly };
}
/** dedupeKey + subject revision -> id of the card the store already holds (process-local, bounded). */
const knownDecisionIds = new Map();
const KNOWN_DECISION_IDS_MAX = 20000;
export async function createDecision(dataDir, input) {
  const lang = resolveCommunicationLanguage();
  const otherText = (key) => msgLang(lang, `decisions.human.${key}`);
  const classification = classifyDecision(input.kind, input);
  if (!input.dedupeKey || !['todoId', 'chatId', 'delegationId', 'findingId'].some((key) => input.subject?.[key]) || !input.subject?.updatedAt) {
    throw Object.assign(new Error('Decision needs a dedupe key and subject revision'), { code: 'VALIDATION' });
  }
  if (!Array.isArray(input.options) || input.options.length < 2 || input.options.length > 4
    || input.options.some((option) => !option.id || !option.label || !option.effect)) {
    throw Object.assign(new Error('Decision needs 2–4 complete options'), { code: 'VALIDATION' });
  }
  if (input.onTimeout && !['nothing', 'reject', 'recommended'].includes(input.onTimeout)) {
    throw Object.assign(new Error('Unknown timeout policy'), { code: 'VALIDATION' });
  }
  if (input.onTimeout === 'recommended' && (classification.humanOnly || classification.risk !== 'low' || !classification.reversible)) {
    throw Object.assign(new Error('Recommended timeout requires low, reversible, non-human-only decision'), { code: 'VALIDATION' });
  }
  // A card for this gate and subject revision already exists: read it back instead of sending another create.
  // The create would only return the prior row, but every create writes a command receipt, and gate refreshes
  // re-create every open card (~300k receipts / ~350 MB a day in decisions.sqlite).
  const knownKey = `${dataDir}\u0000${input.dedupeKey}\u0000${input.subject.updatedAt}`;
  const knownId = knownDecisionIds.get(knownKey);
  if (knownId) {
    const known = await withStore(dataDir, (store) => store.get({ id: knownId })).then((result) => result.row, () => null);
    if (known && known.dedupeKey === input.dedupeKey && known.subject?.updatedAt === input.subject.updatedAt) return known;
    knownDecisionIds.delete(knownKey);
  }
  if (input.relations?.refs !== undefined) {
    const { normalizeDecisionRefs } = await import('./decision-request.js');
    input = { ...input, relations: { ...input.relations, refs: normalizeDecisionRefs(input.relations.refs) } };
  }
  const context = input.context === undefined || input.context === null ? []
    : (await import('./decision-context.js')).normalizeContextRefs(input.context);
  const row = {
    id: (typeof input.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.id)) ? input.id.toLowerCase() : randomUUID(),
    kind: input.kind, subject: input.subject, workspaceFolder: input.workspaceFolder,
    ...(['doc_proposal', 'settings_change'].includes(input.kind) ? { proposal: input.proposal } : {}),
    title: input.title, summary: input.summary || '', evidence: input.evidence || [],
    options: input.options.map(({ id, label, effect, risk, reversible, continuation }) => ({
      id, label, effect,
      ...(['resume', 'defer', 'none'].includes(continuation) ? { continuation } : {}),
      risk: RISK[risk] > RISK[classification.risk] ? risk : classification.risk,
      reversible: classification.reversible && reversible !== false,
    })),
    otherOption: input.allowOther === false ? null : { id: '__other__', label: otherText('otherLabel'), effect: otherText('otherEffect') },
    recommended: input.recommended || '', why: input.why || '', confidence: input.confidence ?? null,
    expiresAt: input.expiresAt || null, onTimeout: input.onTimeout || 'nothing',
    dedupeKey: input.dedupeKey, producer: input.producer || 'server',
    // Versioned provenance and relations (decision graph foundation); absent on legacy cards (read as unknown).
    ...(input.origin ? { origin: input.origin } : {}),
    ...(input.relations ? { relations: input.relations } : {}),
    ...(context.length ? { context } : {}),
    ...(input.question ? { question: String(input.question).slice(0, 1000) } : {}),
    ...(input.blockerKey ? { blockerKey: String(input.blockerKey).slice(0, 200) } : {}),
    ...(input.multiple === true ? { multiple: true } : {}),
    harness: input.harness || await deriveHarness(input),
    diffSize: Number.isFinite(input.diffSize) ? input.diffSize : deriveDiffSize(input.evidence),
    hardExceptions: Array.isArray(input.hardExceptions) ? input.hardExceptions.filter((x) => typeof x === 'string') : [],
    ...classification, status: 'pending', revision: 1, createdAt: new Date().toISOString(),
  };
  const result = await withStore(dataDir, (store) => store.create({ commandId: randomUUID(), row }));
  if (result.row?.id) {
    if (knownDecisionIds.size >= KNOWN_DECISION_IDS_MAX) knownDecisionIds.clear();
    knownDecisionIds.set(knownKey, result.row.id);
  }
  if (result.created) {
    broadcastDecisionsChanged({ revision: result.revision });
    // Lazy import keeps the push stack out of short-lived store clients (MCP, tests).
    void import('./decision-push.js').then((m) => m.notifyDecisionCard(result.row, { dataDir })).catch(() => {});
  }
  return result.row;
}
export async function listPendingDecisions(dataDir, workspaceFolder) {
  return withStore(dataDir, (store) => store.list({ workspaceFolder, status: 'pending' }));
}
export async function listPendingDecisionViews(dataDir, homes, view) {
  if (!homes.length) return [];
  return withStore(dataDir, (store) => store.pendingViews({ homes, view })).then(result => result.lists);
}
export async function listPendingDecisionWorkspaces(dataDir) {
  return withStore(dataDir, (store) => store.pendingWorkspaces()).then((result) => result.workspaces || []);
}
/**
 * Cards of one workspace. `stale` cards (closed, superseded) are left out unless `includeStale` is set: they are
 * the bulk of a busy workspace's history and pushed the reply past the storage worker budget (`result_too_large`),
 * which failed GET /api/decisions and stalled the Watcher snapshot.
 * @param {string} dataDir @param {string} workspaceFolder @param {{ includeStale?: boolean }} [options]
 */
export async function listDecisions(dataDir, workspaceFolder, { includeStale = false } = {}) {
  return withStore(dataDir, (store) => store.list({ workspaceFolder, ...(includeStale ? {} : { excludeStale: true }) }))
    .then((result) => result.items);
}
/**
 * Cards of one workspace in one status. Use this instead of `listDecisions` on hot paths: the full history
 * of a busy workspace exceeds the storage worker's 4 MB reply budget (`result_too_large`).
 * @param {string} dataDir @param {string} workspaceFolder @param {string} status
 */
export async function listDecisionsWithStatus(dataDir, workspaceFolder, status, continuationStatuses = undefined) {
  return withStore(dataDir, (store) => store.list({ workspaceFolder, status, ...(continuationStatuses ? { continuationStatuses } : {}) }))
    .then((result) => result.items);
}
/**
 * Cards of one workspace across a bounded set of statuses in a single worker query.
 * @param {string} dataDir @param {string} workspaceFolder @param {string[]} statuses
 */
export async function listDecisionsWithStatuses(dataDir, workspaceFolder, statuses, continuationStatuses = undefined) {
  return withStore(dataDir, (store) => store.list({ workspaceFolder, statuses, ...(continuationStatuses ? { continuationStatuses } : {}) }))
    .then((result) => result.items);
}
export async function getDecision(dataDir, id) {
  return withStore(dataDir, (store) => store.get({ id })).then((result) => result.row);
}
/**
 * Compare-and-swap a card transition. `status: 'deciding'` is the atomic claim (pending -> deciding);
 * leaving it needs `fromStatus: 'deciding'`.
 */
export async function changeDecision(dataDir, id, expectedRevision, status, details = {}, fromStatus = 'pending', event = undefined) {
  const result = await withStore(dataDir, (store) => store.change({ commandId: randomUUID(), id, expectedRevision, status, details, fromStatus, event }));
  if (result.row) broadcastDecisionsChanged({ revision: result.revision });
  return result.row;
}
/**
 * Update the continuation record of a decided card and optionally append an idempotent event.
 * `expectStatus` is a compare-and-swap on the current continuation status; returns null when it lost.
 * @param {string} dataDir @param {string} id @param {any} continuation
 * @param {{ expectStatus?: string, expectToken?: string, expectApplyingAt?: string, event?: any, resumeTodo?: any, linkDelegation?: any, deliveryError?: any }} [options]
 */
export async function annotateDecision(dataDir, id, continuation, { expectStatus, expectToken, expectApplyingAt, event, resumeTodo, linkDelegation, deliveryError } = {}) {
  const result = await withStore(dataDir, (store) => store.annotate({ commandId: randomUUID(), id, continuation, expectStatus, expectToken, expectApplyingAt, event, resumeTodo, linkDelegation, deliveryError }));
  if (result.row) broadcastDecisionsChanged({ revision: result.revision });
  return result.row;
}
/**
 * Aggregates over the decided history of one workspace (anti-reflex, autonomy streaks, rejected plans), computed
 * in the storage worker without returning the history (lib/storage/decisions-store.js `querySummary`).
 * @param {string} dataDir @param {string} workspaceFolder
 * @param {{ day?: string, since?: Record<string, string>, planTodoIds?: string[] }} [options]
 * @returns {Promise<{ revision: number, humanDecided: number, gesturesToday: number, unsettledContinuations: number, streaks: Record<string, number>, rejectedPlans: Array<[string, string | null]>, source: string }>}
 */
export async function getDecisionHistorySummary(dataDir, workspaceFolder, { day = new Date().toISOString().slice(0, 10), since = {}, planTodoIds = [] } = {}) {
  return withStore(dataDir, (store) => store.summary({ workspaceFolder, day, since, planTodoIds }));
}
/**
 * Merge into the post-response effects marker of a decided card (no card revision bump). Returns null when the
 * card is not decided, has no marker, or `expectQueuedAt` does not match.
 * @param {string} dataDir @param {string} id @param {Record<string, any>} postEffects
 * @param {{ expectQueuedAt?: string, event?: any }} [options]
 */
export async function updateDecisionPostEffects(dataDir, id, postEffects, { expectQueuedAt, event } = {}) {
  const result = await withStore(dataDir, (store) => store.effects({ commandId: randomUUID(), id, postEffects, expectQueuedAt, event }));
  if (result.row) broadcastDecisionsChanged({ revision: result.revision });
  return result.row;
}
/** Decided cards with unsettled, non-terminal post-response effects, oldest first, after the `afterSeq` cursor (restart replay). */
export async function listDecisionsWithPendingEffects(dataDir, { limit = 500, afterSeq = -1 } = {}) {
  return withStore(dataDir, (store) => store.pendingEffects({ limit, afterSeq })).then((result) => result.items || []);
}
/** Paginated append-only event history (`cursor` = last seen seq). */
export async function listDecisionEvents(dataDir, id, { cursor = 0, limit = 50 } = {}) {
  return withStore(dataDir, (store) => store.events({ id, cursor, limit }));
}

/** Paginated decided/undone history of a workspace, newest first; `cursor` is the last seen `decidedAt|id`. */
export async function listDecisionHistory(dataDir, workspaceFolder, { cursor = '', limit = 50 } = {}) {
  return withStore(dataDir, (store) => store.history({ workspaceFolder, cursor: String(cursor || ''), limit }));
}
