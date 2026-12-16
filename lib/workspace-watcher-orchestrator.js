import { watcherUsageProfiles } from './workspace-watcher-profile-scope.js';
import { filterLockoutRowsForProfiles } from './usage/profile-scope.js';
/**
 * Resolve which harness/model runs a Workspace Watcher orchestrator cycle.
 * Loads the same catalog inputs as MCP `model_pick` (enabled favorites, ready,
 * can_delegate) and never falls back to an empty server default.
 */

import { listHarnessCatalog, listHarnessModelsIncludingLocal } from './harness-catalog.js';
import { listRolesForModel, loadModelRoleProfiles, selectModelPick } from './model-role-profiles.js';
import { listPurposeUses, pickModelForPurpose } from './model-pick-service.js';
import { MCP_CAPABILITY_DENIED, createMcpCapabilityProbe } from './mcp/mcp-orchestrator-contract.js';
import {
  MODEL_PICK_HARD_GATE_CODES,
  evaluateModelPickHardGates,
  isModelUsageLimited,
  readModelPickMcpCapabilityDenial,
} from './model-pick-hard-gates.js';
import { loadModelPickOverridesForSelection } from './persist/model-pick-overrides-persist.js';
import { resolveModelPickOverrideDecision } from './model-pick-overrides.js';
import {
  WORKSPACE_WATCHER_STOP_ORCHESTRATOR_INFRA_STREAK,
  activeWorkspaceWatcherOrchestratorCooldowns,
  findWorkspaceWatcherOrchestratorCooldown,
} from './workspace-watcher-guardrails.js';

/**
 * Active usage limit rows scoped to one harness/model pair (base-model aware).
 *
 * @param {string} harness
 * @param {string} model
 * @param {Record<string, any>[]} activeUsageLimits
 * @returns {boolean}
 */
export function isWorkspaceWatcherOrchestratorModelUsageLimited(harness, model, activeUsageLimits) {
  return isModelUsageLimited(harness, model, activeUsageLimits);
}

/**
 * @param {string} harness
 * @param {Record<string, any>[]} items
 * @param {Record<string, any>[]} activeUsageLimits
 * @returns {Record<string, any>[]}
 */
function eligibleFavoriteModels(harness, items, activeUsageLimits) {
  const list = Array.isArray(items) ? items : [];
  return list.filter((row) => {
    const id = String(row?.id ?? '').trim();
    if (!id) return false;
    return !isWorkspaceWatcherOrchestratorModelUsageLimited(harness, id, activeUsageLimits);
  });
}

/**
 * @param {Record<string, any>[]} harnesses
 * @param {string[]} allowedHarnesses
 * @returns {Record<string, any>[]}
 */
function filterHarnessCatalog(harnesses, allowedHarnesses) {
  const allowed = Array.isArray(allowedHarnesses)
    ? allowedHarnesses.map((h) => String(h ?? '').trim()).filter(Boolean)
    : [];
  return harnesses.filter((row) => {
    const id = String(row?.id ?? '').trim();
    if (!id || !row?.enabled || !row?.ready || !row?.can_delegate) return false;
    if (allowed.length > 0 && !allowed.includes(id)) return false;
    return true;
  });
}

/**
 * @param {Record<string, any>} client
 * @param {Record<string, any>[]} harnesses
 * @param {Record<string, any>[]} activeUsageLimits
 * @returns {Promise<Record<string, Record<string, any>>>}
 */
async function collectModelsByHarness(client, harnesses, activeUsageLimits) {
  /** @type {Record<string, Record<string, any>>} */
  const modelsByHarness = {};
  for (const harness of harnesses) {
    const id = String(harness?.id ?? '').trim();
    if (!id) continue;
    const catalog = await client.listHarnessModels({
      harness: id,
      enabledOnly: true,
      role: 'implement',
    });
    const items = eligibleFavoriteModels(id, Array.isArray(catalog?.items) ? catalog.items : [], activeUsageLimits);
    modelsByHarness[id] = { ...catalog, items };
  }
  return modelsByHarness;
}

/**
 * Map a shared hard-gate refusal to the Watcher's stable decision reason. The
 * reason strings are part of the persisted decision log, so they stay stable
 * even though the decision itself now comes from one validator.
 *
 * @param {Record<string, any>} verdict
 * @param {{ explicitModel?: string }} [context]
 * @returns {string}
 */
