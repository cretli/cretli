/**
 * Shared `tools/call` gate of custom widget packages (`custom:<id>`) and registry app widgets
 * (`app`, view `embed`) (docs/chat-widgets.md, "Tools from widgets"; docs/mcp-apps.md, "Threat
 * model"). MCP Apps Views (`mcp-app`) keep their own path (their server's tools, UI allowlist).
 *
 * Only builtin Cretli tools are reachable; tools of external MCP servers are not. Every call is
 * decided again from the current state, nothing is cached between calls:
 *
 * Package (`custom:<id>`), bound to the package hash of its sandbox session:
 * 1. the session's package consent `{ kind: 'custom', subject, hash }` must still be granted;
 * 2. the tool must be listed in `permissions.tools` of the APPROVED snapshot's manifest (the
 *    working directory is never read here);
 * 3. the builtin definition must exist; `readOnly: true` runs in read-only mode;
 * 4. a mutating tool is refused (`plan_mode_denied`) unless the chat's CURRENT mode, read from the
 *    chat record on every call, is `agent`: consent and chat mode are independent conditions, so
 *    Plan and Ask refuse a consented tool and no trust card is opened for it;
 * 5. a mutating tool additionally needs the per-widget tools consent
 *    `{ kind: 'custom', subject: '<subject> tools', hash }` (same hash): without it the call is
 *    refused with `consent_required` and a trust card opens in the chat. Only the human answers
 *    that card (lib/chat-widgets/security/consent-routes.js); the widget can never grant it.
 *
 * App (`app` embed): the consent covers permissions, not code (the app's live process serves it):
 * 1. the current `widget` entry is read from `.cretli/apps.json` on every call;
 * 2. the tool must be in `widget.permissions.tools` AND be `readOnly: true` (mutating tools are
 *    refused whatever the consent, v1);
 * 3. the consent `{ kind: 'app', subject: 'widget <workspace> <appId>', hash: SHA-256 of the
 *    canonical JSON of { port, path, permissions } }` must be granted; otherwise
 *    `consent_required` and a card that names the app, its tools and warns that the app's own
 *    backend can carry the data out of Cretli. Any change of the entry is a new hash.
 */

import { createHash } from 'node:crypto';
import { canonicalJson } from '../security/consent.js';
import { WIDGET_FORBIDDEN_TOOLS, customWidgetIdOf } from './package.js';

/**
 * @typedef {{ name: string, readOnly: boolean, inputSchema?: Record<string, any> }} BuiltinToolInfo
 * @typedef {{ ok: true, tool: BuiltinToolInfo, mode: 'plan' | 'agent' }
 *   | { ok: false, httpStatus: number, code: string, tool?: BuiltinToolInfo | null, consentId?: string, stale?: boolean }} GateDecision
 */

/**
 * Consent hash of an app widget entry: only what decides reach and rights.
 * @param {Record<string, any> | null | undefined} widget
 */
export function appWidgetConsentHash(widget) {
  const tools = Array.isArray(widget?.permissions?.tools) ? [...widget.permissions.tools].map(String).sort() : [];
  return createHash('sha256').update(canonicalJson({
    port: Number.isInteger(widget?.port) ? widget?.port : null,
    path: typeof widget?.path === 'string' ? widget.path : '/',
    permissions: { tools },
  })).digest('hex');
}

/**
 * @param {string} workspaceDir
 * @param {string} appId
 */
export const appWidgetConsentSubject = (workspaceDir, appId) => `widget ${workspaceDir} ${appId}`;

/** @param {string} packageSubject */
export const customToolsConsentSubject = (packageSubject) => `${packageSubject} tools`;

/**
 * @param {{
 *   consents: {
 *     check: (key: { kind: string, subject: string, hash: string }, chatId?: string) => { status: string, stale: boolean },
 *     request: (input: Record<string, any>) => { ok: boolean, id?: string, code?: string },
 *   },
 *   lookupTool: (name: string) => BuiltinToolInfo | null,
 *   getChatMode: (chatId: string) => Promise<string> | string,
 *   readApprovedManifest: (input: { packageHash: string, id: string }) => { tools: string[], title: string } | null,
 *   loadAppWidget: (item: Record<string, any>) => Promise<{ ok: true, workspaceDir: string, appId: string, title: string, widget: Record<string, any> } | { ok: false, code: string, httpStatus?: number }>,
 * }} deps
 */
