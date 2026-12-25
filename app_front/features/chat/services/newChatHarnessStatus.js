/** New-chat modal: per-harness status refreshers and late default harness selection. */
import { readHarnessAccountSelector, loadAccountListing } from '../../accounts/newChatAccount.js';
import * as api from '../../../core/api/index.js';
import { applyDefaultNewChatHarnessToModal } from '../../settings/models/harnessSettings.js';
import { readDelegationExecutionMode } from '../chatDelegations.js';
import { t } from '../../../i18n/index.js';
import {
  fetchOpenCodeModelsCatalog,
  refreshSdkModeBarCombinedPicker,
  resolveOpenCodeCatalogParamCandidates,
  syncPendingHarnessBarModels,
} from './harnessModelCatalog.js';
import {
  applyNewChatHarnessCheckFailure,
  applyNewChatHarnessStatus,
  beginNewChatHarnessStatusCheck,
  getSelectedNewChatHarness,
  hydrateNewChatHarnessCache,
  isNewChatHarnessStatusFresh,
  isNewChatHarnessStatusLatest,
  persistNewChatSdkStatus,
  restoreNewChatProfileModels,
  localChatHarnessIds,
  newChatCatalogCache,
  newChatHarnessPersist,
  newChatHarnessStatusTracker,
  normalizeNewChatHarness,
  setNewChatHarnessReadyCache,
  syncNewChatAgentModelPicker,
  syncNewChatHarnessUi,
} from './newChatHarnessState.js';
import { chatRuntime, chats } from '../state/chatRuntimeState.js';
import { newChatModalState } from '../state/newChatModalState.js';

function applySdkStatusToUi(r, token) {
  if (token && !isNewChatHarnessStatusLatest(token)) return;
  // The backend localises this error, so match both languages it can return.
  if (
    r &&
    r.ok === false &&
    /unavailable in a widget session|niedostępny w sesji widgetu/i.test(String(r.error || ''))
  ) {
    applyNewChatHarnessStatus('sdk', false, t('chat.sdkWidgetNeedsServerUpdate'), token);
    return;
  }
  persistNewChatSdkStatus(r);
  const modelsChanged = chatRuntime.chatModelSelectApi.applyAvailableModelsFromSdkStatus(r);
  if (getSelectedNewChatHarness() === 'sdk') {
    chatRuntime.chatModelSelectApi.refreshNewChatModelPicker('sdk');
  } else if (modelsChanged) {
    chatRuntime.chatModelSelectApi.refreshModelSelectLabels();
  }
  const ready = !!(r && r.ok && r.ready);
  applyNewChatHarnessStatus('sdk', ready, undefined, token);
}

/**
 * @param {string} harness
 * @returns {boolean}
 */
function isNewChatHarnessSelected(harness) {
  return getSelectedNewChatHarness() === harness;
}

/**
 * Rebuilds the new-chat model picker when `harness` is the one selected in the modal.
 *
 * @param {string} harness
 * @param {{ forceCloseDropdown?: boolean }} [pickerOptions]
 */
function refreshNewChatModelPickerIfSelected(harness, pickerOptions) {
  if (!isNewChatHarnessSelected(harness)) return;
  chatRuntime.chatModelSelectApi.refreshNewChatModelPicker(harness, pickerOptions);
}

function applyOpenRouterStatusToUi(r, token) {
  if (token && !isNewChatHarnessStatusLatest(token)) return;
  if (Array.isArray(r?.models)) {
    chatRuntime.chatModelSelectApi.applyAvailableModels('openrouter', r);
  }
  const invalidFormat = !!r?.openrouterApiKeyInvalidFormat;
  const ready = !!(r && r.openrouterApiKeyEffective);
  refreshNewChatModelPickerIfSelected('openrouter');
  applyNewChatHarnessStatus(
    'openrouter',
    ready,
    invalidFormat
      ? 'Invalid OpenRouter API key format — use a key from openrouter.ai/keys (starts with sk-or-v1-).'
      : undefined,
    token,
  );
}

function refreshNewChatSdkStatus(token) {
  return api
    .getAgentSdkStatus()
    .then((r) => applySdkStatusToUi(r, token))
    .catch(() => {
      applyNewChatHarnessCheckFailure('sdk', t('chat.sdkCheckFailed'), token);
    });
}

