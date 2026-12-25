/**
 * HTTP route registration for the Cretli Express app.
 */

import { HandoffError, handoffAction, releaseChromeOwner, releaseChromeChat } from './browser/handoff.js';
import { getBrowserAgentRuntime } from './browser/agent-tools.js';
import { INSTANCE_OWNER_ID as extensionOwner } from './browser/chrome-ext-store.js';
import { cretliExtensionBridge as handoffBridge } from './browser/cretli-extension-bridge.js';
import { getDesktopAgent as handoffDesktop } from './desktop/agent-runtime.js';
import { onSessionRevoked as onHandoffLogout } from './auth.js';
import { registerClientInstancesRoutes } from './routes/client-instances-routes.js';
import { registerHealthRoutes } from './routes/health-routes.js';
import { listLargeDataFiles } from './data-dir-size-warning.js';
import { readMemoryMonitorAlerts, mcpResourceObserver } from './memory-monitor.js';
import { readOomMarkers } from './oom-diagnostics.js';
import { getServerCodeFreshnessDetail, isServerCodeStale } from './server-code-freshness-worker.js';
import { registerPushRoutes } from './routes/push-routes.js';
import { registerWidgetInstallationsRoutes } from './routes/widget-installations-routes.js';
import { registerAuthRoutes } from './routes/auth-routes.js';
import { registerDevicePairRoutes } from './routes/device-pair-routes.js';
import { registerNetEnvRoutes } from './routes/net-env-routes.js';
import { registerAppsRoutes } from './routes/apps-routes.js';
import { registerDesktopRoutes } from './desktop/routes.js';
import { registerDesktopAgentRoutes } from './desktop/agent-routes.js';
import { registerDevicesRoutes } from './routes/devices-routes.js';
import { registerAssistantRoutes } from './routes/assistant-routes.js';
import { registerCompanionRoutes } from './routes/companion-routes.js';
import { registerEsp32OtaRoutes } from './routes/esp32-ota-routes.js';
import { registerPortExposureRoutes } from './routes/port-exposure-routes.js';
import { registerLanRoutes } from './routes/lan-routes.js';
import { registerSettingsRoutes, registerWorkspaceRoutes } from './routes/settings-routes.js';
import { registerSidebarLayoutRoutes } from './routes/sidebar-layout-routes.js';
import { registerMessageBookmarksRoutes } from './routes/message-bookmarks-routes.js';
import { registerWorkspaceIconRoutes } from './routes/workspace-icons-routes.js';
import { registerChatsRoutes } from './routes/chats-routes.js';
import { registerChatSearchIndexRoutes } from './routes/chat-search-index-routes.js';
import { registerChatMediaRoutes } from './routes/chat-media-routes.js';
import { registerDelegationsRoutes } from './routes/delegations-routes.js';
import { registerPromptRegistryRoutes } from './routes/prompt-registry-routes.js';
import { registerReviewLessonsRoutes } from './routes/review-lessons-routes.js';
import { registerDelegationTestRoutes } from './routes/delegation-test-routes.js';
import { registerRecoveryResumeRoutes, registerRecoveryUiRoutes } from './routes/recovery-resume-routes.js';
import { registerFilesRoutes } from './routes/files-routes.js';
import { registerFsBrowseRoutes } from './routes/fs-browse-routes.js';
import { registerGitRoutes } from './routes/git-routes.js';
import { registerTodosRoutes } from './routes/todos-routes.js';
import { registerChatRetentionRoutes } from './routes/chat-retention-routes.js';
import { registerChatArchivistRoutes } from './routes/chat-archivist-routes.js';
import { registerNativeSubagentsRoutes } from './routes/native-subagents-routes.js';
import { registerDecisionsRoutes } from './routes/decisions-routes.js';
import { registerInitiativesRoutes } from './routes/initiatives-routes.js';
import { registerDocsRoutes } from './routes/docs-routes.js';
import { registerIntegrateBatchRoutes } from './routes/integrate-batch-routes.js';
import { registerPlanReviewerCooperationRoutes } from './routes/plan-reviewer-cooperation-routes.js';
import { registerWorktreesRoutes } from './routes/worktrees-routes.js';
import { registerWorkspaceWatcherRoutes } from './routes/watcher-routes.js';
import { registerChatAgentRoutes } from './routes/chat-agent-routes.js';
import { registerUploadsRoutes } from './routes/uploads-routes.js';
import { registerVoiceRoutes } from './routes/voice-routes.js';
import { registerUsageRoutes } from './routes/usage-routes.js';
import { registerIntegrationProfilesRoutes } from './routes/integration-profiles-routes.js';
import { registerUsageLimitResumeRoutes } from './routes/usage-limit-resume-routes.js';
import { registerWakeupsRoutes } from './routes/wakeups-routes.js';
import { getPeriodicJobRunner, getWakeupScheduler } from './delegation-runtime-boot.js';
import { isTempFilesHumanRequest, registerTempFilesRoutes } from './routes/temp-files-routes.js';
import { registerPeriodicJobsRoutes } from './routes/periodic-jobs-routes.js';
import { createConditionCheckService } from './wakeup-condition-check-service.js';
import { registerCursorContextRoutes } from './routes/cursor-context-routes.js';
import { registerChatContextRoutes } from './routes/chat-context-routes.js';
import { registerContextSettingsRoutes } from './routes/context-settings-routes.js';
import { registerAgentSdkRoutes } from './routes/agent-sdk-routes.js';
import { registerBuiltinHarnessRoutes } from './agent-harness/builtin-harness-providers.ts';
import { registerTasksAgentsRoutes } from './routes/tasks-agents-routes.js';
import { admin } from './mcp/builtin/admin-tools.js';
import { adminRecovery } from './mcp/builtin/admin-recovery.js';
import { registerTerminalRoutes } from './routes/terminal-routes.js';
import { registerClientDebugRoutes } from './routes/client-debug-routes.js';
import { registerDevActionsRoutes, scheduleServerRestart } from './routes/dev-actions-routes.js';
import { registerUpdateRoutes } from './routes/update-routes.js';
import { registerMcpRoutes } from './routes/mcp-routes.js';
import { registerSettingsBackupRoutes } from './routes/settings-backup-routes.js';
import { registerConversationsBackupRoutes } from './routes/conversations-backup-routes.js';
import { registerOnlineBackupRoutes } from './routes/online-backup-routes.js';
import { registerLocalBackupRoutes } from './routes/local-backup-routes.js';
import { registerExternalMcpRoutes } from './routes/mcp-external-routes.js';
import { registerRemoteControlRoutes } from './routes/remote-control-routes.js';
import { registerCreditLedgerRoutes } from './routes/credit-ledger-routes.js';
import { registerHarnessCatalogRoutes } from './routes/harness-catalog-routes.js';
import { registerHarnessDiagnosticsRoutes } from './routes/harness-diagnostics-routes.js';
import { registerHarnessModelRoleConfigRoutes } from './routes/harness-model-role-config-routes.js';
import { registerHarnessVersionsRoutes } from './routes/harness-versions-routes.js';
import { registerHarnessModelsRefreshRoutes } from './routes/harness-models-refresh-routes.js';
import { registerNotificationRoutes } from './routes/notification-routes.js';
import { registerOperatorEventsRoutes } from './routes/operator-events-routes.js';
import { registerOperatorInternalRoutes } from './routes/operator-internal-routes.js';
import path from 'node:path';
import { getTodo as getTodoById, peekTodos } from './persist/todos-store.js';
import { getTodoRepository } from './persist/todo-repository.js';
import { setBuiltinMcpRuntimeDeps } from './mcp/builtin/runtime-deps.js';
import { registerBrowserRoutes } from './browser/routes.js';
import { getSessionIdFromRequest, isAgentSessionRequest, isBrowserOwnerSessionActive } from './auth.js';
import {
  buildWidgetAuthorizationPayload,
  isWidgetAuthRequest,
  parseWidgetAuthParams,
} from './widget/widget-auth-page.ts';
import { getLanHost } from './lan-host.js';
import { setActiveRunCountProvider, setRestartScheduledProvider } from './update-gate.js';
import { countActiveDelegationRuns } from './delegation-service.js';
import { countActiveChatRuns, getChatRunStateForChat, probeChatRunLiveness } from './chat-run-service.js';
import { countActiveTaskRuns } from './dev-build.js';
import { getWorkspaceWatcher } from './persist/workspace-watchers-persist.js';
import { appendChatWidgetHistoryRecord } from './chat-widgets/history.js';
import { createChatWidgetStore } from './chat-widgets/store.js';
import { registerChatWidgetRoutes } from './chat-widgets/routes.js';
import { createRepositoryTodoWidgetTreeLoader, createWidgetStartBlockLoader, resolveDecisionWidgetRef, resolveTodoWidgetRefs } from './chat-widgets/cross-workspace.js';
import { createDecisionWidgetStateSync } from './chat-widgets/types/decision.js';
import { getSecretRequestBridge } from './chat-widgets/types/secret-request.js';
import { registerFirebaseRoutes } from './firebase/routes.js';
import { registerChatWidgetSecretRoute, isSecretHumanCaller } from './chat-widgets/secret-route.js';
import { getDecision } from './decisions/decision-store.js';
import { presentDecision } from './decisions/decision-continuation.js';
import { withDecisionAutonomy } from './decisions/decision-widget-autonomy.js';
import { getChatByIdAsync, onChatArchived, onChatDeleted } from './persist/chats-persist.js';
import { broadcastChatWidgetChanged, broadcastWorkspacesChanged } from './chat-list-updates.js';
import { setWorkspacesChangedHook } from './workspace-registry-service.js';
import { createCachedToolRowsReader, createMcpAppHostEnricher, registerSandboxProxyRoutes } from './chat-widgets/sandbox-proxy.js';
import { getCachedTools } from './mcp/mcp-runtime.js';
import { callContextTool, checkExternalActionStatusTool } from './mcp/mcp-service.js';
import { buildMcpRuntimeContext } from './mcp/mcp-session.js';
import { lookupMcpExecutionContext } from './mcp/mcp-execution-registry.js';
import { createWidgetSecurity, setWidgetSecurity } from './chat-widgets/security/index.js';
import { registerWidgetSecurityRoutes } from './chat-widgets/security/consent-routes.js';
import { getConsentWidgetBridge } from './chat-widgets/types/consent.js';
import { createAppProxy, registerAppProxyRoutes, resolveAppEmbedTrust, setAppProxy } from './chat-widgets/app-proxy.js';
import { createCustomWidgetService, setCustomWidgetService } from './chat-widgets/custom/index.js';
import { registerCustomWidgetRoutes } from './chat-widgets/custom/routes.js';
import { normalizeSdkMode } from './sdk/sdk-mode.ts';
import { createWidgetToolGate } from './chat-widgets/custom/tool-gate.js';
import { createBuiltinWidgetToolRunner, lookupBuiltinWidgetTool } from './chat-widgets/custom/tool-runner.js';
import { customWidgetIdOf } from './chat-widgets/custom/package.js';
import { loadAppsFile } from './apps/schema.js';
import { getAppsService } from './apps/runtime.js';
import { loadSettings } from './persist/settings.js';
import { listRegisteredWorkspacesForFolder } from './workspace-registry-service.js';
import { resolveTodoHomeFromSettings } from './todo-home.js';
import { resolveCommunicationLanguage } from './communication-language.js';
import { requireRequestScope, scopeFolderOf } from './workspace-scope.js';