function mapHardGateRefusal(verdict, context = {}) {
  switch (verdict.code) {
    case MODEL_PICK_HARD_GATE_CODES.HARNESS_NOT_ALLOWED:
      return 'orchestrator_harness_not_allowed';
    case MODEL_PICK_HARD_GATE_CODES.HARNESS_UNAVAILABLE:
      return 'orchestrator_harness_unavailable';
    case MODEL_PICK_HARD_GATE_CODES.MCP_CAPABILITY:
      return String(verdict.mcpDenial || verdict.reason || MCP_CAPABILITY_DENIED.CONFIG);
    case MODEL_PICK_HARD_GATE_CODES.MODEL_NOT_FAVORITE:
      return context.explicitModel ? 'orchestrator_model_not_favorite' : 'orchestrator_model_usage_limited';
    case MODEL_PICK_HARD_GATE_CODES.FAVORITES_MISSING:
    case MODEL_PICK_HARD_GATE_CODES.USAGE_LIMIT:
    case MODEL_PICK_HARD_GATE_CODES.ACTIVE_LOCKOUT:
    case MODEL_PICK_HARD_GATE_CODES.MODEL_REQUIRED:
      return 'orchestrator_model_usage_limited';
    case MODEL_PICK_HARD_GATE_CODES.MODEL_EXCLUDED:
    case MODEL_PICK_HARD_GATE_CODES.HARNESS_EXCLUDED:
    case MODEL_PICK_HARD_GATE_CODES.HISTORY_EXCLUDED:
      return 'orchestrator_model_excluded';
    case MODEL_PICK_HARD_GATE_CODES.ROLE_MEMBERSHIP:
    case MODEL_PICK_HARD_GATE_CODES.MODEL_UNAVAILABLE:
      return 'orchestrator_model_unavailable';
    default:
      return String(verdict.reason || 'orchestrator_model_unavailable');
  }
}

/**
 * Build the shared-validator input for one resolver call. Centralised so the
 * explicit and automatic paths inject exactly the same store data and cannot
 * drift apart again.
 *
 * @param {{
 *   harness: string,
 *   model: string,
 *   allowedHarnesses: string[],
 *   harnessRow?: Record<string, any>,
 *   listed?: Record<string, any>,
 *   limits: Record<string, any>[],
 *   lockouts?: Record<string, any>[],
 *   excludeModels?: string[],
 *   excludeHarnesses?: string[],
 *   excludePairs?: { harness: string, model: string }[],
 *   requireMcp: boolean,
 *   capabilityProbe: Function,
 *   workspaceFolder: string,
 *   profiles?: Record<string, any> | null,
 *   modelRoles?: string[],
 * }} input
 * @returns {Record<string, any>}
 */
function buildHardGateInput(input) {
  const items = Array.isArray(input.listed?.items) ? input.listed.items : [];
  const modelId = String(input.model || '').trim();
  const row = items.find((item) => String(item?.id ?? '').trim() === modelId);
  // Full snapshot: the validator checks role membership and model availability
  // in addition to the store gates, so the Watcher resolves the roles from the
  // catalog row (or the shared policy) instead of leaving them undefined.
  const modelRoles = Array.isArray(input.modelRoles)
    ? input.modelRoles
    : (Array.isArray(row?.roles) ? row.roles : listRolesForModel(modelId, input.profiles || loadModelRoleProfiles()));
  return {
    role: 'implement',
    harness: input.harness,
    model: input.model,
    allowedHarnesses: input.allowedHarnesses,
    harnessRow: input.harnessRow,
    favoritesConfigured: items.length > 0,
    favoriteModels: items.map((row) => String(row?.id ?? '').trim()).filter(Boolean),
    excludeModels: input.excludeModels,
    excludeHarnesses: input.excludeHarnesses,
    excludePairs: input.excludePairs,
    lockouts: input.lockouts,
    usageLimits: input.limits,
    modelRoles,
    modelAvailable: row ? row.available !== false : true,
    allowNamedModel: input.allowNamedModel === true,
    requireMcp: input.requireMcp,
    mcpCapabilityProbe: input.capabilityProbe,
    workspaceFolder: input.workspaceFolder,
  };
}

/**
 * Whether one harness can deliver the Cretli MCP orchestrator contract in this
 * workspace. Returns the denial code, or '' when the harness is capable.
 *
 * @param {(input: { harness: string, workspaceFolder: string }) => { ok?: boolean, reason?: string } | null} probe
 * @param {string} harness
 * @param {string} workspaceFolder
 * @returns {string}
 */
