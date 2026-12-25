/**
 * Hard gates for delegations started from a Workspace Watcher orchestrator chat.
 */

import { lockoutPoolCovers } from './usage/quota-pool.js';
import { phaseForAssignment, resolveEffectivePhases, todoPhaseChain } from './watcher-phases.js';
import { getChatByIdAsync } from './persist/chats-persist.js';
import { findWorkspaceWatcherCycle, getWorkspaceWatcher } from './persist/workspace-watchers-persist.js';
import { listTodos } from './persist/todos-store.js';
import { listHarnessUsageLimits, listHarnessUsageLimitsForWorkspace } from './harness-usage-limits.js';
import { getChatAgentTransport } from './agent-transport.js';
import { loadProfileRegistry } from './integration-profiles/registry.js';
import { resolvePinnedProfileScopes } from './usage/profile-scope.js';
import { resolveWatcherGatePlan } from './workspace-watcher-guardrails.js';

/**
 * @param {string} dataDir
 * @param {string} [workspaceFolder]
 * @returns {Record<string, any>[]}
 */
function safeUsageLimits(dataDir, workspaceFolder, profiles = null) {
  try {
    if (String(workspaceFolder || '').trim()) {
      return listHarnessUsageLimitsForWorkspace({ dataDir, workspaceFolder, profiles });
    }
    return listHarnessUsageLimits(dataDir, Date.now(), profiles);
  } catch {
    return [];
  }
}

/**
 * Harness allow-list that applies to a chat owning an active Watcher cycle.
 *
 * Mirrors the `watcher_harness_denied` gate below so `model_pick` can exclude
 * the same harnesses up front instead of proposing an executor the guard will
 * refuse. Returns an empty list when the chat owns no cycle or the policy has
 * no allow-list (no restriction). Never throws.
 *
 * @param {{ chatId?: string, workspaceFolder?: string, dataDir?: string }} input
 * @returns {Promise<{ allowedHarnesses: string[], cycleId: string }>}
 */
export async function resolveWatcherCycleHarnessAllowlist(input) {
  const none = { allowedHarnesses: [], cycleId: '' };
  const chatId = String(input?.chatId || '').trim();
  if (!chatId) return none;
  try {
    // Same workspace resolution as the guard: the chat record wins.
    const chat = await getChatByIdAsync(chatId);
    const workspaceFolder = String(chat?.workspaceFolder || input?.workspaceFolder || '').trim();
    if (!workspaceFolder) return none;
    const dataDir = String(input?.dataDir ?? '').trim();
    const watcher = getWorkspaceWatcher(workspaceFolder, { dataDir });
    const cycle = findWorkspaceWatcherCycle(watcher, { chatId });
    if (!cycle) return none;
    const policy = watcher?.policy && typeof watcher.policy === 'object' ? watcher.policy : {};
    const allowed = Array.isArray(policy.allowedHarnesses)
      ? policy.allowedHarnesses.map((h) => String(h ?? '').trim()).filter(Boolean)
      : [];
    return { allowedHarnesses: allowed, cycleId: String(cycle.cycleId || '').trim() };
  } catch {
    return none;
  }
}

/**
 * @param {{
 *   parentChatId: string,
 *   executor?: { transport?: string, model?: string },
 *   assignment?: string,
 *   reviewSubject?: string,
 *   dataDir?: string,
 * }} input
 * @returns {Promise<{ ok: true } | { ok: false, status: number, error: string, code: string }>}
 */