/**
 * Shared server context handed to every route registrar. It is the intersection of
 * the context each registrar declares, so a member keeps the exact type its
 * consumer expects.
 *
 * @typedef {Parameters<typeof registerClientDebugRoutes>[1]
 *   & Parameters<typeof registerClientInstancesRoutes>[1]
 *   & Parameters<typeof registerHealthRoutes>[1]
 *   & Parameters<typeof registerAuthRoutes>[1]
 *   & Parameters<typeof registerLanRoutes>[1]
 *   & Parameters<typeof registerSettingsRoutes>[1]
 *   & Parameters<typeof registerWorkspaceRoutes>[1]
 *   & Parameters<typeof registerChatsRoutes>[1]
 *   & Parameters<typeof registerDelegationsRoutes>[1]
 *   & Parameters<typeof registerReviewLessonsRoutes>[1]
 *   & Parameters<typeof registerFilesRoutes>[1]
 *   & Parameters<typeof registerGitRoutes>[1]
 *   & Parameters<typeof registerIntegrateBatchRoutes>[1]
 *   & Parameters<typeof registerTodosRoutes>[1]
 *   & Parameters<typeof registerPlanReviewerCooperationRoutes>[1]
 *   & Parameters<typeof registerWorktreesRoutes>[1]
 *   & Parameters<typeof registerWorkspaceWatcherRoutes>[1]
 *   & Parameters<typeof registerTasksAgentsRoutes>[1]
 *   & Parameters<typeof registerCursorContextRoutes>[1]
 *   & Parameters<typeof registerChatContextRoutes>[1]
 *   & Parameters<typeof registerContextSettingsRoutes>[1]
 *   & Parameters<typeof registerChatAgentRoutes>[1]
 *   & Parameters<typeof registerUploadsRoutes>[1]
 *   & Parameters<typeof registerVoiceRoutes>[1]
 *   & Parameters<typeof registerUsageLimitResumeRoutes>[1]
 *   & Parameters<typeof registerWakeupsRoutes>[1]
 *   & Parameters<typeof registerHarnessDiagnosticsRoutes>[1]
 *   & Parameters<typeof registerHarnessModelRoleConfigRoutes>[1]
 *   & Parameters<typeof registerHarnessVersionsRoutes>[1]
 *   & Parameters<typeof registerCreditLedgerRoutes>[1]
 *   & Parameters<typeof registerTerminalRoutes>[1]
 *   & Parameters<typeof registerBrowserRoutes>[1]
 *   & Parameters<typeof registerDevActionsRoutes>[1]
 *   & Parameters<typeof registerUpdateRoutes>[1]
 * } AppRoutesContext
 */

