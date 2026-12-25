import { invokeDecisionRoute, registerDecisionGateSource } from '../decisions/host-gates.js';
import { peekChatsAsync } from '../persist/chats-persist.js';
import { isChatInWorkspace } from '../mcp/builtin/tool-context.js';
/**
 * REST API for the Browser module (`/api/browser/*`).
 *
 * Security contract:
 * - normal Cretli session auth only — widget access tokens are rejected;
 * - every session/tab operation is scoped to the requesting session, workspace
 *   and (implicitly) this single Cretli instance;
 * - plan/ask mode blocks mutations, agent mode allows them;
 * - all payloads are redacted/bounded by the session manager.
 *
 * This module only registers routes; `requireAuth` is applied globally in
 * server.js (like every other /api route).
 */

import { BrowserError } from './session-manager.js';
import { evaluateBrowserActionGuardAsync } from './guards.js';
import {
  getWorkspacePolicy,
  listFolderOverrides,
  removeFolderPolicy,
  resolveBrowserPolicyKey,
  setWorkspacePolicy,
} from './policy-store.js';
import { loadSettings, saveSettings } from '../persist/settings.js';
import { detectExternalRuntime, resolveCdpEndpoint } from './runtime-detect.js';
import {
  BROWSER_SESSION_MODES,
  buildBrowserRuntimeEnv,
  normalizeBrowserDefaultMode,
  normalizeCdpAllowlist,
  normalizeExternalMaxSessions,
  resolveBrowserCdpConfig,
} from './cdp-config.js';
import { EXTERNAL_CDP_MAX_SESSIONS_DEFAULT, EXTERNAL_CDP_MAX_SESSIONS_LIMIT } from './constants.js';
import { findWorkspace } from '../persist/workspace-registry.js';
import path from 'path';
import { workspaceRouteFolderPaths } from '../workspace-route-context.js';
import { scopeFolderOf, workspaceScopeMiddleware } from '../workspace-scope.js';
import { resolveTodoHomeFromSettings } from '../todo-home.js';
import {
  clearAllStorageState,
  clearWorkspaceStorageState,
  setConsent,
} from './storage-state.js';
import { normalizeOrigin, normalizeDesktopApps } from './url-policy.js';
import { redactText } from './redaction.js';
import { chromeAccess } from './chrome-access.js';
import { isBrowserOwnerSessionActive, verifyCsrfToken } from '../auth.js';
import { getChatByIdAsync } from '../persist/chats-persist.js';
import { cretliExtensionBridge } from './cretli-extension-bridge.js';
import { getChromeExtStore, consentHost, INSTANCE_OWNER_ID } from './chrome-ext-store.js';
import { getChromeExtDomainConsent } from './chrome-ext-domain-consent.js';
import { getChromeExtUploadConsent } from './chrome-ext-upload-consent.js';
import { getChromeExtPolicyConsent } from './chrome-ext-policy-consent.js';
import { getDesktopAgent } from '../desktop/agent-runtime.js';
import { CHROME_EXT_INSTALL_DIR_SETTING, resolveLocalInstallDir } from './chrome-ext-local-install.js';
import { getConsentWidgetBridge } from '../chat-widgets/types/consent.js';

/**
 * @param {import('express').Request} req
 * @returns {string}
 */
function requestOwnerSessionId(ctx, req) {
  if (typeof ctx.getOwnerSessionId === 'function') return String(ctx.getOwnerSessionId(req) || '');
  return '';
}

/**
 * Workspace of a browser request: the scope resolved by the router middleware
 * (explicit fields, route keys, chat or widget), never the globally selected
 * workspace. Without the middleware (bare router in unit tests) only explicit
 * `workspaceFile` / `workspaceFolder` are honoured.
 *
 * @param {any} ctx
 * @param {import('express').Request} req
 */
function requestScope(ctx, req) {
  const pick = (key) => String(req.query?.[key] || req.body?.[key] || '').trim();
  const resolved = /** @type {any} */ (req).requestScope;
  if (resolved) {
    const workspaceFolder = String(resolved.folder || '');
    const settings = typeof ctx.loadSettings === 'function' ? ctx.loadSettings() : loadSettings();
    const explicitWorkspace = Boolean(
      pick('workspaceId')
      || pick('workspaceFile')
      || pick('ws')
      || pick('chatId')
      || req.widgetAccess
      || resolved.source === 'chat'
      || resolved.source === 'widget',
    );
    // Folder membership may infer a .code-workspace, but that does not make a
    // folder-only request use the file workspace's policy or storage: it keeps
    // the folder's own key.
    const workspaceKey = explicitWorkspace
      ? String(resolved.workspaceFile || resolved.workspaceId || '')
      : '';
    return {
      workspaceFile: workspaceKey,
      cwd: workspaceFolder || scopeFolderOf(resolved, (input) => resolveTodoHomeFromSettings(input, settings)),
      workspaceFolder,
      workspaceId: String(resolved.workspaceId || ''),
    };
  }
  const workspaceFolder = pick('workspaceFolder');
  return { workspaceFile: pick('workspaceFile'), cwd: workspaceFolder, workspaceFolder, workspaceId: '' };
}

/**
 * Policy key for the Settings panel. The panel names the workspace of its tab
 * (`workspaceFile` and/or `workspaceFolder`), so it edits the same policy the
 * agents of that tab read instead of the server's globally selected workspace.
 * An explicit file is honored only when it is a registered workspace; an
 * explicit folder alone is never combined with the global workspace file.
 *
 * @param {any} ctx
 * @param {import('express').Request} req
 * @returns {string}
 */
function policyKeyFor(ctx, req) {
  const settings = typeof ctx.loadSettings === 'function' ? ctx.loadSettings() : loadSettings();
  const scope = requestScope(ctx, req);
  let base = scope.workspaceFile || scope.cwd;
  if (scope.workspaceFile && findWorkspace(settings?.workspaces, scope.workspaceFile)) base = scope.workspaceFile;
  else if (scope.workspaceFolder) base = scope.workspaceFolder;
  return resolveBrowserPolicyKey(ctx.dataDir, base, settings);
}

/**
 * Human label for a policy key: the registry name of a workspace (never its
 * raw `cretli:ws:` id), or the folder name for a folder-only key.
 *
 * @param {Record<string, any>} settings
 * @param {string} key
 * @returns {string}
 */