function readMcpCapabilityDenial(probe, harness, workspaceFolder) {
  return readModelPickMcpCapabilityDenial(probe, harness, workspaceFolder);
}

/**
 * Keep only harnesses that channel have the Cretli MCP tools an orchestrator
 * needs. The first denial reason per harness is kept for the blocked decision.
 *
 * @param {Record<string, any>[]} harnesses
 * @param {(input: { harness: string, workspaceFolder: string }) => { ok?: boolean, reason?: string } | null} probe
 * @param {string} workspaceFolder
 * @returns {{ capable: Record<string, any>[], denied: Map<string, string> }}
 */
function splitHarnessesByMcpCapability(harnesses, probe, workspaceFolder) {
  /** @type {Record<string, any>[]} */
  const capable = [];
  /** @type {Map<string, string>} */
  const denied = new Map();
  for (const row of harnesses) {
    const id = String(row?.id ?? '').trim();
    if (!id) continue;
    const reason = readMcpCapabilityDenial(probe, id, workspaceFolder);
    if (reason) denied.set(id, reason);
    else capable.push(row);
  }
  return { capable, denied };
}

/**
 * The decision reason when every otherwise-eligible harness was rejected for a
 * missing MCP bridge. Distinct codes for adapter / config / tools let the
 * operator see what to fix; a mixed set stays deterministic (catalog order).
 *
 * @param {Record<string, any>[]} eligibleHarnesses
 * @param {Map<string, string>} denied
 * @returns {string}
 */
function resolveMcpCapabilityBlockReason(eligibleHarnesses, denied) {
  for (const row of eligibleHarnesses) {
    const reason = denied.get(String(row?.id ?? '').trim());
    if (reason) return reason;
  }
  return MCP_CAPABILITY_DENIED.CONFIG;
}

/**
 * @param {{
 *   watcher: Record<string, any>,
 *   workspaceFolder?: string,
 *   activeUsageLimits?: Record<string, any>[],
 *   lockouts?: Record<string, any>[],
 *   excludeModels?: string[],
 *   excludeHarnesses?: string[],
 *   purpose?: string,
 *   deps?: {
 *     listHarnessCatalog?: () => Promise<Record<string, any>[]>,
 *     listHarnessModels?: (input: Record<string, any>) => Promise<Record<string, any>>,
 *     selectModelPick?: typeof selectModelPick,
 *     mcpCapabilityProbe?: (input: { harness: string, workspaceFolder: string }) => { ok?: boolean, reason?: string } | null,
 *     mcpCapabilityDeps?: Record<string, any>,
 *   },
 * }} input
 * @returns {Promise<{ ok: true, harness: string, model: string, source: string } | { ok: false, reason: string, source: string }>}
 */