export function createWidgetToolGate(deps) {
  if (typeof deps?.getChatMode !== 'function') throw new TypeError('Widget tool gate needs getChatMode (the chat mode is never assumed)');
  /**
   * @param {string} name
   * @returns {BuiltinToolInfo | null}
   */
  function builtin(name) {
    if (WIDGET_FORBIDDEN_TOOLS.includes(name)) return null;
    try { return deps.lookupTool(name) || null; } catch { return null; }
  }

  /**
   * Opens (or reuses) the trust card and answers `consent_required`.
   * @param {{ chatId: string, widgetId: string, key: { kind: string, subject: string, hash: string }, details: Record<string, any>, stale: boolean, tool: BuiltinToolInfo | null }} input
   * @returns {GateDecision}
   */
  function askConsent({ chatId, widgetId, key, details, stale, tool }) {
    const prompt = deps.consents.request({ chatId, widgetId, key, details, stale });
    if (!prompt.ok) return { ok: false, httpStatus: 429, code: String(prompt.code || 'consent_unavailable'), tool };
    return { ok: false, httpStatus: 403, code: 'consent_required', consentId: String(prompt.id || ''), stale, tool };
  }

  /**
   * @param {{ item: Record<string, any>, session: { data?: Record<string, any> } | null, name: string }} input
   * @returns {Promise<GateDecision>}
   */
  async function decide({ item, session, name }) {
    const chatId = String(item?.chatId || '');
    const widgetId = String(item?.id || '');
    const data = session?.data || {};
    const type = String(item?.type || '');

    const packageId = customWidgetIdOf(type);
    if (packageId) {
      if (data.kind !== 'custom' || data.packageId !== packageId || typeof data.packageHash !== 'string' || typeof data.subject !== 'string' || typeof data.consentHash !== 'string') {
        return { ok: false, httpStatus: 403, code: 'widget_token_invalid', tool: null };
      }
      const packageKey = { kind: 'custom', subject: data.subject, hash: data.consentHash };
      if (deps.consents.check(packageKey, chatId).status !== 'granted') return { ok: false, httpStatus: 403, code: 'widget_consent_invalid', tool: null };
      const manifest = deps.readApprovedManifest({ packageHash: data.packageHash, id: packageId });
      if (!manifest) return { ok: false, httpStatus: 409, code: 'widget_snapshot_unavailable', tool: null };
      if (!manifest.tools.includes(name)) return { ok: false, httpStatus: 403, code: 'tool_not_permitted', tool: null };
      const tool = builtin(name);
      if (!tool) return { ok: false, httpStatus: 404, code: 'tool_not_found', tool: null };
      if (tool.readOnly === true) return { ok: true, tool, mode: 'plan' };
      let chatMode = '';
      try { chatMode = String(await deps.getChatMode(chatId) || '').trim().toLowerCase(); } catch { chatMode = ''; }
      if (chatMode !== 'agent') return { ok: false, httpStatus: 403, code: 'plan_mode_denied', tool };
      const toolsKey = { kind: 'custom', subject: customToolsConsentSubject(data.subject), hash: data.consentHash };
      const decision = deps.consents.check(toolsKey, chatId);
      if (decision.status === 'granted') return { ok: true, tool, mode: 'agent' };
      if (decision.status === 'denied') return { ok: false, httpStatus: 403, code: 'tool_consent_denied', tool };
      const mutating = manifest.tools.filter((entry) => builtin(entry)?.readOnly !== true);
      return askConsent({
        chatId, widgetId, key: toolsKey, stale: decision.stale, tool,
        details: { label: manifest.title || packageId, resourceUri: type, tools: mutating, notice: 'mutating_tools' },
      });
    }

    if (type === 'app') {
      if (data.kind !== 'app') return { ok: false, httpStatus: 403, code: 'widget_token_invalid', tool: null };
      const loaded = await deps.loadAppWidget(item);
      if (loaded.ok === false) return { ok: false, httpStatus: loaded.httpStatus || 409, code: loaded.code, tool: null };
      const tools = Array.isArray(loaded.widget?.permissions?.tools) ? loaded.widget.permissions.tools.map(String) : [];
      if (!tools.includes(name)) return { ok: false, httpStatus: 403, code: 'tool_not_permitted', tool: null };
      const tool = builtin(name);
      if (!tool) return { ok: false, httpStatus: 404, code: 'tool_not_found', tool: null };
      // v1: an app backend could carry anything out, so it never gets a mutating tool.
      if (tool.readOnly !== true) return { ok: false, httpStatus: 403, code: 'tool_mutating_forbidden', tool };
      const key = { kind: 'app', subject: appWidgetConsentSubject(loaded.workspaceDir, loaded.appId), hash: appWidgetConsentHash(loaded.widget) };
      const decision = deps.consents.check(key, chatId);
      if (decision.status === 'granted') return { ok: true, tool, mode: 'plan' };
      if (decision.status === 'denied') return { ok: false, httpStatus: 403, code: 'consent_denied', tool };
      return askConsent({
        chatId, widgetId, key, stale: decision.stale, tool,
        details: { label: loaded.title || loaded.appId, resourceUri: `app ${loaded.appId}`, tools: tools.filter((entry) => builtin(entry)?.readOnly === true), notice: 'app_backend' },
      });
    }

    return { ok: false, httpStatus: 409, code: 'widget_has_no_server_tools', tool: null };
  }

  return Object.freeze({ decide });
}