function refreshNewChatOpenRouterStatus(token) {
  return api
    .getOpenRouterStatus()
    .then((status) => {
      if (token && !isNewChatHarnessStatusLatest(token)) return null;
      applyOpenRouterStatusToUi(status, token);
      if (!status?.openrouterApiKeyEffective) return null;
      return newChatCatalogCache
        .fetchDeduped('openrouter', () => api.getOpenRouterModels())
        .then((models) => {
          if (token && !isNewChatHarnessStatusLatest(token)) return;
          if (models?.ok || Array.isArray(models?.models)) {
            chatRuntime.chatModelSelectApi.applyAvailableModels('openrouter', models);
          }
          refreshNewChatModelPickerIfSelected('openrouter');
        });
    })
    .catch(() => {
      applyNewChatHarnessCheckFailure('openrouter', t('chat.openrouterStatusFailed'), token);
    });
}

function refreshNewChatOpenCodeStatus(options = {}, token) {
  const params = resolveOpenCodeCatalogParamCandidates()[0] || {};
  const pickerOptions = { forceCloseDropdown: options.forceCloseDropdown === true };
  return api
    .getOpenCodeStatus(params)
    .then((status) => {
      if (token && !isNewChatHarnessStatusLatest(token)) return null;
      const keyOk = !!status?.opencodeCredentialsEffective;
      const ready = !!(status && status.opencodeReady);
      applyNewChatHarnessStatus(
        'opencode',
        ready,
        keyOk ? status?.error : t('chat.opencodeKeyMissing'),
        token,
      );
      if (!keyOk) return null;
      return newChatCatalogCache
        .fetchDeduped('opencode', () => fetchOpenCodeModelsCatalog())
        .then((models) => {
          if (token && !isNewChatHarnessStatusLatest(token)) return;
          if (models?.ok) chatRuntime.chatModelSelectApi.applyAvailableModels('opencode', models);
          const hasModels = !!(models?.ok && Array.isArray(models.models) && models.models.length > 0);
          applyNewChatHarnessStatus(
            'opencode',
            ready && hasModels,
            models?.error || (hasModels ? undefined : t('chat.opencodeNoModels')),
            token,
          );
          if (isNewChatHarnessSelected('opencode')) {
            chatRuntime.chatModelSelectApi.refreshNewChatModelPicker('opencode', pickerOptions);
          } else {
            chatRuntime.chatModelSelectApi.refreshModelSelectLabels();
            void refreshSdkModeBarCombinedPicker();
          }
        });
    })
    .catch(() => {
      applyNewChatHarnessCheckFailure('opencode', t('chat.opencodeStatusFailed'), token);
    });
}

function refreshNewChatCodeBuddyStatus(token) {
  return api
    .getCodeBuddyStatus()
    .then((status) => {
      if (token && !isNewChatHarnessStatusLatest(token)) return null;
      const ready = !!(status && status.ready);
      applyNewChatHarnessStatus(
        'codebuddy',
        ready,
        status?.error
          || (!status?.sdkAvailable
            ? t('chat.codebuddySdkMissing')
            : (!status?.cliFound ? t('chat.codebuddyCliMissing') : undefined)),
        token,
      );
      if (!status?.codebuddyApiKeyEffective) return null;
      return newChatCatalogCache
        .fetchDeduped('codebuddy', () => api.getCodeBuddyModels())
        .then((models) => {
          if (token && !isNewChatHarnessStatusLatest(token)) return;
          if (models?.ok) chatRuntime.chatModelSelectApi.applyAvailableModels('codebuddy', models);
          refreshNewChatModelPickerIfSelected('codebuddy');
        });
    })
    .catch(() => {
      applyNewChatHarnessCheckFailure('codebuddy', t('chat.codebuddyStatusFailed'), token);
    });
}

function refreshNewChatDeepSeekStatus(token) {
  return api
    .getDeepSeekStatus()
    .then((status) => {
      if (token && !isNewChatHarnessStatusLatest(token)) return null;
      const ready = !!(status && status.ready);
      applyNewChatHarnessStatus(
        'deepseek',
        ready,
        status?.error
          || (!status?.sdkAvailable
            ? t('chat.deepseekSdkMissing')
            : (!status?.cliFound ? t('chat.deepseekCliMissing') : undefined)),
        token,
      );
      if (!status?.deepseekApiKeyEffective) return null;
      return newChatCatalogCache
        .fetchDeduped('deepseek', () => api.getDeepSeekModels())
        .then((models) => {
          if (token && !isNewChatHarnessStatusLatest(token)) return;
          if (models?.ok) chatRuntime.chatModelSelectApi.applyAvailableModels('deepseek', models);
          refreshNewChatModelPickerIfSelected('deepseek');
        });
    })
    .catch(() => {
      applyNewChatHarnessCheckFailure('deepseek', t('chat.deepseekStatusFailed'), token);
    });
}