function policyWorkspaceLabel(settings, key) {
  const entry = findWorkspace(settings?.workspaces, key);
  if (entry?.label) return entry.label;
  const base = (value) => String(value || '').split(/[\\/]/).filter(Boolean).pop() || '';
  if (entry?.kind === 'file') return base(entry.workspaceFile).replace(/\.code-workspace$/i, '');
  if (entry) return base(workspaceRouteFolderPaths(settings, entry.id)[0]);
  return base(key).replace(/\.code-workspace$/i, '');
}

/**
 * GET payload of the policy panel: the key being edited, its label and the
 * folders of this workspace with an override of their own.
 *
 * @param {any} ctx
 * @param {string} key
 */
function policyView(ctx, key) {
  const settings = typeof ctx.loadSettings === 'function' ? ctx.loadSettings() : loadSettings();
  return {
    workspaceKey: key,
    effectiveKey: key,
    workspaceLabel: policyWorkspaceLabel(settings, key),
    folderOverrides: findWorkspace(settings?.workspaces, key) ? listFolderOverrides(ctx.dataDir, key, settings) : [],
    policy: getWorkspacePolicy(ctx.dataDir, key),
  };
}

/**
 * @param {import('express').Request} req
 */
function requestModeInput(req) {
  return {
    mode: req.query?.mode ?? req.body?.mode,
    chatId: req.query?.chatId ?? req.body?.chatId,
  };
}

/**
 * @param {import('express').Response} res
 * @param {import('./guards.js').BrowserGuardDecision} decision
 */
function denyGuard(res, decision) {
  return res.status(403).json({
    ok: false,
    error: decision.reason,
    code: decision.code,
    planModeReadOnly: decision.code === 'plan-mode-readonly',
    mode: decision.mode,
  });
}

/**
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {any} err
 */
function sendError(req, res, err) {
  if (err instanceof BrowserError) {
    const body = { ok: false, error: redactText(err.message), code: err.code };
    if (typeof err.holder === 'string') body.holder = err.holder;
    return res.status(err.status).json(body);
  }
  const status = Number.isInteger(err?.status) ? err.status : 500;
  return res.status(status).json({
    ok: false,
    error: redactText(err?.message || 'Browser error'),
    code: err?.code || 'browser-error',
  });
}

/**
 * Rejects widget-embedded callers: Browser is a first-party, session-auth feature.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {boolean} true when the request was rejected
 */
function rejectWidgetOrForeignAuth(ctx, req, res) {
  if (req.widgetAccess) {
    res.status(403).json({ ok: false, error: 'Browser API is not available to widget tokens', code: 'widget-auth-forbidden' });
    return true;
  }
  const owner = requestOwnerSessionId(ctx, req);
  if (!owner) {
    res.status(401).json({ ok: false, error: 'Login required', code: 'auth-required' });
    return true;
  }
  return false;
}

/**
 * @param {{
 *   browserManager: import('./session-manager.js').BrowserSessionManager,
 *   isOwnerSessionActive?: typeof isBrowserOwnerSessionActive,
 *   navigationConsent?: ReturnType<typeof import('./navigation-consent.js').createNavigationConsentRegistry>|null,
 *   chromeAccess?: ReturnType<typeof import('./chrome-access.js').createChromeAccessRegistry>,
 *   ownerActive?: (owner: string) => boolean,
 *   dataDir: string,
 *   loadSettings?: () => object,
 *   getOwnerSessionId?: (req: import('express').Request) => string,
 *   getChromeExtLoopbackPort?: () => number | null,
 *   chromeExtUploadConsent?: ReturnType<typeof import('./chrome-ext-upload-consent.js').createChromeExtUploadConsent>,
 *   chromeExtPolicyConsent?: ReturnType<typeof import('./chrome-ext-policy-consent.js').createChromeExtPolicyConsent>,
 *   chromeExtLocalInstall?: ReturnType<typeof import('./chrome-ext-local-install.js').createChromeExtLocalInstall>,
 * }} ctx
 * @returns {void}
 */