export async function validateWorkspaceWatcherParentDelegation(input) {
  const parentChatId = String(input?.parentChatId || '').trim();
  if (!parentChatId) return { ok: true };
  const parent = await getChatByIdAsync(parentChatId);
  if (!parent) return { ok: true };
  const workspaceFolder = String(parent.workspaceFolder || '').trim();
  if (!workspaceFolder) return { ok: true };
  const dataDir = String(input?.dataDir ?? '').trim();
  const watcher = getWorkspaceWatcher(workspaceFolder, { dataDir });
  // Per-slot authorization: the gate applies to the cycle this chat actually
  // owns. A parent that owns no slot is not a watcher orchestrator, so the guard
  // stays open exactly as it did when the row's single cycle belonged to someone
  // else. `planOnly` and the todo allow-list are read from that slot only, so a
  // plan-only sibling can never block another cycle's implementation.
  const cycle = findWorkspaceWatcherCycle(watcher, { chatId: parentChatId });
  if (!cycle) return { ok: true };
  const policy = watcher?.policy && typeof watcher.policy === 'object' ? watcher.policy : {};
  const transport = String(input?.executor?.transport || '').trim();
  const model = String(input?.executor?.model || '').trim();
  const allowed = Array.isArray(policy.allowedHarnesses)
    ? policy.allowedHarnesses.map((h) => String(h ?? '').trim()).filter(Boolean)
    : [];
  if (allowed.length > 0 && transport && !allowed.includes(transport)) {
    return {
      ok: false,
      status: 403,
      error: `Harness "${transport}" is outside the workspace watcher allow-list.`,
      code: 'watcher_harness_denied',
    };
  }
  // Frozen pin of the orchestrator chat (never the current defaults): another
  // profile's account limit does not stop an independent account, a limit on
  // the pinned profile (or a wallet it provably shares) does, and the cycle
  // never rotates to a different account to get around it.
  let pinnedProfiles = null;
  try {
    pinnedProfiles = /** @type {any} */ (parent).credentialProfileId
      ? resolvePinnedProfileScopes(parent, { transport: getChatAgentTransport(parent), registry: loadProfileRegistry() })
      : null;
    const explicitId = String(/** @type {any} */ (input?.executor)?.credentialProfileId || '').trim();
    const inheritsParentPin = transport === getChatAgentTransport(parent) && explicitId === parent.credentialProfileId;
    if (pinnedProfiles && explicitId && transport && !inheritsParentPin) {
      pinnedProfiles = { ...pinnedProfiles, ...resolvePinnedProfileScopes({ credentialProfileMap: { [transport]: explicitId } }, { registry: loadProfileRegistry() }) };
    }
  } catch { pinnedProfiles = null; }
  for (const row of safeUsageLimits(dataDir, workspaceFolder, pinnedProfiles)) {
    const limitHarness = String(row?.harness ?? '').trim();
    const limitModel = String(row?.model ?? '').trim();
    if (!limitHarness || limitHarness !== transport) continue;
    if (limitModel ? limitModel === model : lockoutPoolCovers(row, model)) {
      return {
        ok: false,
        status: 429,
        error: `Harness "${transport}" is under an active usage limit for this workspace watcher.`,
        code: 'watcher_usage_limit',
      };
    }
  }
  const assignment = String(input?.assignment || '').trim().toLowerCase();
  if (cycle.planOnly === true && assignment !== 'plan' && assignment !== 'review') {
    return {
      ok: false,
      status: 403,
      error: 'This watcher cycle is plan-only; implementation delegations are blocked until the plan is approved.',
      code: 'watcher_plan_only',
    };
  }
  {
    // Phase scope: resolved from the cycle's todo (override beats policy).
    const phase = phaseForAssignment(assignment, input?.reviewSubject);
    const phaseTodoId = String(cycle.todoIds?.[0] || parent.todoId || '').trim();
    if (phase) {
      let chain = [];
      try {
        const doc = await listTodos(dataDir, workspaceFolder);
        const items = Array.isArray(doc?.items) ? doc.items : [];
        chain = todoPhaseChain(items, items.find((row) => row?.id === phaseTodoId) || null);
      } catch {
        chain = [];
      }
      if (!resolveEffectivePhases(policy, chain)[phase]) {
        return {
          ok: false,
          status: 403,
          error: `Watcher phase "${phase}" is disabled for this todo; report outcome "blocked" (phase_disabled:${phase}).`,
          code: 'watcher_phase_disabled',
        };
      }
    }
  }
  if (policy.requirePlanApproval !== false && (assignment === 'implement' || assignment === 'fix')) {
    const todoId = String(cycle.todoIds?.[0] || parent.todoId || '').trim();
    if (todoId) {
      const doc = await listTodos(dataDir, workspaceFolder);
      const items = Array.isArray(doc?.items) ? doc.items : [];
      const todo = items.find((row) => row?.id === todoId) || null;
      const approvedAt = resolveWatcherGatePlan(items, todo).approvedAt;
      if (!approvedAt) {
        return {
          ok: false,
          status: 403,
          error: 'Todo plan is not approved; the watcher blocks implementation delegations.',
          code: 'watcher_plan_not_approved',
        };
      }
    }
  }
  return { ok: true };
}