export async function resolveWorkspaceWatcherOrchestrator(input) {
  const watcher = input.watcher || {};
  const policy = watcher?.policy && typeof watcher.policy === 'object' ? watcher.policy : {};
  const explicit = policy.orchestrator && typeof policy.orchestrator === 'object'
    ? policy.orchestrator
    : {};
  let explicitHarness = String(explicit.harness ?? '').trim();
  let explicitModel = String(explicit.model ?? '').trim();
  let explicitSource = 'policy';
  const allowedHarnesses = Array.isArray(policy.allowedHarnesses)
    ? policy.allowedHarnesses.map((h) => String(h ?? '').trim()).filter(Boolean)
    : [];
  const limits = filterLockoutRowsForProfiles(input.activeUsageLimits, watcherUsageProfiles(watcher));
  const deps = input.deps || {};
  const listCatalog = typeof deps.listHarnessCatalog === 'function'
    ? deps.listHarnessCatalog
    : listHarnessCatalog;
  const listModels = typeof deps.listHarnessModels === 'function'
    ? deps.listHarnessModels
    : listHarnessModelsIncludingLocal;
  const picker = typeof deps.selectModelPick === 'function' ? deps.selectModelPick : selectModelPick;
  const capabilityProbe = typeof deps.mcpCapabilityProbe === 'function'
    ? deps.mcpCapabilityProbe
    : createMcpCapabilityProbe(deps.mcpCapabilityDeps && typeof deps.mcpCapabilityDeps === 'object' ? deps.mcpCapabilityDeps : {});
  // Only the Watcher cycle orchestrator must prove the full Cretli MCP
  // contract; Scout shares this resolver but neither delegates nor reports, so
  // it keeps its previous selection behaviour.
  const requiresOrchestratorMcp = input.requireOrchestratorMcpContract === true
    || (input.requireOrchestratorMcpContract !== false && String(input.purpose || '').trim() !== 'scout');
  const workspaceFolder = String(input.workspaceFolder || watcher.workspaceFolder || '').trim();
  // Audited overrides: a workspace-scoped override outranks a global one, the
  // excludes from both are combined, and an `explicit-orchestrator` override
  // supplies the explicit pair only when the operator left the policy pair
  // empty. The pair still runs through the one shared hard-gate validator.
  const overrideDecision = resolveModelPickOverrideDecision({
    overrides: Array.isArray(input.overrideRows)
      ? input.overrideRows
      : loadModelPickOverridesForSelection({ workspaceFolder }),
    now: input.now,
    workspaceFolder,
    role: 'implement',
  });
  if (overrideDecision.conflict) {
    return { ok: false, reason: 'override_conflict', source: 'override' };
  }
  if (!explicitHarness && overrideDecision.explicit?.harness) {
    explicitHarness = overrideDecision.explicit.harness;
    explicitModel = overrideDecision.explicit.model || '';
    explicitSource = 'override';
  }
  const overrideExcludeModels = Array.isArray(overrideDecision.excludedModels) ? overrideDecision.excludedModels : [];
  const overrideExcludeHarnesses = Array.isArray(overrideDecision.excludedHarnesses)
    ? overrideDecision.excludedHarnesses
    : [];
  const overrideExcludePairs = Array.isArray(overrideDecision.excludedPairs) ? overrideDecision.excludedPairs : [];
  const mergedExcludeModels = [
    ...(Array.isArray(input.excludeModels) ? input.excludeModels : []),
    ...overrideExcludeModels,
  ];
  const mergedExcludeHarnesses = [
    ...(Array.isArray(input.excludeHarnesses) ? input.excludeHarnesses : []),
    ...overrideExcludeHarnesses,
  ];
  const mergedExcludePairs = [
    ...(Array.isArray(input.excludePairs) ? input.excludePairs : []),
    ...overrideExcludePairs,
  ];
  const client = { listHarnessModels: listModels };
  const allHarnesses = await listCatalog();
  const eligibleHarnesses = filterHarnessCatalog(allHarnesses, allowedHarnesses);
  const modelsByHarness = await collectModelsByHarness(client, eligibleHarnesses, limits);
  // Circuit-breaker cooldowns (infrastructure failure streaks). They are applied
  // to the automatic pool by removing the cooled pairs from the candidates; an
  // explicit policy pair is never swapped silently (see below).
  const nowMs = Number.isFinite(input.now) ? Number(input.now) : Date.now();
  const cooldowns = activeWorkspaceWatcherOrchestratorCooldowns(watcher, nowMs);
  if (explicitHarness && cooldowns.length > 0) {
    const explicitCandidate = explicitModel || String(modelsByHarness[explicitHarness]?.items?.[0]?.id ?? '').trim();
    const cooled = findWorkspaceWatcherOrchestratorCooldown(watcher, explicitHarness, explicitCandidate, nowMs);
    if (cooled) {
      return /** @type {any} */ ({ ok: false, reason: 'orchestrator_infra_cooldown', source: explicitSource, cooldown: cooled });
    }
  }
  let cooledCandidates = 0;
  if (!explicitHarness && cooldowns.length > 0) {
    for (const row of eligibleHarnesses) {
      const id = String(row?.id ?? '').trim();
      const listed = modelsByHarness[id];
      if (!listed || !Array.isArray(listed.items)) continue;
      const kept = listed.items.filter((item) => !findWorkspaceWatcherOrchestratorCooldown(watcher, id, item?.id, nowMs));
      cooledCandidates += listed.items.length - kept.length;
      modelsByHarness[id] = { ...listed, items: kept };
    }
  }
  if (explicitHarness) {
    const harnessRow = allHarnesses.find((row) => String(row?.id ?? '').trim() === explicitHarness);
    const favorites = modelsByHarness[explicitHarness]?.items || [];
    const resolvedModel = explicitModel || String(favorites[0]?.id ?? '').trim();
    const verdict = evaluateModelPickHardGates(buildHardGateInput({
      harness: explicitHarness,
      model: resolvedModel,
      allowedHarnesses,
      harnessRow,
      listed: modelsByHarness[explicitHarness],
      limits,
      lockouts: input.lockouts,
      excludeModels: mergedExcludeModels,
      excludeHarnesses: mergedExcludeHarnesses,
      excludePairs: mergedExcludePairs,
      // A policy pair is the operator's explicit model choice. Membership is
      // still enforced for a known family, but an id with no registered family
      // (a private/mock harness model) is allowed through, matching the named
      // executor contract.
      allowNamedModel: true,
      requireMcp: requiresOrchestratorMcp,
      capabilityProbe,
      workspaceFolder,
    }));
    if (!verdict.ok) {
      return { ok: false, reason: mapHardGateRefusal(verdict, { explicitModel }), source: explicitSource };
    }
    return {
      ok: true,
      harness: explicitHarness,
      model: resolvedModel,
      source: explicitSource,
      modelSelection: {
        role: 'implement',
        mode: 'explicit',
        selected: { harness: explicitHarness, model: resolvedModel, favorite: true },
        overrideId: explicitSource === 'override' ? overrideDecision.explicit?.overrideId || '' : '',
        candidates: [{
          harness: explicitHarness,
          model: resolvedModel,
          rank: 1,
          favorite: true,
        }],
      },
    };
  }
  const { capable: capableHarnesses, denied: capabilityDenied } = requiresOrchestratorMcp
    ? splitHarnessesByMcpCapability(eligibleHarnesses, capabilityProbe, workspaceFolder)
    : { capable: eligibleHarnesses, denied: new Map() };
  if (requiresOrchestratorMcp && eligibleHarnesses.length > 0 && capableHarnesses.length === 0) {
    return {
      ok: false,
      reason: resolveMcpCapabilityBlockReason(eligibleHarnesses, capabilityDenied),
      source: 'implement_pick',
      mcpDeniedHarnesses: eligibleHarnesses.map((row) => ({
        harness: String(row?.id ?? '').trim(),
        reason: capabilityDenied.get(String(row?.id ?? '').trim()) || '',
      })).filter((row) => row.harness && row.reason),
    };
  }
  const excludeHarnesses = capableHarnesses
    .map((row) => String(row?.id ?? '').trim())
    .filter((id) => {
      const items = modelsByHarness[id]?.items;
      return !Array.isArray(items) || items.length === 0;
    });
  const callerExcludeHarnesses = mergedExcludeHarnesses
    .map((value) => String(value ?? '').trim())
    .filter(Boolean);
  const pickPurpose = String(input.purpose || '').trim() || 'watcher-orchestrator';
  const picked = pickModelForPurpose({
    purpose: pickPurpose,
    extraUses: await listPurposeUses(pickPurpose),
    role: 'implement',
    workspaceFolder: String(input.workspaceFolder || input.cwd || '').trim(),
    selectModelPick: picker,
    harnesses: capableHarnesses.filter((row) => !excludeHarnesses.includes(String(row?.id ?? '').trim())),
    modelsByHarness,
    // The automatic pick must filter ALL candidates, not only the winner: a
    // caller exclusion or an injected lockout has to remove the pair from the
    // ranking so an available alternative can win instead of blocking the cycle.
    excludeModels: mergedExcludeModels,
    excludeHarnesses: [...callerExcludeHarnesses, ...excludeHarnesses],
    credentialProfiles: watcherUsageProfiles(watcher),
    dataDir: input.dataDir || deps.dataDir,
    lockouts: input.lockouts,
    usageLimits: limits,
    // Reuse the decision resolved above so the preview and the start read one
    // override snapshot (and its TTL) instead of loading the store twice.
    overrideDecision,
  });
  if (!picked?.ok || !picked.pick) {
    return {
      ok: false,
      // Nothing is left because the breaker cooled the candidates down: say so
      // (the cycle start parks the autopilot with this exact reason).
      reason: cooledCandidates > 0
        ? WORKSPACE_WATCHER_STOP_ORCHESTRATOR_INFRA_STREAK
        : String(picked?.error || picked?.code || 'no_orchestrator_candidate'),
      source: 'implement_pick',
    };
  }
  const harness = String(picked.pick.harness ?? '').trim();
  const model = String(picked.pick.model ?? '').trim();
  if (!harness) {
    return { ok: false, reason: 'no_orchestrator_candidate', source: 'implement_pick' };
  }
  // Re-run the same hard gates on the winner. The picker already filters its
  // candidates, so this is a cheap contract check: an automatic pick can never
  // slip past a rule the explicit/named paths enforce.
  const verdict = evaluateModelPickHardGates(buildHardGateInput({
    harness,
    model,
    allowedHarnesses,
    harnessRow: capableHarnesses.find((row) => String(row?.id ?? '').trim() === harness),
    listed: modelsByHarness[harness],
    limits,
    lockouts: input.lockouts,
    excludeModels: mergedExcludeModels,
    excludeHarnesses: [...callerExcludeHarnesses, ...excludeHarnesses],
    excludePairs: mergedExcludePairs,
    // The picker already filtered membership for every candidate; the winner
    // re-check enforces it again for a known family while still allowing a
    // private id without a registered family (mirrors the explicit path).
    allowNamedModel: true,
    requireMcp: requiresOrchestratorMcp,
    capabilityProbe,
    workspaceFolder,
  }));
  if (!verdict.ok) {
    return { ok: false, reason: mapHardGateRefusal(verdict), source: 'implement_pick' };
  }
  return {
    ok: true,
    harness,
    model,
    source: 'implement_pick',
    modelSelection: buildModelSelectionAudit({
      eligibleHarnesses,
      modelsByHarness,
      excludeHarnesses,
      picked,
      allowlistExcluded: listHarnessesOutsideAllowlist(allHarnesses, allowedHarnesses),
    }),
  };
}