export function registerBrowserRoutes(app, ctx) {
  // Policy, sessions, tabs and storage state are per workspace; server-wide routes stay scope-free.
  // Widget callers are rejected by the handlers themselves, so the middleware leaves them alone.
  if (typeof app?.use === 'function') {
    app.use(['/api/browser/policy', '/api/browser/sessions', '/api/browser/storage-state'], workspaceScopeMiddleware({
      loadSettings: () => (typeof ctx.loadSettings === 'function' ? ctx.loadSettings() : loadSettings()),
      skip: (req) => Boolean(req.widgetAccess) || (req.baseUrl === '/api/browser/storage-state' && req.path.startsWith('/all')),
    }));
  }
  const manager = ctx.browserManager;
  const access = ctx.chromeAccess || chromeAccess;
  const ownerActive = ctx.ownerActive || isBrowserOwnerSessionActive;

  // This capability comes from the authenticated login, never a body/query
  // flag: preview pages, agent sessions and MCP integrations stay restricted.
  const isManualRequest = (req) => !req.mcpIntegration && ownerActive(requestOwnerSessionId(ctx, req));
  const manualScope = (req) => ({
    ...requestScope(ctx, req),
    manualBrowsing: isManualRequest(req),
  });

  /**
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   * @param {string} action
   * @returns {Promise<boolean>} true when blocked
   */
  async function guard(req, res, action) {
    const decision = await evaluateBrowserActionGuardAsync({
      action, ...requestModeInput(req), source: isManualRequest(req) ? 'ui' : 'agent',
    });
    if (!decision.allowed) {
      denyGuard(res, decision);
      return true;
    }
    return false;
  }

  app.get('/api/browser/status', (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    const runtime = manager.getRuntimeStatus();
    return res.json({
      ok: true,
      runtime,
      limits: runtime.limits,
      namespace: 'browser_*',
      wsPath: '/ws-browser',
    });
  });

  app.get('/api/browser/health', async (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    // Read-only operator surface: `status` is a read action, so the guard can
    // never block it, but the same mode/plan decision path is applied.
    if (await guard(req, res, 'status')) return;
    return res.json({
      ok: true,
      health: manager.healthcheck(),
      metrics: manager.metricsSnapshot(),
    });
  });

  app.get('/api/browser/sessions', (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    const owner = requestOwnerSessionId(ctx, req);
    const scope = requestScope(ctx, req);
    // An empty workspace never lists another workspace's sessions.
    const sessions = manager.listSessions(owner, scope);
    // The external slot is global; report a holder outside this list so the
    // panel can explain a session limit with an empty list.
    const external = manager.describeExternalHolder?.(owner, scope) || null;
    return res.json({ ok: true, sessions, external });
  });

  app.post('/api/browser/external/release', async (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    if (await guard(req, res, 'close-session')) return;
    try {
      const result = await manager.releaseExternalSession({ reason: 'external-release' });
      return res.json({ ok: true, ...result });
    } catch (err) {
      return sendError(req, res, err);
    }
  });

  app.post('/api/browser/sessions', async (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    if (await guard(req, res, 'create-session')) return;
    try {
      const owner = requestOwnerSessionId(ctx, req);
      const scope = requestScope(ctx, req);
      if (!scope.workspaceFile && !scope.cwd) {
        return res.status(400).json({ ok: false, error: 'No workspace selected', code: 'no-workspace' });
      }
      const rawBrowserMode = req.body?.browserMode;
      const browserMode = rawBrowserMode === undefined || rawBrowserMode === null || rawBrowserMode === ''
        ? '' : String(rawBrowserMode);
      if (browserMode && !BROWSER_SESSION_MODES.includes(browserMode)) {
        return res.status(400).json({
          ok: false,
          code: 'invalid-browser-mode',
          error: "browserMode must be 'builtin' or 'external'",
        });
      }
      const session = await manager.createSession({
        ownerSessionId: owner,
        workspaceFile: scope.workspaceFile,
        workspaceFolder: scope.workspaceFolder,
        cwd: scope.cwd,
        chatId: req.body?.chatId,
        viewport: req.body?.viewport,
        // `browserMode` is the session mode; the body `mode` is the chat mode
        // read by the guard above and is never forwarded.
        ...(browserMode ? { browserMode } : {}),
        // HAR is opt-in per session; the per-workspace policy flag is read by
        // the manager, so `recordHar: false` changes nothing by default.
        recordHar: req.body?.recordHar === true,
      });
      return res.status(201).json({ ok: true, session, ...(session.warning ? { warning: session.warning } : {}) });
    } catch (err) {
      return sendError(req, res, err);
    }
  });

  app.get('/api/browser/sessions/:sessionId', (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    try {
      const owner = requestOwnerSessionId(ctx, req);
      const scope = requestScope(ctx, req);
      return res.json({ ok: true, session: manager.getSessionSummary(req.params.sessionId, owner, scope) });
    } catch (err) {
      return sendError(req, res, err);
    }
  });

  app.delete('/api/browser/sessions/:sessionId', async (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    if (await guard(req, res, 'close-session')) return;
    try {
      const owner = requestOwnerSessionId(ctx, req);
      const result = await manager.closeSession(req.params.sessionId, owner, {
        reason: 'api-close',
        scope: requestScope(ctx, req),
      });
      return res.json({ ok: true, ...result });
    } catch (err) {
      return sendError(req, res, err);
    }
  });

  app.post('/api/browser/sessions/:sessionId/bind', async (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    if (await guard(req, res, 'create-session')) return;
    try {
      const owner = requestOwnerSessionId(ctx, req);
      const session = manager.bindChat(
        req.params.sessionId,
        owner,
        { chatId: req.body?.chatId },
        requestScope(ctx, req),
      );
      return res.json({ ok: true, session });
    } catch (err) {
      return sendError(req, res, err);
    }
  });

  app.get('/api/browser/sessions/:sessionId/tabs', (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    try {
      const owner = requestOwnerSessionId(ctx, req);
      const tabs = manager.listTabs(req.params.sessionId, owner, requestScope(ctx, req));
      return res.json({ ok: true, tabs });
    } catch (err) {
      return sendError(req, res, err);
    }
  });

  app.post('/api/browser/sessions/:sessionId/tabs', async (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    if (await guard(req, res, 'create-tab')) return;
    try {
      const owner = requestOwnerSessionId(ctx, req);
      const tab = await manager.createTab(
        req.params.sessionId,
        owner,
        { url: req.body?.url, activate: req.body?.activate },
        { scope: manualScope(req) },
      );
      return res.status(201).json({ ok: true, tab });
    } catch (err) {
      return sendError(req, res, err);
    }
  });

  app.post('/api/browser/sessions/:sessionId/tabs/:tabId/select', async (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    if (await guard(req, res, 'select-tab')) return;
    try {
      const owner = requestOwnerSessionId(ctx, req);
      const tab = manager.selectTab(req.params.sessionId, req.params.tabId, owner, requestScope(ctx, req));
      return res.json({ ok: true, tab });
    } catch (err) {
      return sendError(req, res, err);
    }
  });

  app.delete('/api/browser/sessions/:sessionId/tabs/:tabId', async (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    if (await guard(req, res, 'close-tab')) return;
    try {
      const owner = requestOwnerSessionId(ctx, req);
      const result = await manager.closeTab(req.params.sessionId, req.params.tabId, owner, requestScope(ctx, req));
      return res.json({ ok: true, ...result });
    } catch (err) {
      return sendError(req, res, err);
    }
  });

  app.post('/api/browser/sessions/:sessionId/tabs/:tabId/navigate', async (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    if (await guard(req, res, 'navigate')) return;
    try {
      const owner = requestOwnerSessionId(ctx, req);
      const state = await manager.navigate(
        req.params.sessionId,
        req.params.tabId,
        req.body?.url,
        owner,
        manualScope(req),
      );
      return res.json({ ok: true, state });
    } catch (err) {
      return sendError(req, res, err);
    }
  });

  for (const action of ['back', 'forward', 'reload']) {
    app.post(`/api/browser/sessions/:sessionId/tabs/:tabId/${action}`, async (req, res) => {
      if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
      if (await guard(req, res, action)) return;
      try {
        const owner = requestOwnerSessionId(ctx, req);
        const state = await manager.historyAction(req.params.sessionId, req.params.tabId, owner, /** @type {any} */ (action), manualScope(req));
        return res.json({ ok: true, state });
      } catch (err) {
        return sendError(req, res, err);
      }
    });
  }

  app.get('/api/browser/sessions/:sessionId/tabs/:tabId/state', async (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    try {
      const owner = requestOwnerSessionId(ctx, req);
      const state = await manager.getState(req.params.sessionId, req.params.tabId, owner, requestScope(ctx, req));
      return res.json({ ok: true, state });
    } catch (err) {
      return sendError(req, res, err);
    }
  });

  app.get('/api/browser/sessions/:sessionId/tabs/:tabId/screenshot', async (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    try {
      const owner = requestOwnerSessionId(ctx, req);
      const frame = await manager.screenshot(req.params.sessionId, req.params.tabId, owner, {
        quality: req.query?.quality,
        // Manual refresh hint. It never removes the cap: the manager still
        // enforces its per-tab interval (REST and WS share the same limits), so
        // a public caller cannot stream frames.
        force: req.query?.force === '1' || req.query?.force === 'true',
        ...requestScope(ctx, req),
      });
      return res.json({ ok: true, frame });
    } catch (err) {
      return sendError(req, res, err);
    }
  });

  app.get('/api/browser/sessions/:sessionId/tabs/:tabId/dom', async (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    try {
      const owner = requestOwnerSessionId(ctx, req);
      const dom = await manager.getDom(req.params.sessionId, req.params.tabId, owner, {
        ...requestScope(ctx, req),
        maxBytes: req.query?.maxBytes,
      });
      return res.json({ ok: true, channel: 'dom', dom });
    } catch (err) {
      return sendError(req, res, err);
    }
  });

  app.post('/api/browser/sessions/:sessionId/tabs/:tabId/input', async (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    if (await guard(req, res, 'input')) return;
    try {
      const owner = requestOwnerSessionId(ctx, req);
      const result = await manager.dispatchInput(
        req.params.sessionId,
        req.params.tabId,
        owner,
        req.body?.event || req.body || {},
        manualScope(req),
      );
      return res.json({ ok: true, result });
    } catch (err) {
      return sendError(req, res, err);
    }
  });

  app.get('/api/browser/sessions/:sessionId/tabs/:tabId/console', (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    try {
      const owner = requestOwnerSessionId(ctx, req);
      const payload = manager.pullConsole(req.params.sessionId, req.params.tabId, owner, {
        since: req.query?.since,
        limit: req.query?.limit,
      }, requestScope(ctx, req));
      return res.json({ ok: true, channel: 'console', ...payload });
    } catch (err) {
      return sendError(req, res, err);
    }
  });

  app.get('/api/browser/sessions/:sessionId/tabs/:tabId/network', (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    try {
      const owner = requestOwnerSessionId(ctx, req);
      const payload = manager.pullNetwork(req.params.sessionId, req.params.tabId, owner, {
        since: req.query?.since,
        limit: req.query?.limit,
      }, requestScope(ctx, req));
      return res.json({ ok: true, channel: 'network', ...payload });
    } catch (err) {
      return sendError(req, res, err);
    }
  });

  // Global requests are visible even when the originating chat has no UI socket.
  app.get('/api/browser/requests', async (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    if (!ownerActive(requestOwnerSessionId(ctx, req))) return res.status(403).json({ ok: false, code: 'human-session-required' });
    try {
      // Chrome access prompts and navigation prompts share one list with different row shapes.
      /** @type {Record<string, any>[]} */
      const prompts = access.list();
      for (const chatId of ctx.navigationConsent?.pendingChatIds?.() || []) {
        prompts.push(...ctx.navigationConsent.list(chatId).map((prompt) => ({ ...prompt, kind: 'navigation' })));
      }
      const chats = new Map();
      await Promise.all([...new Set(prompts.map((prompt) => prompt.chatId))]
        .map(async (id) => { chats.set(id, await getChatByIdAsync(id)); }));
      // Operator requests have no chat: they are shown under the operator actor, never under a chat's name.
      return res.json({ ok: true, prompts: prompts.filter((prompt) => prompt.actor === 'operator' || chats.get(prompt.chatId))
        .map((prompt) => ({ ...prompt, chatTitle: chats.get(prompt.chatId)?.title || '' })) });
    } catch (error) {
      return sendError(req, res, error);
    }
  });

  // Grant management is human-only (CSRF is enforced by requireAuth for every mutating method).
  const humanOwner = (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return '';
    const owner = requestOwnerSessionId(ctx, req);
    if (!ownerActive(owner)) { res.status(403).json({ ok: false, code: 'human-session-required' }); return ''; }
    return owner;
  };
  const accessStatus = (result) => (result.ok ? 200 : result.code === 'not-found' ? 404 : result.code === 'persist-failed' ? 500 : 400);

  app.get('/api/browser/access/grants', (req, res) => {
    const owner = humanOwner(req, res);
    if (!owner) return;
    const { killed } = access.killState?.() || { killed: false };
    return res.json({ ok: true, killed, persistentAvailable: access.persistentAvailable?.(owner) === true,
      grants: access.listGrants?.() || [],
      audit: access.listAudit?.(Number(req.query?.limit) || 100) || [] });
  });

  app.post('/api/browser/access/grants', (req, res) => {
    const owner = humanOwner(req, res);
    if (!owner) return;
    const scope = String(req.body?.scope || 'global');
    if (scope !== 'global') return res.status(400).json({ ok: false, code: 'invalid-scope' });
    const duration = String(req.body?.duration || 'until-revoked');
    const actor = req.body?.actor === 'operator' ? 'operator' : 'chat';
    const result = access.grantGlobal?.(owner, { duration, actor }) || { ok: false, code: 'unsupported' };
    return res.status(accessStatus(result)).json(result);
  });

  app.post('/api/browser/access/revoke-all', (req, res) => {
    const owner = humanOwner(req, res);
    if (!owner) return;
    const result = access.revokeAll('human');
    return res.status(accessStatus(result)).json(result);
  });

  app.post('/api/browser/access/kill', (req, res) => {
    const owner = humanOwner(req, res);
    if (!owner) return;
    if (typeof req.body?.killed !== 'boolean') return res.status(400).json({ ok: false, code: 'invalid-kill' });
    const result = access.setKilled(req.body.killed, 'human');
    return res.status(accessStatus(result)).json(result);
  });

  app.delete('/api/browser/access/grants/:id', (req, res) => {
    const owner = humanOwner(req, res);
    if (!owner) return;
    const result = access.revokeGrant(req.params.id, 'human');
    return res.status(accessStatus(result)).json(result);
  });

  app.post('/api/browser/access/:id', (req, res) => {
    const owner = humanOwner(req, res);
    if (!owner) return;
    const result = access.resolve(req.params.id, String(req.body?.decision || ''), String(req.body?.chatId || ''), owner,
      { scope: String(req.body?.scope || ''), duration: String(req.body?.duration || '') });
    return res.status(accessStatus(result)).json(result);
  });

  // Navigation consent: prompts an agent's out-of-allowlist navigation parks on. Each chat prompt is
  // also a `consent` widget in that chat's history; the global browser dialog keeps its own frame.
  if (ctx.navigationConsent) getConsentWidgetBridge().attach('browser_nav', ctx.navigationConsent);
  app.get('/api/browser/consent', (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    const chatId = String(req.query?.chatId || '').trim();
    if (!chatId) return res.status(400).json({ ok: false, error: 'chatId required', code: 'invalid-chat' });
    return res.json({ ok: true, prompts: ctx.navigationConsent?.list(chatId) || [] });
  });

  const replyNavigationConsent = (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    if (!ctx.navigationConsent) return res.status(404).json({ ok: false, error: 'Consent unavailable', code: 'not-found' });
    const chatId = String(req.body?.chatId || '').trim();
    if (!chatId) return res.status(400).json({ ok: false, error: 'chatId required', code: 'invalid-chat' });
    const decision = String(req.body?.decision || '');
    if (decision === 'shared' && !(ctx.isOwnerSessionActive || isBrowserOwnerSessionActive)(requestOwnerSessionId(ctx, req))) {
      return res.status(403).json({ ok: false, code: 'human-required' });
    }
    const result = ctx.navigationConsent.resolve(req.params.id, decision, {
      chatId, approveShared: (host) => approveSite(ctx, host),
    });
    if (result.ok) return res.json({ ok: true, origin: result.origin });
    const status = result.code === 'not-found' ? 404 : result.code === 'persist-failed' ? 500 : 400;
    return res.status(status).json({ ok: false, error: result.code, code: result.code });
  };
  app.post('/api/browser/consent/:id', replyNavigationConsent);
  // Only chats with a pending prompt can yield a card: checking the workspace of every chat (realpath per row) on
  // each decision refresh was a main-thread hot spot with ~10k chats.
  registerDecisionGateSource(ctx.navigationConsent || ctx, async (workspaceFolder) => {
    const promptChatIds = ctx.navigationConsent?.pendingChatIds?.();
    if (!promptChatIds?.size) return [];
    return (await peekChatsAsync())
      .filter((chat) => promptChatIds.has(chat.id) && isChatInWorkspace(chat, workspaceFolder))
      .flatMap((chat) => (ctx.navigationConsent?.list(chat.id) || []).map((prompt) => ({
        kind: 'browser_consent', key: `browser:${prompt.chatId}:${prompt.id}`,
        subject: { chatId: prompt.chatId, consentId: prompt.id, updatedAt: String(prompt.createdAt) },
        title: prompt.scope === 'self' ? 'Allow Browser to open the Cretli UI?' : 'Allow browser navigation?',
        summary: prompt.origin,
        options: prompt.scope === 'self'
          ? [
            { id: 'once', label: 'Allow for this chat', effect: 'Let this chat\'s Browser session open Cretli\'s own UI until it closes' },
            { id: 'allow', label: 'Always allow in this workspace', effect: 'Turn on "Allow Browser to open Cretli\'s own origin (debug)" for the workspace' },
            { id: 'deny', label: 'Reject', effect: 'Deny navigation' },
          ]
          : [
            { id: 'once', label: 'Allow once', effect: 'Allow this origin for the browser session' },
            { id: 'allow', label: 'Always allow', effect: 'Add this origin to the workspace allowlist' },
            ...(prompt.canShare ? [{ id: 'shared', label: 'Allow in both browsers', effect: 'Approve the exact HTTPS host in all projects with the Cretli extension enabled' }] : []),
            { id: 'deny', label: 'Reject', effect: 'Deny navigation' },
          ],
        resolve: (decision, request) => invokeDecisionRoute(replyNavigationConsent, request, { id: prompt.id }, { chatId: prompt.chatId, decision }),
      })));
  });

  app.get('/api/browser/policy', (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    const key = policyKeyFor(ctx, req);
    return res.json({ ok: true, ...policyView(ctx, key) });
  });

  app.delete('/api/browser/policy/folder-override', async (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    if (await guard(req, res, 'policy-write')) return;
    try {
      const key = policyKeyFor(ctx, req);
      // `workspaceFolder` stays the panel's tab scope; the folder to delete has its own parameter.
      const folder = String(req.query?.overrideFolder || req.body?.overrideFolder || '').trim();
      const settings = typeof ctx.loadSettings === 'function' ? ctx.loadSettings() : loadSettings();
      const overrides = key && folder ? listFolderOverrides(ctx.dataDir, key, settings) : [];
      if (!overrides.includes(path.resolve(folder || '.'))) {
        return res.status(404).json({ ok: false, error: 'No folder override', code: 'no-folder-override' });
      }
      removeFolderPolicy(ctx.dataDir, folder);
      return res.json({ ok: true, ...policyView(ctx, key) });
    } catch (err) {
      return sendError(req, res, err);
    }
  });

  app.put('/api/browser/policy', async (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    if (await guard(req, res, 'policy-write')) return;
    try {
      const key = policyKeyFor(ctx, req);
      if (!key) return res.status(400).json({ ok: false, error: 'No workspace selected', code: 'no-workspace' });
      const patch = req.body?.policy || req.body || {};
      // A single row edit must preserve grants made by chat cards since the panel opened.
      if (patch.siteChange) {
        const { action, origin } = patch.siteChange;
        const normalized = normalizeOrigin(origin);
        if (!normalized || !['add', 'remove'].includes(action)) {
          return res.status(400).json({ ok: false, code: 'invalid-site' });
        }
        const origins = new Set(getWorkspacePolicy(ctx.dataDir, key).allowedOrigins);
        if (action === 'add') origins.add(normalized);
        else origins.delete(normalized);
        patch.allowedOrigins = [...origins];
      }
      // Normalize origins eagerly so a stored policy can never contain garbage.
      if (Array.isArray(patch.allowedOrigins)) {
        patch.allowedOrigins = patch.allowedOrigins.map(normalizeOrigin).filter(Boolean);
      }
      if (patch.desktopAllowedApps !== undefined) patch.desktopAllowedApps = normalizeDesktopApps(patch.desktopAllowedApps);
      const policy = setWorkspacePolicy(ctx.dataDir, key, patch);
      if (policy?.allowCretliChromeExtension === true) {
        // Switching it on in Settings answers the chat cards of this workspace.
        const settings = loadSettings();
        (ctx.chromeExtPolicyConsent || getChromeExtPolicyConsent()).settleByWorkspace(
          (workspaceKey) => resolveBrowserPolicyKey(ctx.dataDir, workspaceKey, settings) === key);
      }
      // Switching the desktop flag off ends a running agent consent and drops its pending cards.
      if (patch.desktopBlocked !== undefined || patch.allowDesktopControl !== undefined || patch.desktopAllowedApps !== undefined) {
        try { void getDesktopAgent().policyChanged(); } catch { /* Best-effort; the next command re-checks the flag. */ }
      }
      return res.json({ ok: true, ...policyView(ctx, key), policy });
    } catch (err) {
      return sendError(req, res, err);
    }
  });

  /** Public view of the external Chrome (CDP) endpoint configuration. */
  const runtimeConfigView = () => {
    const config = resolveBrowserCdpConfig(process.env, loadSettings());
    return {
      source: config.source,
      envLocked: config.envLocked,
      cdpUrl: config.envLocked ? config.url : config.settingsUrl,
      cdpAllowlist: config.envLocked ? config.allowlist : config.settingsAllowlist,
      nativeNetwork: config.nativeNetwork,
      calmPaceMode: config.calmPaceMode,
      maxSessions: config.maxSessions,
      maxSessionsLimit: EXTERNAL_CDP_MAX_SESSIONS_LIMIT,
      defaultMode: config.defaultMode,
      settingsDefaultMode: config.settingsDefaultMode,
      defaultModeLocked: config.defaultModeLocked,
    };
  };

  app.get('/api/browser/runtime-config', (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    return res.json({ ok: true, config: runtimeConfigView(), runtime: manager.getRuntimeStatus() });
  });

  // Saves the external Chrome endpoint from Settings and swaps the driver in
  // place, so no server restart is needed. An env pin always wins, and the swap
  // is refused while a Browser session is alive (its browser was opened by the
  // current driver and must be closed by it).
  app.put('/api/browser/runtime-config', async (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    if (await guard(req, res, 'policy-write')) return;
    try {
      const current = resolveBrowserCdpConfig(process.env, loadSettings());
      const calmPaceMode = typeof req.body?.calmPaceMode === 'boolean' ? req.body.calmPaceMode : current.calmPaceMode;
      const nativeNetwork = typeof req.body?.nativeNetwork === 'boolean' ? req.body.nativeNetwork : current.nativeNetwork;
      // Lowering the cap never closes live sessions; it only gates new ones.
      const maxSessions = req.body?.maxSessions !== undefined
        ? normalizeExternalMaxSessions(req.body.maxSessions)
        : current.maxSessions;
      // The endpoint fields are ignored while .env pins them; the network mode
      // is a Settings-only switch and can always change.
      const cdpUrl = current.envLocked ? current.settingsUrl
        : (typeof req.body?.cdpUrl === 'string' ? req.body.cdpUrl.trim() : current.settingsUrl);
      const cdpAllowlist = current.envLocked ? current.settingsAllowlist
        : (req.body?.cdpAllowlist !== undefined ? normalizeCdpAllowlist(req.body.cdpAllowlist) : current.settingsAllowlist);
      const endpointChanged = cdpUrl !== current.settingsUrl || cdpAllowlist !== current.settingsAllowlist;
      // Default session mode: an env pin wins; an invalid value is rejected.
      let nextDefaultMode = current.settingsDefaultMode;
      if (!current.defaultModeLocked && req.body?.defaultMode !== undefined) {
        const raw = req.body.defaultMode;
        const normalized = raw === '' || raw === null ? '' : normalizeBrowserDefaultMode(raw);
        if (raw !== '' && raw !== null && !normalized) {
          return res.status(400).json({ ok: false, code: 'invalid-browser-mode', error: "defaultMode must be 'builtin', 'external' or 'auto'" });
        }
        nextDefaultMode = normalized;
      }
      // Only external sessions hold the external driver's browser; built-in
      // sessions are unaffected by an endpoint change.
      const externalSessionsAlive = [...(manager.sessions?.values?.() || [])].some((session) => session.mode === 'external');
      if (endpointChanged && (externalSessionsAlive || manager.externalSessionReserved)) {
        return res.status(409).json({ ok: false, code: 'sessions-active', error: 'Close the open Browser sessions before switching the browser runtime.' });
      }
      if (endpointChanged && cdpUrl) {
        try {
          await resolveCdpEndpoint(cdpUrl, { allowlist: cdpAllowlist });
        } catch (err) {
          return res.status(400).json({ ok: false, code: 'cdp-unreachable', error: redactText(err?.message || String(err)) });
        }
      }
      const settings = loadSettings();
      if (cdpUrl) settings.browserCdpUrl = cdpUrl;
      else delete settings.browserCdpUrl;
      if (cdpAllowlist) settings.browserCdpAllowlist = cdpAllowlist;
      else delete settings.browserCdpAllowlist;
      if (nativeNetwork) settings.browserCdpNativeNetwork = true;
      else delete settings.browserCdpNativeNetwork;
      if (calmPaceMode) settings.browserCalmPaceMode = true;
      else delete settings.browserCalmPaceMode;
      if (maxSessions !== EXTERNAL_CDP_MAX_SESSIONS_DEFAULT) settings.browserCdpMaxSessions = maxSessions;
      else delete settings.browserCdpMaxSessions;
      if (nextDefaultMode) settings.browserDefaultMode = nextDefaultMode;
      else delete settings.browserDefaultMode;
      delete settings.browserHumanMode;
      saveSettings(settings);
      manager.calmPaceMode = calmPaceMode;
      manager.externalMaxSessions = maxSessions;
      // Read per request by the route handler, so it applies to open sessions too.
      manager.externalNativeNetwork = nativeNetwork;
      if (endpointChanged || (resolveBrowserCdpConfig(process.env, settings).url && !manager.externalConfigured)) {
        // Saving an unchanged endpoint also retries failed startup discovery.
        // Swap only the external driver; the built-in one is not re-detected.
        const next = await detectExternalRuntime({ env: buildBrowserRuntimeEnv(process.env, settings) });
        manager.setExternalDriver(next);
      }
      manager.setDefaultMode(resolveBrowserCdpConfig(process.env, settings).explicitDefaultMode || null);
      return res.json({ ok: true, config: runtimeConfigView(), runtime: manager.getRuntimeStatus() });
    } catch (err) {
      return sendError(req, res, err);
    }
  });

  app.get('/api/browser/storage-state', async (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    if (await guard(req, res, 'storage-state-read')) return;
    const scope = requestScope(ctx, req);
    const key = scope.workspaceFile || scope.cwd;
    return res.json({ ok: true, workspaceKey: key, storageState: manager.getStorageStateStatus(key) });
  });

  app.put('/api/browser/storage-state/consent', async (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    if (await guard(req, res, 'storage-state-write')) return;
    try {
      const scope = requestScope(ctx, req);
      const key = scope.workspaceFile || scope.cwd;
      if (!key) return res.status(400).json({ ok: false, error: 'No workspace selected', code: 'no-workspace' });
      const result = setConsent(ctx.dataDir, key, req.body?.consent === true);
      return res.json({ ok: true, ...result });
    } catch (err) {
      return sendError(req, res, err);
    }
  });

  app.delete('/api/browser/storage-state', async (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    if (await guard(req, res, 'storage-state-write')) return;
    try {
      const scope = requestScope(ctx, req);
      const key = scope.workspaceFile || scope.cwd;
      if (!key) return res.status(400).json({ ok: false, error: 'No workspace selected', code: 'no-workspace' });
      const keepConsent = req.query?.keepConsent === '1' || req.body?.keepConsent === true;
      const result = clearWorkspaceStorageState(ctx.dataDir, key, { keepConsent });
      return res.json({ ok: true, ...result });
    } catch (err) {
      return sendError(req, res, err);
    }
  });

  app.delete('/api/browser/storage-state/all', async (req, res) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return;
    if (await guard(req, res, 'storage-state-write')) return;
    try {
      const result = clearAllStorageState(ctx.dataDir);
      return res.json({ ok: true, ...result });
    } catch (err) {
      return sendError(req, res, err);
    }
  });
  registerChromeExtRoutes(app, ctx);
}