function refreshNewChatMistralStatus(token) {
  return api
    .getMistralStatus()
    .then((status) => {
      if (token && !isNewChatHarnessStatusLatest(token)) return null;
      const ready = !!(status && status.ready);
      applyNewChatHarnessStatus(
        'mistral',
        ready,
        status?.error || (!status?.sdkAvailable ? t('chat.mistralSdkMissing') : undefined),
        token,
      );
      if (!status?.mistralApiKeyEffective) return null;
      return newChatCatalogCache
        .fetchDeduped('mistral', () => api.getMistralModels())
        .then((models) => {
          if (token && !isNewChatHarnessStatusLatest(token)) return;
          if (models?.ok) chatRuntime.chatModelSelectApi.applyAvailableModels('mistral', models);
          refreshNewChatModelPickerIfSelected('mistral');
        });
    })
    .catch(() => {
      applyNewChatHarnessCheckFailure('mistral', t('chat.mistralStatusFailed'), token);
    });
}

function refreshNewChatZaiStatus(token) {
  return api.getZaiStatus().then((status) => {
    if (token && !isNewChatHarnessStatusLatest(token)) return null;
    const ready = !!status?.ready;
    applyNewChatHarnessStatus('zai', ready, !status?.sdkAvailable ? t('chat.zaiSdkMissing') : undefined, token);
    if (!status?.zaiApiKeyEffective || !status?.sdkAvailable) return null;
    return newChatCatalogCache.fetchDeduped('zai', () => api.getZaiModels()).then((models) => {
      if (token && !isNewChatHarnessStatusLatest(token)) return;
      if (models?.ok) chatRuntime.chatModelSelectApi.applyAvailableModels('zai', models);
      refreshNewChatModelPickerIfSelected('zai');
    });
  }).catch(() => {
    applyNewChatHarnessCheckFailure('zai', t('chat.zaiStatusFailed'), token);
  });
}

function refreshNewChatMimoStatus(token) {
  return api.getMimoStatus().then((status) => {
    if (token && !isNewChatHarnessStatusLatest(token)) return null;
    const ready = !!status?.ready;
    applyNewChatHarnessStatus('mimo', ready, !status?.mimoApiKeyEffective ? t('chat.mimoDisabled') : undefined, token);
    if (!status?.mimoApiKeyEffective) return null;
    return newChatCatalogCache.fetchDeduped('mimo', () => api.getMimoModels()).then((models) => {
      if (token && !isNewChatHarnessStatusLatest(token)) return;
      if (models?.ok) chatRuntime.chatModelSelectApi.applyAvailableModels('mimo', models);
      refreshNewChatModelPickerIfSelected('mimo');
    });
  }).catch(() => {
    applyNewChatHarnessCheckFailure('mimo', t('chat.mimoStatusFailed'), token);
  });
}

function refreshNewChatQwenStatus(token) {
  return api
    .getQwenStatus()
    .then((status) => {
      if (token && !isNewChatHarnessStatusLatest(token)) return null;
      const ready = !!(status && status.ready);
      applyNewChatHarnessStatus(
        'qwen',
        ready,
        status?.error
          || (!status?.sdkAvailable ? t('chat.qwenSdkMissing') : undefined),
        token,
      );
      if (!status?.qwenApiKeyEffective) return null;
      return newChatCatalogCache
        .fetchDeduped('qwen', () => api.getQwenModels())
        .then((models) => {
          if (token && !isNewChatHarnessStatusLatest(token)) return;
          if (models?.ok) chatRuntime.chatModelSelectApi.applyAvailableModels('qwen', models);
          refreshNewChatModelPickerIfSelected('qwen');
        });
    })
    .catch(() => {
      applyNewChatHarnessCheckFailure('qwen', t('chat.qwenStatusFailed'), token);
    });
}