/**
 * @param {import('express').Express} app
 * @param {AppRoutesContext} ctx
 */
export function registerAppRoutes(app, ctx) {
  const chatWidgetStore = createChatWidgetStore({ dataDir: ctx.dataDir });
  setBuiltinMcpRuntimeDeps({ chatWidgetStore, appendChatWidgetHistoryRecord });
  const decisionWidgetSync = createDecisionWidgetStateSync({ store: chatWidgetStore, getDecision: (id) => getDecision(ctx.dataDir, id) });
  // Human UI caller of the secret side channel: an owner-capable login session (not a Browser
  // preview or agent login) on a request that is not from an agent-driven Browser page.
  const secretCallerDeps = {
    getSessionId: getSessionIdFromRequest,
    isAgentSession: isAgentSessionRequest,
    isOwnerSession: (/** @type {any} */ req) => isBrowserOwnerSessionActive(String(getSessionIdFromRequest(req) || '')),
  };
  // Main's catalog returns { tools, fetchedAt }; the sandbox proxy works on the plain tool array.
  const getCachedToolRows = createCachedToolRowsReader(getCachedTools);
  const mcpAppHost = createMcpAppHostEnricher({ getCachedTools: getCachedToolRows });
  onHandoffLogout(releaseChromeOwner);
  onChatArchived(releaseChromeChat);
  onChatDeleted(releaseChromeChat);
  app.post('/api/chat-widgets/:id/handoff', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!isSecretHumanCaller(req, secretCallerDeps)) return res.sendStatus(403);
    const body = req.body || {};
    const item = body.chatId && chatWidgetStore.get(req.params.id, body.chatId);
    if (!item || item.chatId !== body.chatId || item.type !== 'browser_handoff') return res.sendStatus(404);
    try {
      const manager = getBrowserAgentRuntime()?.manager;
      if (body.action === 'start') {
        if (handoffDesktop().busyForHandoff()) return res.status(423).json({ ok: false, reason: 'desktopBusy' });
        if (item.props.tabId && [...manager.sessions.values()].some(s => s.external)) {
          return res.status(423).json({ ok: false, reason: 'external' });
        }
      }
      const result = await handoffAction({
        manager, owner: getSessionIdFromRequest(req), item, body,
        chromeLogin: (chat, tab, origin, username, password) =>
          handoffBridge.fillHandoff(extensionOwner, chat, tab, origin, username, password),
        chromeTarget: (chat, tab) => handoffBridge.handoffOrigin(extensionOwner, chat, tab),
        async settle(done) {
          chatWidgetStore.updateState(item.id, done ? 'done' : 'expired');
          if (!done) return {};
          const { wakeChatWithHumanAnswer } = await import('./decisions/decision-chat-wake.js');
          const target = item.props.tabId
            ? `Check Chrome tab ${item.props.tabId} under the existing domain policy.`
            : `Navigate Browser session ${item.props.browserSessionId}, tab ${item.props.browserTabId} to the original task URL under normal policy before reading. Never reuse an authentication URL.`;
          const delivery = await wakeChatWithHumanAnswer({
            chatId: item.chatId, requestId: 'browser-handoff:' + item.id,
            prompt: 'The human returned browser control. Verify the result before continuing. ' + target,
            displayText: resolveCommunicationLanguage() === 'pl' ? 'Oddano sterowanie przeglądarką' : 'Browser control returned',
          });
          return { resumed: delivery.ok };
        },
      });
      return res.json({ ok: true, ...result });
    } catch (error) {
      return res.status(error?.status === 429 ? 429 : 409).json({
        ok: false, reason: error instanceof HandoffError ? error.message : undefined,
      });
    }
  });
  registerChatWidgetRoutes(app, {
    store: chatWidgetStore,
    getSessionId: getSessionIdFromRequest,
    isHumanCaller: (req) => isSecretHumanCaller(req, secretCallerDeps),
    checkExternalActionStatus: async (item) => {
      const chat = await getChatByIdAsync(item.chatId);
      if (!chat) return { completed: false, summary: '', error: 'chat_unavailable' };
      return checkExternalActionStatusTool(
        buildMcpRuntimeContext({ chat, mode: 'plan' }),
        {
          serverId: String(item.props?.server_id || ''),
          toolName: String(item.props?.status_tool || ''),
          args: item.props?.status_args && typeof item.props.status_args === 'object' ? item.props.status_args : {},
        },
      );
    },
    // A resolved decision card settles its `decision` widget to done when the instance is read;
    // a live `secret_request` instance gets its one-time submit token (human UI callers only);
    // an `mcp-app` instance gets its server's tool visibility list for the sandbox host.
    syncItem: async (item, req) => mcpAppHost.enrich(getSecretRequestBridge().enrich(
      await decisionWidgetSync(item), chatWidgetStore, { withToken: isSecretHumanCaller(req, secretCallerDeps) },
    )),
    resolveTodoRefs: (input) => resolveTodoWidgetRefs(input, {
      getChat: getChatByIdAsync,
      loadTodoWidgetTree: createRepositoryTodoWidgetTreeLoader(() => getTodoRepository(ctx.dataDir)),
      fallbackCwd: typeof ctx.getCurrentCwd === 'function' ? ctx.getCurrentCwd() : '',
      probeChatRunLiveness: ctx.probeChatRunLiveness || probeChatRunLiveness,
      getActiveStartChat: getChatByIdAsync,
      loadTodoStartBlock: createWidgetStartBlockLoader((folder) => peekTodos(ctx.dataDir, folder)),
    }),
    // The chat card needs the same anti-reflex state as the Decisions panel: without it a control
    // card runs the whole undo countdown and only then is refused with DETAILS_REQUIRED.
    resolveDecisionRef: async (input) => withDecisionAutonomy(ctx.dataDir, await resolveDecisionWidgetRef(input, {
      getChat: getChatByIdAsync,
      getDecision: (id) => getDecision(ctx.dataDir, id),
      presentDecision: (card) => presentDecision(ctx.dataDir, card),
      fallbackCwd: typeof ctx.getCurrentCwd === 'function' ? ctx.getCurrentCwd() : '',
    })),
    chatExists: async (chatId) => Boolean(await getChatByIdAsync(chatId)),
  });
  // Security of sandboxed widgets: UI allowlist, trust consents (shared `consent` widget, kind
  // `widget_trust`), session tokens bound to (chat, widget), limits and the audit log.
  const widgetSecurity = createWidgetSecurity({ dataDir: ctx.dataDir, store: chatWidgetStore });
  setWidgetSecurity(widgetSecurity);
  getConsentWidgetBridge().attach('widget_trust', widgetSecurity.consents);
  // Custom widget packages (`custom:<id>`): `.cretli/widgets/<id>/` of the chat's workspace or
  // `<dataDir>/widgets/<id>/`; consent per (workspace, id, hash), served only from approved snapshots.
  const isRegisteredFolder = (/** @type {string} */ folder) => {
    try { return listRegisteredWorkspacesForFolder(loadSettings(), path.resolve(folder)).length > 0; } catch { return false; }
  };
  const customWidgets = createCustomWidgetService({
    dataDir: ctx.dataDir,
    lookupTool: lookupBuiltinWidgetTool,
    getChat: getChatByIdAsync,
    isRegisteredFolder,
  });
  setCustomWidgetService(customWidgets);
  widgetSecurity.registerTrustResolver((type) => Boolean(customWidgetIdOf(type)), customWidgets.resolveTrust);
  registerWidgetSecurityRoutes(app, {
    store: chatWidgetStore,
    security: widgetSecurity,
    isHumanCaller: (req) => isSecretHumanCaller(req, secretCallerDeps),
    prepareTrust: (item) => customWidgets.prepareTrust(item),
    afterTrust: (item, context) => customWidgets.afterTrust(item, context),
  });
  const loadRegistryApp = (/** @type {string} */ dir, /** @type {string} */ appId) => {
    const loaded = /** @type {any} */ (loadAppsFile(dir));
    return loaded.ok ? loaded.apps.find((/** @type {any} */ row) => row.id === appId) || null : null;
  };
  // Shared tools/call gate of custom packages and app embeds: builtin read-only tools, mutating
  // ones only with the human's per-widget consent (packages; never for apps).
  const widgetToolGate = createWidgetToolGate({
    consents: widgetSecurity.consents,
    lookupTool: lookupBuiltinWidgetTool,
    // The chat's CURRENT mode from its record, per call: Plan/Ask refuse mutating tools even with consent.
    getChatMode: async (chatId) => normalizeSdkMode((await getChatByIdAsync(chatId))?.sdkMode),
    readApprovedManifest: (input) => customWidgets.readApprovedManifest(input),
    // The current `widget` entry of the chat's workspace, re-read on every call.
    loadAppWidget: async (item) => {
      const workspaceDir = await customWidgets.workspaceOfChat(String(item.chatId || ''));
      if (!workspaceDir) return { ok: false, code: 'workspace_unavailable', httpStatus: 409 };
      const appId = String(item.props?.app_id || '');
      let definition = null;
      try { definition = loadRegistryApp(workspaceDir, appId); } catch { definition = null; }
      if (!definition?.widget) return { ok: false, code: 'app_has_no_widget', httpStatus: 409 };
      return { ok: true, workspaceDir, appId, title: String(definition.widget.title || definition.name || appId), widget: definition.widget };
    },
  });
  // Sandbox host of iframe widgets (MCP Apps Views): proxy shell, sidecar HTML, View tools/call.
  registerSandboxProxyRoutes(app, {
    store: chatWidgetStore,
    getCachedTools: getCachedToolRows,
    callContextTool,
    lookupMcpExecutionContext,
    chatExists: async (chatId) => Boolean(await getChatByIdAsync(chatId)),
    security: widgetSecurity.callSecurity,
    widgetTools: {
      gate: widgetToolGate,
      run: createBuiltinWidgetToolRunner({ getChat: getChatByIdAsync, isRegisteredFolder }).run,
    },
  });
  // Registry apps as chat widgets (`app` view `embed`): the trust gate issues the session, the
  // proxy serves `/widget-proxy/<instance>/...` from the app's loopback `widget.port` only.
  widgetSecurity.registerTrustResolver((type) => type === 'app', resolveAppEmbedTrust);
  const appProxy = createAppProxy({
    loadApp: loadRegistryApp,
    getLimits: () => widgetSecurity.settings.getLimits(),
    audit: (entry) => { widgetSecurity.audit.append(/** @type {any} */ (entry)); },
    isWidgetLive: (chatId, widgetId) => {
      try { return chatWidgetStore.get(widgetId, chatId)?.state === 'live'; } catch { return true; }
    },
  });
  setAppProxy(appProxy);
  registerAppProxyRoutes(app, {
    proxy: appProxy,
    store: chatWidgetStore,
    verifySession: widgetSecurity.verifyRequest,
    // Same workspace resolution as the Apps routes: the chat names its folder, which must be registered.
    resolveWorkspaceDir: async (req) => {
      const settings = loadSettings();
      const resolved = await requireRequestScope(req, settings);
      if (!resolved.ok) throw Object.assign(new Error(resolved.error), { status: resolved.status, code: resolved.code });
      const folder = scopeFolderOf(resolved.scope, (input) => resolveTodoHomeFromSettings(input, settings));
      if (!folder) throw Object.assign(new Error('workspace-scope-required'), { status: 400, code: 'workspace-scope-required' });
      const dir = path.resolve(folder);
      if (listRegisteredWorkspacesForFolder(settings, dir).length === 0) throw Object.assign(new Error('workspace-unknown'), { status: 403, code: 'workspace-unknown' });
      return dir;
    },
    loadApp: loadRegistryApp,
    getAppStatus: async (dir, appId) => {
      const service = getAppsService();
      if (!service) return null;
      const report = await service.status({ dir, refresh: true });
      return Array.isArray(report?.apps) ? report.apps.find((/** @type {any} */ row) => row.id === appId) || null : null;
    },
  });
  registerCustomWidgetRoutes(app, {
    service: customWidgets,
    security: widgetSecurity,
    proxy: appProxy,
    store: chatWidgetStore,
    isHumanCaller: (req) => isSecretHumanCaller(req, secretCallerDeps),
    isRegisteredFolder,
  });
  registerChatWidgetSecretRoute(app, secretCallerDeps);
  registerFirebaseRoutes(app, {
    isOwner: req => isSecretHumanCaller(req, secretCallerDeps),
    getChat: getChatByIdAsync,
  });
  setWorkspacesChangedHook(broadcastWorkspacesChanged);
  chatWidgetStore.setOnChanged((payload) => broadcastChatWidgetChanged(payload));
  setBuiltinMcpRuntimeDeps({
    dataDir: ctx.dataDir,
    apkNetwork: { port: ctx.port, useHttps: ctx.useHttps },
    taskRuns: ctx.taskRuns || new Map(),
    loadTasksForWorkspace: typeof ctx.loadTasksForWorkspace === 'function'
      ? ctx.loadTasksForWorkspace
      : () => null,
    workspaceDirForAgent: typeof ctx.workspaceDirForAgent === 'function'
      ? ctx.workspaceDirForAgent
      : () => '',
  });
  registerClientDebugRoutes(app, {
    dataDir: ctx.dataDir,
    appendClientDebugLogFile: ctx.appendClientDebugLogFile,
  });
  registerClientInstancesRoutes(app, { dataDir: ctx.dataDir });
  registerHealthRoutes(app, /** @type {Parameters<typeof registerHealthRoutes>[1]} */ ({
    serverInstanceToken: ctx.serverInstanceToken,
    serverStartedAt: ctx.serverStartedAt,
    serverDiagnostics: ctx.serverDiagnostics,
    restoreGate: ctx.restoreGate,
    getFrontAssetVersion: ctx.getFrontAssetVersion,
    getInstanceStats: ctx.getInstanceStats,
    readMonitorAlerts: (limit) => readMemoryMonitorAlerts({ dataDir: ctx.dataDir, limit }),
    listLargeDataFiles: () => listLargeDataFiles(ctx.dataDir),
    readOomMarkers: (limit) => readOomMarkers(ctx.dataDir, limit),
    // Backend code freshness: the bare flag goes to the pre-auth /api/health, the
    // changed-file count only to the authorized diagnostics endpoint.
    isServerCodeStale: () => isServerCodeStale(),
    readServerCodeFreshness: () => getServerCodeFreshnessDetail(),
    hasMcpResourceAlarm: () => mcpResourceObserver.hasAlarm(),
    readMcpResources: () => mcpResourceObserver.getReport(),
  }));
  registerPushRoutes(app);
  registerWidgetInstallationsRoutes(app);
  registerAuthRoutes(app, {
    useHttps: ctx.useHttps,
    buildWidgetAuthorizationPayload,
    isWidgetAuthRequest,
    parseWidgetAuthParams,
  });
  registerDevicePairRoutes(app, { useHttps: ctx.useHttps });
  registerNetEnvRoutes(app);
  registerAppsRoutes(app, {
    taskRuns: ctx.taskRuns,
    getCurrentCwd: ctx.getCurrentCwd,
    loadTasksForWorkspace: ctx.loadTasksForWorkspace,
    buildInteractivePtyEnv: ctx.buildInteractivePtyEnv,
    randomSessionId: ctx.randomSessionId,
    buildTaskRunScopeSnapshot: ctx.buildTaskRunScopeSnapshot,
  });
  registerDevicesRoutes(app);
  registerCompanionRoutes(app, { dataDir: ctx.dataDir });
  registerAssistantRoutes(app);
  registerDesktopRoutes(app);
  registerDesktopAgentRoutes(app);
  registerEsp32OtaRoutes(app, { dataDir: ctx.dataDir });
  registerPortExposureRoutes(app);
  registerLanRoutes(app, { port: ctx.port, useHttps: ctx.useHttps, getLanHost });
  registerSidebarLayoutRoutes(app);
  registerMessageBookmarksRoutes(app);
  registerWorkspaceIconRoutes(app, { dataDir: ctx.dataDir });
  registerSettingsRoutes(app, /** @type {Parameters<typeof registerSettingsRoutes>[1]} */ ({
    port: ctx.port,
    useHttps: ctx.useHttps,
    serverInstanceToken: ctx.serverInstanceToken,
    frontHotFallbackEnabled: ctx.frontHotFallbackEnabled,
    getLanHost,
    getConfiguredWorkspaceSelection: ctx.getConfiguredWorkspaceSelection,
    isSessionSyncEnabled: ctx.isSessionSyncEnabled,
    restoreGate: ctx.restoreGate,
  }));
  registerWorkspaceRoutes(app, {
    projectRoot: ctx.projectRoot,
    getCurrentWorkspace: ctx.getCurrentWorkspace,
    getCurrentWorkspaceFile: ctx.getCurrentWorkspaceFile,
  });
  // Before the chats routes: `/api/chats/search/...` must never be matched as a chat id.
  registerChatSearchIndexRoutes(app);
  registerChatsRoutes(app, {
    dataDir: ctx.dataDir,
    agentSessions: ctx.agentSessions,
    agentCmd: ctx.agentCmd,
    agentModel: ctx.agentModel,
    workspaceDirForAgent: ctx.workspaceDirForAgent,
    getCurrentWorkspaceFile: ctx.getCurrentWorkspaceFile,
    getCurrentCwd: ctx.getCurrentCwd,
    buildAgentSpawnEnv: ctx.buildAgentSpawnEnv,
    widgetChatListScope: ctx.widgetChatListScope,
  });
  registerChatMediaRoutes(app);
  registerDelegationsRoutes(app, {
    workspaceDirForAgent: ctx.workspaceDirForAgent,
    dataDir: ctx.dataDir,
  });
  registerReviewLessonsRoutes(app, { dataDir: ctx.dataDir });
  registerPromptRegistryRoutes(app, { dataDir: ctx.dataDir });
  registerDelegationTestRoutes(app);
  registerRecoveryResumeRoutes(app);
  registerRecoveryUiRoutes(app);
  const filesGitTodosCtx = { getCurrentCwd: ctx.getCurrentCwd };
  registerFilesRoutes(app, { ...filesGitTodosCtx, workspaceDirForAgent: ctx.workspaceDirForAgent });
  registerFsBrowseRoutes(app);
  // The Git routes resolve chat/TODO worktree scope from durable records, so
  // they need the data dir in addition to the legacy cwd fallback.
  registerGitRoutes(app, { getCurrentCwd: ctx.getCurrentCwd, dataDir: ctx.dataDir });
  // Registered before the `/api/todos/:id/*` family so `integrate-batch` is
  // never captured as a todo id.
  registerIntegrateBatchRoutes(app, {
    dataDir: ctx.dataDir,
    getCurrentCwd: ctx.getCurrentCwd,
    getCurrentWorkspaceFile: ctx.getCurrentWorkspaceFile,
    agentModel: ctx.agentModel,
    getLocalCallbackBaseUrl: ctx.getLocalCallbackBaseUrl,
    useHttps: ctx.useHttps,
    worktreeDeps: ctx.worktreeDeps,
    verifyAgentCallback: ctx.verifyAgentCallback,
    probeChatRunLiveness: ctx.probeChatRunLiveness || probeChatRunLiveness,
  });
  registerTodosRoutes(app, {
    dataDir: ctx.dataDir,
    getCurrentCwd: ctx.getCurrentCwd,
    getCurrentWorkspaceFile: ctx.getCurrentWorkspaceFile,
    agentModel: ctx.agentModel,
    getLocalCallbackBaseUrl: ctx.getLocalCallbackBaseUrl,
    useHttps: ctx.useHttps,
    // Manual starts resolve the tree ROOT's execution mode against the watcher
    // policy (non-creating read) and freeze the root worktree on the chat.
    loadWatcherPolicy: (workspaceFolder) => getWorkspaceWatcher(workspaceFolder, { dataDir: ctx.dataDir }),
    worktreeDeps: ctx.worktreeDeps,
    probeChatRunLiveness: ctx.probeChatRunLiveness || probeChatRunLiveness,
  });
  registerChatRetentionRoutes(app);
  registerChatArchivistRoutes(app);
  registerNativeSubagentsRoutes(app, { dataDir: ctx.dataDir });
  registerDecisionsRoutes(app, { dataDir: ctx.dataDir, getCurrentCwd: ctx.getCurrentCwd });
  registerInitiativesRoutes(app, { dataDir: ctx.dataDir });
  registerDocsRoutes(app, { dataDir: ctx.dataDir });
  registerPlanReviewerCooperationRoutes(app, { dataDir: ctx.dataDir });
  registerWorktreesRoutes(app, {
    dataDir: ctx.dataDir,
    getCurrentCwd: ctx.getCurrentCwd,
    getCurrentWorkspaceFile: ctx.getCurrentWorkspaceFile,
    agentModel: ctx.agentModel,
    getLocalCallbackBaseUrl: ctx.getLocalCallbackBaseUrl,
    useHttps: ctx.useHttps,
    worktreeDeps: ctx.worktreeDeps,
    probeChatRunLiveness: ctx.probeChatRunLiveness || probeChatRunLiveness,
  });
  registerWorkspaceWatcherRoutes(app, {
    dataDir: ctx.dataDir,
    // Workspace-scoped audited overrides share the global store file.
    modelOverridesFile: ctx.modelOverridesFile,
  });
  registerTasksAgentsRoutes(app, {
    loadCurrentTasks: ctx.loadCurrentTasks,
    loadTasksForWorkspace: ctx.loadTasksForWorkspace,
    taskRuns: ctx.taskRuns,
    devBuildRunId: ctx.devBuildRunId,
    buildTaskRunScopeSnapshot: ctx.buildTaskRunScopeSnapshot,
    isTaskRunInScope: ctx.isTaskRunInScope,
    randomSessionId: ctx.randomSessionId,
  });
  registerCursorContextRoutes(app, { getCurrentCwd: ctx.getCurrentCwd });
  registerChatContextRoutes(app, { getCurrentCwd: /** @type {() => string} */ (ctx.getCurrentCwd) });
  registerContextSettingsRoutes(app, { getCurrentCwd: /** @type {() => string} */ (ctx.getCurrentCwd) });
  registerAgentSdkRoutes(app);
  registerBuiltinHarnessRoutes(app, { workspaceDirForAgent: ctx.workspaceDirForAgent });
  registerChatAgentRoutes(app, {
    dataDir: ctx.dataDir,
    agentCmd: ctx.agentCmd,
    agentModel: ctx.agentModel,
    workspaceDirForAgent: ctx.workspaceDirForAgent,
    getCurrentWorkspaceFile: ctx.getCurrentWorkspaceFile,
    getCurrentCwd: ctx.getCurrentCwd,
    getLocalCallbackBaseUrl: ctx.getLocalCallbackBaseUrl,
    useHttps: ctx.useHttps,
    verifyAgentCallback: ctx.verifyAgentCallback,
  });
  registerUploadsRoutes(app, { uploadsDir: ctx.uploadsDir });
  registerVoiceRoutes(app, { dataDir: ctx.dataDir });
  registerUsageRoutes(app, { getChatRunState: (chat) => getChatRunStateForChat(chat) });
  registerIntegrationProfilesRoutes(app);
  registerUsageLimitResumeRoutes(app, { dataDir: ctx.dataDir });
  const conditionCheck = createConditionCheckService({
    loadChat: getChatByIdAsync,
    dataDir: ctx.dataDir,
    getScheduler: getWakeupScheduler,
    getTodo: (workspaceFolder, todoId) => getTodoById(ctx.dataDir, path.resolve(workspaceFolder), todoId),
  });
  // The MCP check_* tools reach the same service through the builtin runtime deps.
  setBuiltinMcpRuntimeDeps({ conditionCheck });
  registerWakeupsRoutes(app, {
    dataDir: ctx.dataDir,
    getScheduler: getWakeupScheduler,
    getPeriodicJobRunner,
    conditionCheck,
  });
  registerPeriodicJobsRoutes(app, { getPeriodicJobRunner });
  registerTempFilesRoutes(app, {
    isHumanRequest: (req) => isTempFilesHumanRequest(req) && isSecretHumanCaller(req, secretCallerDeps),
  });
  registerHarnessCatalogRoutes(app);
  registerHarnessDiagnosticsRoutes(app, { dataDir: ctx.dataDir });
  registerHarnessModelRoleConfigRoutes(app, /** @type {Parameters<typeof registerHarnessModelRoleConfigRoutes>[1]} */ ({
    dataDir: ctx.dataDir,
    roleProfilesFile: ctx.roleProfilesFile,
    // Read-only explore ledger + the global audited override store.
    exploreFile: ctx.exploreFile,
    modelOverridesFile: ctx.modelOverridesFile,
  }));
  registerHarnessVersionsRoutes(app, { projectRoot: ctx.projectRoot });
  registerHarnessModelsRefreshRoutes(app);
  registerNotificationRoutes(app);
  registerOperatorEventsRoutes(app, { dataDir: ctx.dataDir, getCurrentCwd: ctx.getCurrentCwd });
  registerOperatorInternalRoutes(app, { dataDir: ctx.dataDir, getCurrentCwd: ctx.getCurrentCwd });
  registerMcpRoutes(app);
  registerSettingsBackupRoutes(app);
  registerConversationsBackupRoutes(app);
  registerOnlineBackupRoutes(app);
  registerLocalBackupRoutes(app);
  registerExternalMcpRoutes(app);
  registerRemoteControlRoutes(app, {
    taskRuns: ctx.taskRuns,
    buildInteractivePtyEnv: ctx.buildInteractivePtyEnv,
    randomSessionId: ctx.randomSessionId,
    port: ctx.port,
    useHttps: ctx.useHttps,
  });
  registerCreditLedgerRoutes(app, { uploadsDir: /** @type {string} */ (ctx.uploadsDir) });
  admin.restore(adminRecovery(ctx.dataDir));
  registerTerminalRoutes(app, {
    isSessionSyncEnabled: ctx.isSessionSyncEnabled,
    terminalSessions: ctx.terminalSessions,
    getLastTerminalSessionId: ctx.getLastTerminalSessionId,
    setLastTerminalSessionId: ctx.setLastTerminalSessionId,
  });
  if (ctx.browserManager) {
    registerBrowserRoutes(app, {
      browserManager: ctx.browserManager,
      navigationConsent: ctx.navigationConsent,
      dataDir: ctx.dataDir,
      getOwnerSessionId: (req) => getSessionIdFromRequest(req),
      getChromeExtLoopbackPort: ctx.getChromeExtLoopbackPort,
      chromeExtLocalInstall: ctx.chromeExtLocalInstall,
    });
  }
}

