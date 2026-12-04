// @ts-nocheck
// This module preserves the existing API implementation during the structural split.
import { getViewContextRuntimeScope } from '../../app/appShell/viewContextBridge.js';
import { crHeaders, isApiDebugEnabled, getDebugSinceAppStartMs, formatDebugOffset, debugApiLog, rememberRestoreGeneration, isRestoreGenerationRejection, retryAfterRestoreGenerationRefresh, dedupeGetJson, cloneCached, json, redirectLogin, apiFetchJson, API_DEBUG_FLAG_LS_KEY, STARTUP_GET_TTL_MS, GIT_INFO_TTL_MS, startupGetCache, startupGetInFlight, startupGetEpoch, inFlightGetRequests, appLogger, getCurrentLang, readStorageValueWithAlias, applyChatAuthSessionBoundary, clearPushInboxCache, scopeTodoPayload, todoWorkspaceQuery, VIEW_CONTEXT_STATUS, hasExplicitWorkspace, viewContextRuntimeParams, getViewContextState, isViewContextScopedAccessAllowed, withViewContextQuery, sharedState, isWorkspaceWatcherRetryableBlockedTodo, applyCsrfFromAuthPayload, buildCretliApiHeaders, cretliApiFetch, getCsrfToken, getWidgetAccessToken, onCretliApiWrite, setCsrfToken, setWidgetAccessToken, buildChatIdsQuery, chunkExplicitChatIds, fitsChatIdsQuery, MAX_CHAT_REVISIONS_FETCH_PARTS, normalizeExplicitChatIds } from './runtime.js';
import { invalidateStartupGetCache, sharedStartupGet, getWorkspace, getWorkspaceContext, getSettings, getApprovalAuditSummary, getSidebarLayout, patchSidebarLayout, patchSettings, patchSettingsLanHost, getBrowserPolicy, patchBrowserPolicy, buildApprovalSettingsPatch, patchApprovalBrokerSettings, getLanUrl, logout, getAuthStatus, getTerminalSession, getTaskRuns, getTasks, deleteTaskRun, getChats, getChatListSync, getChatListPage, getChatSdkMessages, getChatHistory, postChatHistoryRevisionsBatch, getChatHistoryRevisions, getChatAgentStates, disposeSdkChatRoom, postChatHistory, postChatHistoryBatch, getAgentSdkStatus, getOpenCodeStatus, getOpenCodeModels, getOpenRouterStatus, getOpenRouterModels, getCodeBuddyStatus, getCodeBuddyModels, getMistralStatus, getMistralModels, getZaiStatus, getZaiModels, getMimoStatus, getMimoModels, getDeepSeekStatus, getDeepSeekModels, getQwenStatus, getQwenModels, getClaudeStatus, getClaudeModels, startClaudePlanLogin, completeClaudePlanLogin, cancelClaudePlanLogin, getClaudePlanLimits, getContextCacheSeries, getCodexPlanLimits, getCodexStatus, getCodexModels, startCodexLogin, getCodexLoginStatus, cancelCodexLogin, logoutCodex, getWorktrees, postChat, postChatFork, postChatForkWithSummary, getChatPlan, getDelegationExecutors, getHarnessCatalog, postManualChatDelegation, postChatDelegation, getChatRecoveryRuns, postRecoveryResume, postRecoveryKeepStopped, getChatDelegations, getDelegation, getDelegationRuntime, getWorkspaceDelegations, getDelegationTree, postDelegationRetryDelivery, postDelegationCancel, postChatSeen, postDelegationAck, getDelegationAcceptContext, getDelegationReportLink, postDelegationAccept, postChatMailboxReply, postChatMailboxRetry, postDelegationRetry, patchChat, getChatTitleHistory, regenerateChatTitle, setChatTitleLock, archiveChat, deleteChat, deleteChatHistory, postChatSyncTodoPlan, getChatDiag, postSdkChatProbe, postChatResetSdkContext, postGenerateChatTitle, postGenerateChatSummary, invalidateTodoListCache, getTodos, getTodo, getTodoHistory, postTodo, patchTodo, deferTodo, restoreDeferredTodo, restoreTodoToTree, recoverWorkspaceWatcherTodo, releaseDoingWorkspaceWatcherTodo, retryWorkspaceWatcherTodo, integrateTodo, smartMergeTodo, verifyIntegrationTodo, integrateTodosBatch, getIntegrateBatch, cancelIntegrateBatch, resumeIntegrateBatch, abandonIntegrateBatch, clearIntegrationLock, listWorktrees, getWorktreeDiff, getWorktreeMergePreview, startWorktreeMerge, rejectWorktree, cleanupWorktree, deleteTodo, postTodoStartAgent, getTodoStartAgentStatus, getCursorContext, getGitInfo, getGitBranches, getGitFileDiff, postGitAction, getGithubInfo, getGithubWorkflowRuns, getGithubWorkflowRunJobs, getGithubWorkflowJobLogs, getUpdateStatus, postUpdateApply, postDevAction, getServerHealth, getServerDiagnosticsSummary, listWidgetInstallations, createWidgetInstallation, updateWidgetInstallation, deleteWidgetInstallation, uploadScreenshot, requestSpeech, requestTranscription, postUsageEvent, getCreditLedger, getCreditLedgerForecast, getCreditLedgerHarnessLinks, mutateCreditLedger, getCreditSubscriptions, mutateCreditSubscriptions, getDeepSeekBalanceStatus, refreshDeepSeekBalanceReading, getUsagePlanLimits, getUsageSettings, saveUsageSettings, getUsageLimitResumeSettings, saveUsageLimitResumeSettings, getUsageLimitResumeItems, cancelUsageLimitResume, getUsageSummary, getUsageTimeseries, getUsageModels, getUsageInsights, getUsageCacheFreshness, getUsageResumeAdvice, getUsageKeepAlive, stopUsageKeepAlive, getUsageTop, getUsageLimitBurn, getUsageWorkflowBreakdown, getReviewFindings, postRejectReviewFinding, getDelegationStats, getHarnessHealth, getHarnessDiagnostics, getHarnessModelRoleConfig, previewHarnessModelRoleConfig, putHarnessModelRoleConfig, resetHarnessModelRoleConfig, getModelPickOverrides, putModelPickOverride, revokeModelPickOverride, resetModelPickOverrides, getHarnessBenchmarkSources, putHarnessBenchmarkImport, getWorkspaceModelPickOverrides, putWorkspaceModelPickOverride, revokeWorkspaceModelPickOverride, clearHarnessUsageLimit, ackUnclassifiedError, getHarnessVersions, updateHarnessPackages, installMistralSdk, installZaiSdk, refreshHarnessModelsCatalog, requestRealtimeToken, probeGeminiApiKey, requestGeminiLiveToken, appendVoiceSessionEvents, fetchVoiceSessionLog, listVoiceSessionLogs, updateHarnessBenchmarkSource, getPermissionGrants, revokePermissionGrants, getWakeups, getWakeupKinds, getWakeupStatus, saveWakeupKindSettings, cancelWakeup, runWakeupNow } from './index.js';
/** In-flight `refresh`/`scan` reads keyed by query; callers that overlap share one request. */
const workspacesRevalidateInFlight = new Map();