// Account discovery may finish after the modal's synchronous cache lookup.
function reuseProfileCatalog(harness, profile, options) {
  if (!profile || !options.allowCached || options.force) return false;
  const entry = newChatHarnessPersist.read(harness, profile);
  if (!entry?.catalog?.models?.length || !newChatHarnessPersist.isFresh(harness, profile)) return false;
  restoreNewChatProfileModels(harness);
  refreshNewChatModelPickerIfSelected(harness);
  return chatRuntime.chatModelSelectApi.getModelOptionsForHarness(harness, { includeDisabled: true }).length > 0;
}

async function refreshNewChatClaudeStatus(token, options) {
  await loadAccountListing();
  if (token && !isNewChatHarnessStatusLatest(token)) return;
  const profile = readHarnessAccountSelector('claude');
  if (reuseProfileCatalog('claude', profile, options)) return;
  return api
    .getClaudeStatus(profile)
    .then((status) => {
      if (token && !isNewChatHarnessStatusLatest(token)) return null;
      const ready = !!(status && status.ready);
      applyNewChatHarnessStatus(
        'claude',
        ready,
        status?.error
          || (!status?.sdkAvailable ? t('chat.claudeSdkMissing') : undefined),
        token, profile,
      );
      if (!status?.sdkAvailable) return null;
      return (profile ? api.getClaudeModels(profile) : newChatCatalogCache.fetchDeduped('claude', () => api.getClaudeModels()))
        .then((models) => {
          if (token && !isNewChatHarnessStatusLatest(token)) return;
          if (models?.ok) {
            if (profile) newChatHarnessPersist.writeCatalog('claude', models, profile);
            chatRuntime.chatModelSelectApi.applyAvailableModels('claude', models);
          }
          refreshNewChatModelPickerIfSelected('claude');
        });
    })
    .catch(() => {
      applyNewChatHarnessCheckFailure('claude', t('chat.claudeStatusFailed'), token);
    });
}

async function refreshNewChatCodexStatus(token, options) {
  await loadAccountListing();
  if (token && !isNewChatHarnessStatusLatest(token)) return;
  const profile = readHarnessAccountSelector('codex');
  if (reuseProfileCatalog('codex', profile, options)) return;
  return api
    .getCodexStatus(profile)
    .then((status) => {
      if (token && !isNewChatHarnessStatusLatest(token)) return null;
      const ready = !!(status && status.ready);
      applyNewChatHarnessStatus(
        'codex',
        ready,
        status?.error
          || (!status?.sdkAvailable
            ? t('chat.codexSdkMissing')
            : (!status?.cliFound ? (status?.cliHint || t('chat.codexCliMissing')) : undefined)),
        token, profile,
      );
      if (!status?.ready) return null;
      return (profile ? api.getCodexModels({ profile }) : newChatCatalogCache.fetchDeduped('codex', () => api.getCodexModels()))
        .then((models) => {
          if (token && !isNewChatHarnessStatusLatest(token)) return;
          if (models?.ok) {
            if (profile) newChatHarnessPersist.writeCatalog('codex', models, profile);
            chatRuntime.chatModelSelectApi.applyAvailableModels('codex', models);
          }
          refreshNewChatModelPickerIfSelected('codex');
        });
    })
    .catch(() => {
      applyNewChatHarnessCheckFailure('codex', t('chat.codexStatusFailed'), token);
    });
}

/**
 * Per-harness new-chat status/catalog checks, keyed by transport id. The checks differ in the
 * status fields and error texts they read, so they stay here until harnesses own their UI code.
 *
 * @type {Record<string, (options: { forceCloseDropdown?: boolean }, token: object) => Promise<unknown>>}
 */