/**
 * @param {import('express').Express} app
 * @param {AppRoutesContext} ctx
 */
export function registerDevAndUpdateRoutes(app, ctx) {
  // Shared update gate wiring: the self-updater and the dev restart action
  // must agree on the live run count and the pending-restart flag.
  setActiveRunCountProvider(() => (
    countActiveDelegationRuns()
    + countActiveChatRuns()
    + countActiveTaskRuns(ctx.taskRuns, ctx.devBuildRunId)
  ));
  setRestartScheduledProvider(() => Boolean(
    typeof ctx.getServerRestartScheduled === 'function' && ctx.getServerRestartScheduled(),
  ));
  const devActionsCtx = {
    taskRuns: ctx.taskRuns,
    devBuildRunId: ctx.devBuildRunId,
    serverInstanceToken: ctx.serverInstanceToken,
    projectRoot: ctx.projectRoot,
    getServerRestartScheduled: ctx.getServerRestartScheduled,
    setServerRestartScheduled: ctx.setServerRestartScheduled,
    devBuildRunContext: ctx.devBuildRunContext,
    runFastRestart: ctx.runFastRestart,
  };
  registerDevActionsRoutes(app, devActionsCtx);
  registerUpdateRoutes(app, {
    projectRoot: ctx.projectRoot,
    getServerRestartScheduled: ctx.getServerRestartScheduled,
    setServerRestartScheduled: ctx.setServerRestartScheduled,
    scheduleServerRestart: (restartRequestId) => scheduleServerRestart(devActionsCtx, restartRequestId),
  });
}