export async function getWorkspaces(options = {}) {
  const params = new URLSearchParams();
  if (options.refresh) params.set('refresh', '1');
  if (options.scan) params.set('scan', '1');
  const query = params.toString() ? `?${params.toString()}` : '';
  if (query) {
    // Boot starts several revalidations at once (settings picker, sidebar);
    // a request started while another is in flight is answered by that one,
    // which is at least as fresh as the caller asked for.
    const inFlight = workspacesRevalidateInFlight.get(query);
    if (inFlight) return inFlight.then(cloneCached);
    const promise = apiFetchJson(`/api/workspaces${query}`, { cache: 'no-store' }, 'getWorkspaces').finally(() => {
      if (workspacesRevalidateInFlight.get(query) === promise) workspacesRevalidateInFlight.delete(query);
    });
    workspacesRevalidateInFlight.set(query, promise);
    return promise.then(cloneCached);
  }
  // A plain read while a refresh is in flight takes the fresher refresh answer.
  const refreshing = workspacesRevalidateInFlight.get('?refresh=1');
  if (refreshing) return refreshing.then(cloneCached);
  return sharedStartupGet('/api/workspaces', () => dedupeGetJson('/api/workspaces', 'getWorkspaces'));
}

/** Directory listing anywhere on the server disk (path pickers). */
export async function getFsEntries(pathValue = '', includeHidden = false) {
  const params = new URLSearchParams();
  if (pathValue) params.set('path', pathValue);
  if (includeHidden) params.set('includeHidden', '1');
  return apiFetchJson(`/api/fs/entries?${params.toString()}`, undefined, 'getFsEntries');
}

/** Create a folder under an absolute parent path (path pickers). */
export async function createFsFolder(parentPath, name) {
  return apiFetchJson('/api/fs/mkdir', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: parentPath, name }),
  }, 'createFsFolder');
}

export async function getStatusFlowScenariosFixture() {
  return apiFetchJson('/fixtures/status-flow-scenarios.json', { cache: 'no-store' }, 'getStatusFlowScenariosFixture');
}

/** Directory listing for the file tree. dir is a relative path; empty means the workspace root. */
export async function getFilesEntries(dir = '', includeHidden = false) {
  if (!isViewContextScopedAccessAllowed()) return { ok: false, error: 'view-context-pending', entries: [] };
  const params = new URLSearchParams(getViewContextRuntimeScope());
  if (dir) params.set('dir', dir);
  if (includeHidden) params.set('includeHidden', '1');
  const q = params.toString() ? `?${params.toString()}` : '';
  return apiFetchJson(`/api/files/entries${q}`, undefined, 'getFilesEntries');
}

/** File contents as text; path is relative to the workspace root. */
export async function getFileContent(filePath) {
  if (!isViewContextScopedAccessAllowed()) return { ok: false, error: 'view-context-pending' };
  const params = new URLSearchParams({ ...getViewContextRuntimeScope(), path: filePath });
  return cretliApiFetch(`/api/files/read?${params}`, {}, { acceptLanguage: getCurrentLang() }).then(json);
}

/** A browser-loadable media URL pinned to the current Files folder. */
export function getFileMediaUrl(filePath, download = false) {
  if (!isViewContextScopedAccessAllowed()) return '';
  const params = new URLSearchParams({ ...getViewContextRuntimeScope(), path: filePath });
  if (download) params.set('download', '1');
  return `/api/files/media?${params}`;
}

/**
 * How long a lean todo list is reused. The server pushes `todosChanged` only for
 * review and takeover changes; MCP writes, watcher claims and chat links emit
 * nothing, so the window stays short. Local API writes, those frames and the
 * Refresh button invalidate it sooner.
 */
// TypeScript checks the legacy API contract separately; this split preserves its runtime implementation.
// @ts-nocheck