const NEW_CHAT_STATUS_REFRESHERS = {
  sdk: (_options, token) => refreshNewChatSdkStatus(token),
  openrouter: (_options, token) => refreshNewChatOpenRouterStatus(token),
  opencode: (options, token) => refreshNewChatOpenCodeStatus(options, token),
  codebuddy: (_options, token) => refreshNewChatCodeBuddyStatus(token),
  deepseek: (_options, token) => refreshNewChatDeepSeekStatus(token),
  mistral: (_options, token) => refreshNewChatMistralStatus(token),
  zai: (_options, token) => refreshNewChatZaiStatus(token),
  antigravity: async (_options, statusToken) => {
    const token = /** @type {{ harness: string, seq: number }} */ (statusToken);
    try {
      const status = await api.getAntigravityStatus();
      if (token && !isNewChatHarnessStatusLatest(token)) return;
      applyNewChatHarnessStatus('antigravity', !!status?.ready, status?.ready ? undefined : t('chat.harnessErrorAntigravity'), token);
      if (!status?.ready) return;
      const models = await newChatCatalogCache.fetchDeduped('antigravity', () => api.getAntigravityModels());
      if (token && !isNewChatHarnessStatusLatest(token)) return;
      if (models?.ok) chatRuntime.chatModelSelectApi.applyAvailableModels('antigravity', models);
      refreshNewChatModelPickerIfSelected('antigravity');
    } catch {
      applyNewChatHarnessCheckFailure('antigravity', t('chat.newAvailabilityUnknown'), token);
    }
  },
  mimo: (_options, token) => refreshNewChatMimoStatus(token),
  qwen: (_options, token) => refreshNewChatQwenStatus(token),
  claude: (options, token) => refreshNewChatClaudeStatus(token, options),
  codex: (options, token) => refreshNewChatCodexStatus(token, options),
};

export function reloadOpenCodeModelsCatalog(chat = null) {
  return fetchOpenCodeModelsCatalog(chat).then(async (data) => {
    if (data?.ok) {
      newChatCatalogCache.set('opencode', data);
      chatRuntime.chatModelSelectApi.applyAvailableModels('opencode', data);
    }
    chatRuntime.chatModelSelectApi.refreshModelSelectLabels();
    const bar = document.querySelector('cr-sdk-mode-bar');
    const pendingHarness = String(bar?.pendingHarness || '').trim();
    if (bar && pendingHarness) {
      syncPendingHarnessBarModels(bar, pendingHarness);
    }
    await refreshSdkModeBarCombinedPicker({
      reopenDropdown: !!pendingHarness && bar?.pickerStep === 'model',
    });
    return data;
  });
}

/**
 * Run (or join) one status/catalog check for a harness and track it per harness.
 *
 * The token is created here, so event listeners cannot dispatch an untracked status request.
 * The finalizer only releases the in-flight slot when this promise still owns it, so an older
 * check settling cannot delete a newer one.
 *
 * @param {string} harness
 * @param {{ forceCloseDropdown?: boolean, profileChanged?: boolean }} [options]
 * @returns {Promise<unknown>}
 */
export function runNewChatHarnessStatusCheck(harness, options = {}) {
  const resolvedHarness = normalizeNewChatHarness(harness);
  if (localChatHarnessIds.has(resolvedHarness)) {
    // Local plugins have no vendor status/model check in this slice; the create
    // endpoint performs the only real verification. Never route them through the
    // SDK credential check.
    syncNewChatHarnessUi(resolvedHarness);
    return Promise.resolve();
  }
  const inFlight = newChatHarnessStatusTracker.getInFlight(resolvedHarness);
  if (inFlight && !options.profileChanged) return inFlight;
  const token = beginNewChatHarnessStatusCheck(resolvedHarness);
  const refreshStatus = NEW_CHAT_STATUS_REFRESHERS[resolvedHarness] || NEW_CHAT_STATUS_REFRESHERS.sdk;
  const refreshPromise = refreshStatus(options, token);
  /** @type {Promise<unknown>} */
  const tracked = Promise.resolve(refreshPromise).finally(() => {
    newChatHarnessStatusTracker.clearInFlight(resolvedHarness, tracked);
    if (resolvedHarness === getSelectedNewChatHarness()) syncNewChatHarnessUi();
    else syncNewChatAgentModelPicker();
  });
  newChatHarnessStatusTracker.setInFlight(resolvedHarness, tracked);
  return tracked;
}

export function refreshNewChatHarnessStatus(options = {}) {
  const harness = getSelectedNewChatHarness();
  if (localChatHarnessIds.has(harness)) {
    // Bypass the per-harness status tracker and model picker: a local id must
    // never be conflated with the SDK selection key, and its readiness is
    // decided by the server at create time.
    syncNewChatHarnessUi(harness);
    return Promise.resolve();
  }
  hydrateNewChatHarnessCache();
  chatRuntime.chatModelSelectApi.refreshNewChatModelPicker(harness, {
    forceCloseDropdown: options.forceCloseDropdown === true,
  });
  // Mirror readiness once, against the updated model selection.
  syncNewChatHarnessUi(harness);
  if (!options.force && newChatHarnessStatusTracker.isSelectionSettled(harness)) {
    return newChatHarnessStatusTracker.getInFlight(harness) || Promise.resolve();
  }
  newChatHarnessStatusTracker.markSelectionSettled(harness);
  // Confirmed ready within the last few minutes (also across reloads): skip the re-check and
  // let `POST /api/chats` verify the harness when the chat is created.
  if (!options.force && isNewChatHarnessStatusFresh(harness)
    && chatRuntime.chatModelSelectApi.getModelOptionsForHarness(harness, { includeDisabled: true }).length) {
    return Promise.resolve();
  }
  return runNewChatHarnessStatusCheck(harness, { ...options, allowCached: true });
}