function approveSite(ctx, domain, interact = false) {
  const store = ctx.chromeExtStore || getChromeExtStore();
  store.approveDomain(INSTANCE_OWNER_ID, domain, { interact });
  (ctx.chromeExtBridge || cretliExtensionBridge).pushDomains(INSTANCE_OWNER_ID);
  ctx.navigationConsent?.settleShared?.(domain);
  (ctx.chromeExtDomainConsent || getChromeExtDomainConsent()).settleByDomain(
    INSTANCE_OWNER_ID, domain, interact ? 'interact' : 'allow');
}

function registerChromeExtRoutes(app, ctx) {
  const bridge = () => ctx.chromeExtBridge || cretliExtensionBridge;
  const store = () => ctx.chromeExtStore || getChromeExtStore();
  const domainConsent = () => ctx.chromeExtDomainConsent || getChromeExtDomainConsent();
  const policyConsent = () => ctx.chromeExtPolicyConsent || getChromeExtPolicyConsent();
  const uploadConsent = () => ctx.chromeExtUploadConsent || getChromeExtUploadConsent();
  const base = '/api/browser/chrome-ext';
  const owner = async (req, res, { mutating = false } = {}) => {
    if (rejectWidgetOrForeignAuth(ctx, req, res)) return '';
    const sessionId = requestOwnerSessionId(ctx, req);
    const isActive = ctx.isOwnerSessionActive || isBrowserOwnerSessionActive;
    if (mutating && !isActive(sessionId)) {
      res.status(403).json({ ok: false, error: 'An interactive login is required', code: 'human-required' });
      return '';
    }
    return INSTANCE_OWNER_ID;
  };
  const loopbackWsPort = () => {
    const port = typeof ctx.getChromeExtLoopbackPort === 'function' ? ctx.getChromeExtLoopbackPort() : null;
    return Number.isInteger(port) && port > 0 ? port : null;
  };
  const view = (id) => ({ ...bridge().status(id), domains: store().listDomains(id), loopbackWsPort: loopbackWsPort() });
  app.get(`${base}/status`, async (req, res) => {
    const id = await owner(req, res);
    if (id) res.json({ ok: true, ...view(id) });
  });
  app.post(`${base}/pairing/approve`, async (req, res) => {
    const id = await owner(req, res, { mutating: true });
    if (!id) return;
    const ticket = req.body?.ticket;
    if (typeof ticket !== 'string' || !/^[a-f0-9]{48}$/.test(ticket)
      || !bridge().approvePhonePairing(id, ticket)) {
      return res.status(410).json({ ok: false, code: 'invalid-qr' });
    }
    res.json({ ok: true });
  });
  app.post(`${base}/pairing`, async (req, res) => {
    const id = await owner(req, res, { mutating: true });
    if (id) res.json({ ok: true, ...store().createPairingCode(id) });
  });
  app.delete(`${base}/install`, async (req, res) => {
    const id = await owner(req, res, { mutating: true });
    if (id) res.json({ ok: true, removed: bridge().revoke(id), ...view(id) });
  });
  app.get(`${base}/domains`, async (req, res) => {
    const id = await owner(req, res);
    if (id) res.json({ ok: true, ...store().listDomains(id) });
  });
  app.post(`${base}/domains`, async (req, res) => {
    const id = await owner(req, res, { mutating: true });
    if (!id) return;
    const domain = consentHost(req.body?.domain);
    if (!domain) return res.status(400).json({ ok: false, error: 'Invalid domain', code: 'invalid-domain' });
    const interact = req.body?.interact === true;
    approveSite(ctx, domain, interact);
    return res.json({ ok: true, ...store().listDomains(id) });
  });
  // Never authorize an agent-supplied local service or trust a request Host header.
  const isCretli = (entry) => !!entry?.selfUrl && ctx.browserManager.targetsSelfOrigin?.(entry.domain) === true;
  app.post(`${base}/domain-consents/:id/connect`, async (req, res) => {
    const id = await owner(req, res, { mutating: true });
    if (!id) return;
    const entry = domainConsent().get(req.params.id);
    if (!isCretli(entry) || entry.ownerId !== id || entry.chatId !== req.body?.chatId || entry.expiresAt <= Date.now()) {
      return res.status(403).json({ ok: false, error: 'invalid-self-consent' });
    }
    if (!bridge().requestSelfAccess(id, entry.domain)) return res.status(409).json({ ok: false, error: 'chrome-unavailable' });
    res.json({ ok: true });
  });
  app.get(`${base}/domain-consents/:id`, async (req, res) => {
    const id = await owner(req, res);
    if (!id) return;
    const entry = domainConsent().get(req.params.id);
    if (!entry?.selfUrl || entry.ownerId !== id || entry.chatId !== req.query.chatId) {
      return res.status(404).json({ ok: false, error: 'consent-not-found' });
    }
    let access = bridge().selfAccess(id, entry.domain);
    if (['available', 'confirm'].includes(access) && !isCretli(entry)) access = 'setup';
    res.set('Cache-Control', 'no-store').json({ ok: true, access });
  });
  app.post(`${base}/domain-consents/:id`, async (req, res) => {
    const id = await owner(req, res, { mutating: true });
    if (!id) return;
    const result = domainConsent().resolve(req.params.id, req.body?.decision, {
      chatId: typeof req.body?.chatId === 'string' ? req.body.chatId.trim() : '',
      selfAccess: (ownerId, origin) => bridge().selfAccess(ownerId, origin),
      pushDomains: (ownerId) => bridge().pushDomains(ownerId),
    });
    if (!result.ok) return res.status(result.status || 400).json({ ok: false, error: result.error });
    if (result.decision !== 'deny') ctx.navigationConsent?.settleShared?.(result.domain);
    return res.json({ ok: true, ...result, ...store().listDomains(id) });
  });
  // Install folder the server keeps in sync with the published extension (auto-update).
  const localInstallView = () => {
    const raw = String(loadSettings()[CHROME_EXT_INSTALL_DIR_SETTING] || '');
    return { ok: true, installDir: raw, ...(ctx.chromeExtLocalInstall?.status() || { configured: false }) };
  };
  app.get(`${base}/local-install`, async (req, res) => {
    if (await owner(req, res)) res.json(localInstallView());
  });
  app.put(`${base}/local-install`, async (req, res) => {
    if (!(await owner(req, res, { mutating: true }))) return;
    const raw = typeof req.body?.dir === 'string' ? req.body.dir.trim() : '';
    if (raw && !resolveLocalInstallDir(raw)) {
      return res.status(400).json({ ok: false, error: 'Use an absolute folder path, e.g. C:\\Users\\me\\Cretli\\cretli-chrome', code: 'invalid-dir' });
    }
    const settings = loadSettings();
    saveSettings(/** @type {any} */ ({ ...settings, [CHROME_EXT_INSTALL_DIR_SETTING]: raw }));
    const sync = raw && ctx.chromeExtLocalInstall ? ctx.chromeExtLocalInstall.sync({ force: true }) : null;
    return res.json({ ...localInstallView(), sync });
  });
  app.post(`${base}/local-install/sync`, async (req, res) => {
    if (!(await owner(req, res, { mutating: true }))) return;
    if (!ctx.chromeExtLocalInstall) return res.status(404).json({ ok: false, error: 'Unavailable', code: 'not-found' });
    return res.json({ ...localInstallView(), sync: ctx.chromeExtLocalInstall.sync({ force: true }) });
  });
  app.post(`${base}/policy-consents/:id`, async (req, res) => {
    const id = await owner(req, res, { mutating: true });
    if (!id) return;
    const result = policyConsent().resolve(req.params.id, req.body?.decision, {
      chatId: typeof req.body?.chatId === 'string' ? req.body.chatId.trim() : '',
    });
    if (!result.ok) return res.status(result.status || 400).json({ ok: false, error: result.error });
    return res.json({ ok: true, ...result });
  });
  app.post(`${base}/upload-consents/:id`, async (req, res) => {
    const id = await owner(req, res, { mutating: true });
    if (!id) return;
    const result = uploadConsent().resolve(req.params.id, req.body?.decision, {
      chatId: typeof req.body?.chatId === 'string' ? req.body.chatId.trim() : '',
    });
    if (!result.ok) return res.status(result.status || 400).json({ ok: false, error: result.error });
    return res.json({ ok: true, ...result });
  });
  app.put(`${base}/domains/interact`, async (req, res) => {
    const id = await owner(req, res, { mutating: true });
    if (!id) return;
    const domain = consentHost(req.body?.domain);
    if (!domain) return res.status(400).json({ ok: false, error: 'Invalid domain', code: 'invalid-domain' });
    if (typeof req.body?.interact !== 'boolean') {
      return res.status(400).json({ ok: false, error: 'interact (boolean) required', code: 'invalid-body' });
    }
    store().setDomainInteract(id, domain, req.body.interact);
    if (req.body.interact) ctx.navigationConsent?.settleShared?.(domain);
    bridge().pushDomains(id);
    return res.json({ ok: true, ...store().listDomains(id) });
  });
  app.delete(`${base}/domains`, async (req, res) => {
    const id = await owner(req, res, { mutating: true });
    if (!id) return;
    const targetDomain = req.query?.domain ?? req.body?.domain;
    const removed = store().removeDomain(id, targetDomain);
    bridge().pushDomains(id);
    domainConsent().settleByDomain(id, String(targetDomain || ''), 'deny');
    return res.json({ ok: true, removed, ...store().listDomains(id) });
  });
  app.get(`${base}/audit`, async (req, res) => {
    const id = await owner(req, res);
    if (id) res.json({ ok: true, entries: store().readAudit(id, Number(req.query?.limit)) });
  });
  app.put(`${base}/diagnostics`, async (req, res) => {
    if (!verifyCsrfToken(req)) return res.status(403).json({ ok: false, code: 'csrf-required' });
    const id = await owner(req, res, { mutating: true });
    if (!id) return;
    if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ ok: false, code: 'invalid-body' });
    bridge().setDiagnosticsEnabled(id, req.body.enabled);
    return res.json({ ok: true, ...view(id) });
  });
  app.put(`${base}/kill`, async (req, res) => {
    const id = await owner(req, res, { mutating: true });
    if (!id) return;
    if (typeof req.body?.killed !== 'boolean') return res.status(400).json({ ok: false, error: 'killed (boolean) required', code: 'invalid-body' });
    bridge().setKilled(id, req.body.killed);
    return res.json({ ok: true, ...view(id) });
  });
}