/**
 * Enabled + ready harnesses dropped only because a non-empty
 * `policy.allowedHarnesses` does not list them. `filterHarnessCatalog` removes
 * them before the pick, so without this they never appear in the audit and a
 * stale allow-list (e.g. saved before a new harness existed) stays invisible.
 *
 * @param {Record<string, any>[]} harnesses
 * @param {string[]} allowedHarnesses
 * @returns {string[]}
 */
export function listHarnessesOutsideAllowlist(harnesses, allowedHarnesses) {
  const allowed = Array.isArray(allowedHarnesses)
    ? allowedHarnesses.map((h) => String(h ?? '').trim()).filter(Boolean)
    : [];
  if (allowed.length === 0 || !Array.isArray(harnesses)) return [];
  return harnesses
    .filter((row) => row?.enabled && row?.ready)
    .map((row) => String(row?.id ?? '').trim())
    .filter((id) => id && !allowed.includes(id));
}

/**
 * Keep a bounded, prompt-free explanation of the automatic choice.
 * @param {{ eligibleHarnesses: Record<string, any>[], modelsByHarness: Record<string, Record<string, any>>, excludeHarnesses: string[], picked: Record<string, any>, allowlistExcluded?: string[] }} input
 * @returns {Record<string, any>}
 */
function buildModelSelectionAudit({ eligibleHarnesses, modelsByHarness, excludeHarnesses, picked, allowlistExcluded = [] }) {
  const selected = picked?.pick || {};
  const candidates = Array.isArray(picked?.candidates) ? picked.candidates : [];
  return {
    role: 'implement',
    mode: 'automatic',
    rotation: picked?.rotation?.mode || '',
    selected: {
      harness: String(selected.harness || '').trim(),
      model: String(selected.model || '').trim(),
      score: Number.isFinite(Number(selected.score)) ? Number(selected.score) : null,
      reason: String(selected.reason || '').slice(0, 240),
      favorite: true,
    },
    candidates: candidates.slice(0, 8).map((candidate, index) => ({
      harness: String(candidate?.harness || '').trim(),
      model: String(candidate?.model || '').trim(),
      rank: index + 1,
      score: Number.isFinite(Number(candidate?.score)) ? Number(candidate.score) : null,
      reason: String(candidate?.reason || '').slice(0, 240),
      favorite: true,
      roleUses7d: Number(candidate?.role_uses_7d) || 0,
      modelUses7d: Number(candidate?.model_uses_7d) || 0,
    })).filter((candidate) => candidate.harness && candidate.model),
    excludedHarnesses: [
      ...allowlistExcluded.map((harness) => ({ harness, reason: 'not_in_allowed_harnesses' })),
      ...eligibleHarnesses
        .map((row) => String(row?.id || '').trim())
        .filter((harness) => excludeHarnesses.includes(harness))
        .map((harness) => ({
          harness,
          reason: (Array.isArray(modelsByHarness[harness]?.items) && modelsByHarness[harness].items.length > 0)
            ? 'all_favorites_usage_limited'
            : 'no_favorites',
        })),
    ].slice(0, 12),
  };
}