export function refreshModelCatalogFromServer() {
  return api
    .getAgentSdkStatus()
    .then((r) => {
      const changed = chatRuntime.chatModelSelectApi.applyAvailableModelsFromSdkStatus(r);
      if (changed) chatRuntime.chatModelSelectApi.refreshModelSelectLabels();
      setNewChatHarnessReadyCache('sdk', !!(r && r.ok && r.ready));
      persistNewChatSdkStatus(r);
    })
    .catch(() => {});
}

export function applyNewChatModalForkLabels() {
  const heading = document.getElementById('chat-new-heading');
  const createBtn = document.getElementById('chat-new-create');
  let headingText = t('chat.new');
  let createText = t('chat.create');
  if (newChatModalState.monitorSourceChatId) {
    headingText = t('chat.monitorHeading');
    createText = t('chat.monitorCreate');
  } else if (newChatModalState.passMessageSourceChatId) {
    headingText = t('chat.passMessageHeading');
    const parent = getNewChatModalSourceChat();
    createText = readDelegationExecutionMode(parent) === 'agent' && String(parent?.sdkMode || '') === 'plan'
      ? t('chat.passMessageCreateAgent')
      : t('chat.passMessageCreate');
  } else if (newChatModalState.buildPlanSourceChatId) {
    headingText = t('chat.buildPlanHeading');
    const parent = getNewChatModalSourceChat();
    createText = readDelegationExecutionMode(parent) === 'agent' && String(parent?.sdkMode || '') === 'plan'
      ? t('chat.buildPlanCreateAgent')
      : t('chat.buildPlanCreate');
  } else if (newChatModalState.forkSourceChatId) {
    headingText = newChatModalState.forkUpToCreatedAt ? t('chat.forkFromMessageHeading') : t('chat.forkHeading');
    createText = t('chat.forkCreate');
  } else if (newChatModalState.todoAgentModalSubmit) {
    if (newChatModalState.todoAgentModalHeading) headingText = newChatModalState.todoAgentModalHeading;
    if (newChatModalState.todoAgentModalSubmitLabel) createText = newChatModalState.todoAgentModalSubmitLabel;
  }
  if (heading) heading.textContent = headingText;
  // Never overwrite the in-flight “Creating…” label with a mode label; the busy
  // state restores the original label when the request settles.
  if (createBtn && createBtn.getAttribute('aria-busy') !== 'true') createBtn.textContent = createText;
}

export function getNewChatModalSourceChat() {
  const id = newChatModalState.monitorSourceChatId || newChatModalState.passMessageSourceChatId || newChatModalState.buildPlanSourceChatId || newChatModalState.forkSourceChatId;
  if (!id) return null;
  return chats.find((entry) => entry.id === id) || null;
}

/**
 * Apply a server/default harness after the modal is already open.
 *
 * Only runs while the user has not made (or inherited) an explicit harness choice. When the
 * select actually changes, the tracker selection is advanced so the previous token no longer
 * drives the UI, and the newly selected harness is checked immediately — a late default must
 * never leave Create disabled without a request for that harness.
 */
export function applyLateDefaultNewChatHarness() {
  if (newChatModalState.newChatHarnessUserTouched || newChatModalState.newChatHarnessExplicitChoice) return;
  if (!newChatModalState.chatNewModalApi?.isOpen?.()) return;
  const before = getSelectedNewChatHarness();
  applyDefaultNewChatHarnessToModal();
  const after = getSelectedNewChatHarness();
  if (after === before) {
    syncNewChatHarnessUi(after);
    return;
  }
  if (!localChatHarnessIds.has(after)) newChatHarnessStatusTracker.selectHarness(after);
  syncNewChatHarnessUi(after);
  void refreshNewChatHarnessStatus({ force: true });
}
