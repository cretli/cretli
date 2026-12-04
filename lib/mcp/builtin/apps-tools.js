/**
 * Builtin Cretli MCP tools for apps and ports: `app_*`, `port_*` and `net_env`.
 *
 * They are thin adapters over the stage 2 apps service (lib/apps) and the stage 3
 * port exposure service (lib/port-exposure); policy, hard blocks and ownership
 * live in those services, so an agent gets the same answers as the UI:
 * - `app_start` / `app_stop` act only on apps from `.cretli/apps.json`; there is
 *   deliberately no tool that ends a foreign process;
 * - `port_expose` owns the exposure as `chat:<id>`; with policy `ask` it parks on
 *   a chat consent card (lib/port-exposure/expose-consent.js);
 * - `port_close` is authorized by the service per chat, so only own exposures close.
 *
 * An external MCP client in operator mode has no calling chat. The host marks its session
 * (`operatorBrowser`, `sessionId: external:<clientId>`), never the tool arguments; it then owns
 * `operator:<clientId>` and its consent card is shown in the Apps panel (plus a notification)
 * instead of a chat, with the same policy, TTL and one-shot grant.
 */

import { getAppsService } from '../../apps/runtime.js';
import {
  getExposeConsentRegistry,
  getNetEnvReport,
  getPortExposureService,
} from '../../port-exposure/runtime.js';
import { loadPortExposurePolicy } from '../../port-exposure/policy.js';
import { lanProfileCommand } from '../../net-env/issues.js';
import { EXPOSE_CONSENT_TIMEOUT_MS, OPERATOR_CONSENT_PREFIX } from '../../port-exposure/expose-consent.js';
import { listExternalMcpClients } from '../mcp-external-clients.js';
import { MCP_APPS_TOOL_NAMES as N } from '../mcp-tool-names.js';
import { mcpToolResult } from './result.js';
import { CretliMcpToolError, MCP_BUILTIN_ERROR_CODES } from './errors.js';

const isLoopback = (addr) => /^127\./.test(addr) || addr === '::1' || addr === '[::1]';

/**
 * Overridable collaborators (tests). Defaults are the process-wide runtimes.
 * @type {{
 *   apps: () => any, exposure: () => any, consent: () => any,
 *   report: (opts?: { refresh?: boolean }) => Promise<any>, policy: () => any,
 *   operatorLabel: (clientId: string) => string,
 * }}
 */
const defaultDeps = {
  apps: () => getAppsService(),
  exposure: () => getPortExposureService(),
  consent: () => getExposeConsentRegistry(),
  report: (opts) => getNetEnvReport(opts),
  policy: () => loadPortExposurePolicy(),
  operatorLabel: (clientId) => {
    try { return listExternalMcpClients().find((c) => c.id === clientId)?.name || ''; } catch { return ''; }
  },
};
let deps = { ...defaultDeps };

/** @param {Partial<typeof defaultDeps> | null} [overrides] */
export function setAppsToolsDeps(overrides) {
  deps = { ...defaultDeps, ...(overrides || {}) };
}

const REFUSAL_HINTS = Object.freeze({
  'expose-denied-policy': 'The policy never lets agents expose ports. Ask the user to change it in Settings -> Network.',
  'expose-denied-user': 'The user declined this exposure. Do not retry unless they ask.',
  'expose-consent-timeout': 'The user did not answer in time. Tell the user and retry only if they ask.',
  'consent-limit': 'This chat already has the maximum number of open exposure cards. Wait for the user to answer them.',
  'port-denylisted': 'This port is on the exposure denylist and can never be exposed.',
  'port-out-of-range': 'This port is outside the allowed range. Use port_status to read the range.',
  'already-exposed': 'Another live exposure owns this port. If it already gives a LAN URL (port_status), share that URL; otherwise ask the user to close it in Settings -> Network, then retry.',
  'port-loopback-only':'The application listens only on 127.0.0.1. Change its bind address (for example 0.0.0.0) and restart it, then retry.',
  'port-reserved-windows': 'Windows reserved this port, so a LAN link on it can never work. Restart the application on the suggested port (suggestedPort) and expose that one; do not retry this port.',
});

/** What to do when the rule exists but the LAN address refuses connections. */
const LAN_UNREACHABLE_HINT = 'Do not give the user this link. Close the exposure with port_close, restart the application on another port and expose that one;'
  + ' net_env shows the Windows forwarding rules (netsh portproxy) and the helper state. Restarting the Windows IP Helper service (iphlpsvc) rarely helps.';

/** What to do when the LAN interface sits on a Public Windows network. */
const LAN_PROFILE_PUBLIC_HINT = 'Do not give the user this link yet: the Windows network of the LAN address is Public and its firewall'
  + ' blocks LAN devices (Cretli rules cover Private and Domain only). Ask the user to switch that network to Private'
  + ' (Settings -> Network & internet -> the network -> Network profile type), or to run lanFixCommand in an elevated PowerShell'
  + ' if it is a trusted network. The exposure itself is fine; call port_status again afterwards.';

/**
 * @param {number} status
 * @param {string} code
 * @param {string} message
 * @param {Record<string, any>} [extra]
 */
function refusal(status, code, message, extra = {}) {
  const hint = REFUSAL_HINTS[code] || '';
  const text = `${code}: ${message}${hint && !message.includes(hint) ? ` ${hint}` : ''}`;
  return mcpToolResult(text, { ok: false, error: code, status, message, ...(hint ? { hint } : {}), ...extra }, true);
}

/** Maps a failed service result to a refusal, keeping its machine code. */
function fromService(result) {
  const { status, error, message, ...rest } = result;
  return refusal(status || 500, error || 'internal-error', message || 'Request failed.', rest);
}

/**
 * @param {any} service
 * @param {string} name
 */
function requireService(service, name) {
  if (!service) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.HARNESS_UNAVAILABLE, `The ${name} service is not running in this process.`);
  }
  return service;
}

/** Apps belong to the chat's workspace, not to whichever one the UI has open. */
const chatScope = (ctx) => {
  const dir = String(ctx?.workspaceFolder || ctx?.session?.workspaceFolder || '').trim();
  return dir ? { dir } : {};
};

const EXTERNAL_SESSION_PREFIX = 'external:';

/**
 * Who owns an exposure made by this call: the calling chat, or an external MCP operator session.
 * Operator identity comes from the host-built session only (see mcp-external-routes.js).
 * @param {Record<string, any>} session
 * @returns {{ owner: string, consentKey: string, actor: any, operator: boolean, clientId?: string } | null}
 */
function resolveCaller(session) {
  const chatId = String(session?.chatId || '').trim();
  if (chatId) return { owner: `chat:${chatId}`, consentKey: chatId, actor: { kind: 'agent', chatId }, operator: false };
  const sessionId = String(session?.sessionId || '');
  if (session?.operatorBrowser !== true || !sessionId.startsWith(EXTERNAL_SESSION_PREFIX)) return null;
  const clientId = sessionId.slice(EXTERNAL_SESSION_PREFIX.length).trim();
  if (!/^[^\s:]+$/.test(clientId)) return null;
  return {
    owner: `operator:${clientId}`, consentKey: `${OPERATOR_CONSENT_PREFIX}${clientId}`,
    actor: { kind: 'mcp-operator', clientId }, operator: true, clientId,
  };
}

/** @param {Record<string, any>} session */
function requireCaller(session) {
  const caller = resolveCaller(session);
  if (!caller) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'This tool needs a calling chat (it owns the exposure).');
  }
  return caller;
}

/** @param {unknown} value @param {string} field */
function requirePort(value, field = 'port') {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, `${field} must be an integer between 1 and 65535.`);
  }
  return port;
}

/** @param {unknown} value */
function requireAppId(value) {
  const id = String(value || '').trim();
  if (!id) throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'id is required (an app id from app_list).');
  return id;
}

/** @param {any} entry @param {string} owner the caller's owner label (`chat:<id>` / `operator:<id>`) or '' */
function describeEntry(entry, owner) {
  if (!entry) return null;
  const left = entry.expiresAt ? Date.parse(entry.expiresAt) - Date.now() : NaN;
  return {
    state: entry.state,
    owner: entry.owner,
    ownedByCaller: Boolean(owner) && entry.owner === owner,
    expiresAt: entry.expiresAt || null,
    ...(Number.isFinite(left) ? { expiresInMinutes: Math.max(0, Math.round(left / 60000)) } : {}),
    ...(entry.reachability ? { reachability: entry.reachability } : {}),
    reason: entry.reason || '',
    ...(entry.commands?.length ? { commands: entry.commands } : {}),
    ...(entry.lastError ? { lastError: entry.lastError } : {}),
  };
}

/**
 * URLs for a port given the report and the ledger entry. LAN is null with a reason when it is not
 * reachable. `foreign` is a forwarding rule made outside Cretli: it reaches the LAN all the same.
 */
function buildUrls(port, listeners, entry, report, foreign = null) {
  const localUrl = `http://127.0.0.1:${port}`;
  const lanHost = report?.cretli?.lanHost || null;
  const reachable = entry?.state === 'active'
    || (foreign && listeners.length > 0)
    || (listeners.length > 0 && listeners.some((l) => !isLoopback(l.address)) && report?.platform !== 'wsl2');
  if (!lanHost) return { localUrl, lanUrl: null, lanReason: 'lan-host-unknown' };
  if (!reachable) return { localUrl, lanUrl: null, lanReason: entry ? `exposure-${entry.state}` : 'not-exposed' };
  // A Public Windows network is outside the firewall rule's profiles: every LAN device is refused,
  // although a probe from this machine (and the rule list) looks fine.
  if (report?.platform === 'wsl2' && report.lanProfile?.category === 'Public') {
    return { localUrl, lanUrl: null, lanReason: 'lan-profile-public', lanHint: LAN_PROFILE_PUBLIC_HINT, lanFixCommand: lanProfileCommand(report.lanProfile.interfaceAlias) };
  }
  // The rule is written but a probe of the LAN address was refused: the link would not work.
  if (entry?.state === 'active' && entry.reachability?.state === 'unreachable') {
    return { localUrl, lanUrl: null, lanReason: 'lan-unreachable', lanHint: LAN_UNREACHABLE_HINT };
  }
  return { localUrl, lanUrl: `http://${lanHost}:${port}`, lanReason: null };
}

/** Registry app id for a port registered by port_expose, unique within the workspace. */
function exposedAppId(port, apps) {
  const taken = new Set(apps.map((a) => a.id));
  const base = `port-${port}`;
  if (!taken.has(base)) return base;
  for (let i = 2; i < 100; i += 1) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
  return '';
}

/**
 * Records an exposed port in the chat workspace's app registry, so the Apps panel shows it with
 * its LAN link. The process was started outside Cretli, so the entry is `start.external`: Cretli
 * observes it without a restart and never stops it. An app that already declares the port is left
 * as it is. Registry trouble never fails the exposure itself; it is reported next to it.
 *
 * @param {any} appsService
 * @param {{ dir?: string }} scope
 * @param {{ port: number, reason: string, bind: string, note: string, command?: string }} input
 * @returns {{ action: 'added' | 'existing' | 'skipped', appId?: string, reason?: string, errors?: string[] }}
 */
function registerExposedApp(appsService, scope, input) {
  if (!appsService || !scope.dir) return { action: 'skipped', reason: 'no-workspace' };
  const listed = appsService.list(scope);
  if (!listed.ok) return { action: 'skipped', reason: listed.error || 'apps-file-invalid', ...(listed.errors ? { errors: listed.errors } : {}) };
  const owner = listed.apps.find((a) => a.ports.some((p) => p.port === input.port));
  if (owner) return { action: 'existing', appId: owner.id };
  const id = exposedAppId(input.port, listed.apps);
  if (!id) return { action: 'skipped', reason: 'no-free-id' };
  const name = input.reason.replace(/\s+/g, ' ').trim().slice(0, 80) || `Port ${input.port}`;
  // The process name seen now lets app_status flag a different process on this port later.
  const command = String(input.command || '').trim();
  const expectCommand = /^[^\s/\\]{1,64}$/.test(command) ? command : undefined;
  const added = appsService.add({
    id, name, start: { external: true }, ports: [{ port: input.port, bind: input.bind, ...(expectCommand ? { expectCommand } : {}) }], exposure: 'lan', notes: input.note,
  }, scope);
  if (!added.ok) return { action: 'skipped', reason: added.error || 'invalid-apps', ...(added.errors ? { errors: added.errors } : {}) };
  return { action: 'added', appId: id };
}

const portSchema = { type: 'integer', minimum: 1, maximum: 65535, description: 'TCP port.' };

/** @type {Array<Record<string, any>>} */
export const APPS_MCP_TOOLS = [
  {
    name: N.appList,
    readOnly: true,
    description: 'List the apps defined in the workspace registry (.cretli/apps.json): id, name, start command, ports and exposure. Use app_status for live state.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async handler(_args, ctx) {
      const result = requireService(deps.apps(), 'apps').list(chatScope(ctx));
      if (!result.ok) return fromService(result);
      return mcpToolResult(`${result.apps.length} app(s) in the registry.`, { ok: true, exists: result.exists, apps: result.apps });
    },
  },
  {
    name: N.appStatus,
    readOnly: true,
    description: 'Live state of registry apps: running or stopped, declared ports with listener and health, and unregistered listeners (orphans, read-only). Optional id narrows to one app.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'App id from app_list.' },
        refresh: { type: 'boolean', description: 'Take a fresh listener snapshot first.' },
      },
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const report = await requireService(deps.apps(), 'apps').status({ refresh: args?.refresh === true, ...chatScope(ctx) });
      if (!report.ok) return fromService(report);
      const id = String(args?.id || '').trim();
      const apps = id ? report.apps.filter((a) => a.id === id) : report.apps;
      if (id && !apps.length) return refusal(404, 'app-not-found', `No app "${id}" in .cretli/apps.json.`);
      const unexpected = apps.flatMap((a) => (a.ports || [])
        .filter((p) => (p.warnings || []).includes('unexpected-listener'))
        .map((p) => `${a.id}:${p.port} is served by "${p.listener?.command || '?'}", expected "${p.expectCommand || '?'}"`));
      const text = `${apps.length} app(s).${unexpected.length ? ` Unexpected process: ${unexpected.join('; ')}.` : ''}`;
      return mcpToolResult(text, { ok: true, valid: report.valid, errors: report.errors, apps, orphans: id ? [] : report.orphans });
    },
  },
  {
    name: N.appStart,
    readOnly: false,
    description: 'Start a registry app through its configured task or command (a Cretli task run). Refuses when a declared port is already used by another process.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'App id from app_list.' } },
      required: ['id'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const result = await requireService(deps.apps(), 'apps').start(requireAppId(args?.id), chatScope(ctx));
      if (!result.ok) return fromService(result);
      return mcpToolResult(`App started (run ${result.runId}).`, { ok: true, runId: result.runId, pid: result.pid, conflictCheck: result.conflictCheck });
    },
  },
  {
    name: N.appStop,
    readOnly: false,
    description: 'Stop a registry app that Cretli started (its own task run). It never ends a foreign process, and it closes the app\'s port exposures.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'App id from app_list.' } },
      required: ['id'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const result = await requireService(deps.apps(), 'apps').stop(requireAppId(args?.id), chatScope(ctx));
      if (!result.ok) return fromService(result);
      return mcpToolResult('App stopped.', { ok: true, runId: result.runId, pid: result.pid });
    },
  },
  {
    name: N.portStatus,
    readOnly: true,
    description: 'Truth about one port before you give the user a link: is something listening, on which bind, is it exposed to the LAN (and by whom), the local and LAN URL, and the block code if it cannot be exposed. Call this before quoting a LAN URL.',
    inputSchema: { type: 'object', properties: { port: portSchema }, required: ['port'], additionalProperties: false },
    async handler(args, { session }) {
      const port = requirePort(args?.port);
      const callerOwner = resolveCaller(session)?.owner || '';
      const svc = requireService(deps.exposure(), 'port exposure');
      const [report, blocked, listing] = await Promise.all([
        deps.report({ refresh: true }).catch(() => null),
        svc.precheck(port),
        svc.list(),
      ]);
      const listeners = (report?.listeners || []).filter((l) => l.port === port);
      let entry = (listing.exposures || []).find((e) => e.port === port) || null;
      // Before a link is quoted, check it again: a rule can stop working after it was created.
      if (entry?.state === 'active' && typeof svc.checkReachability === 'function') {
        entry = (await svc.checkReachability(port).catch(() => null)) || entry;
      }
      const foreign = (listing.foreign || []).find((r) => r.port === port) || null;
      const urls = buildUrls(port, listeners, entry, report, foreign);
      const policy = deps.policy();
      const structured = {
        ok: true,
        port,
        listening: listeners.length > 0,
        binds: [...new Set(listeners.map((l) => l.address))],
        loopbackOnly: listeners.length > 0 && listeners.every((l) => isLoopback(l.address)),
        exposure: describeEntry(entry, callerOwner),
        exposedOutsideCretli: Boolean(foreign),
        ...urls,
        blockCode: blocked?.error || null,
        blockMessage: blocked?.message || null,
        policy: { agentMode: policy.agentMode, range: policy.range },
      };
      const where = urls.lanUrl ? `LAN ${urls.lanUrl}` : `no LAN URL (${urls.lanReason})`;
      const expiry = structured.exposure?.expiresInMinutes !== undefined ? `, exposure expires in ${structured.exposure.expiresInMinutes} min` : '';
      const hint = urls.lanHint ? ` ${urls.lanHint}` : '';
      return mcpToolResult(`Port ${port}: ${structured.listening ? 'listening' : 'not listening'}, ${where}${expiry}${structured.blockCode ? `, blocked: ${structured.blockCode}` : ''}.${hint}`, structured);
    },
  },
  {
    name: N.portExpose,
    readOnly: false,
    description: 'Expose a listening port to the LAN for a limited time, owned by this chat (an external operator session owns it as operator:<client>). Depending on policy it is allowed, refused, or the user is asked on a card in this chat (for an external operator: in the Cretli Apps panel). On "consent-pending" wait for the user to answer, then call it again. Check port_status first.',
    inputSchema: {
      type: 'object',
      properties: {
        port: portSchema,
        ttl_ms: { type: 'integer', minimum: 60000, description: 'Lifetime in ms; clamped to the policy maximum.' },
        reason: { type: 'string', maxLength: 300, description: 'Why the user needs this port in the LAN. Also the app name in the Apps panel.' },
        register_app: { type: 'boolean', description: 'Default true: record the port as an app (.cretli/apps.json, start.external) in this chat\'s workspace so the Apps panel shows it with its LAN link. A port an app already declares is left as it is.' },
      },
      required: ['port'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const { session } = ctx;
      const port = requirePort(args?.port);
      const caller = requireCaller(session);
      const svc = requireService(deps.exposure(), 'port exposure');
      const policy = deps.policy();
      if (policy.agentMode === 'never') {
        return refusal(403, 'expose-denied-policy', 'Policy does not let agents expose ports.');
      }
      // Hard blocks come first so the user is never asked about a port that can never be exposed.
      const blocked = await svc.precheck(port);
      if (blocked) return fromService(blocked);
      const ttlMs = args?.ttl_ms === undefined ? undefined : Number(args.ttl_ms);
      const reason = String(args?.reason || '').slice(0, 300);
      if (policy.agentMode === 'ask') {
        // After an approval the server may already have exposed the port for this chat
        // (runtime.js createUnclaimedGrantHandler); report it instead of asking again.
        const listing = await Promise.resolve(svc.list?.()).catch(() => null);
        const own = (listing?.exposures || []).find((e) => e.port === port && e.owner === caller.owner
          && e.state === 'active' && (!e.expiresAt || Date.parse(e.expiresAt) > Date.now()));
        if (own) {
          const report = await deps.report().catch(() => null);
          const urls = buildUrls(port, [], own, report);
          const minutes = describeEntry(own, caller.owner)?.expiresInMinutes;
          return mcpToolResult(
            `Port ${port} is already exposed by this chat${urls.lanUrl ? `: ${urls.lanUrl}` : ` (no LAN URL: ${urls.lanReason})`}.${minutes !== undefined ? ` It expires in ${minutes} min.` : ''}`,
            { ok: true, port, exposure: describeEntry(own, caller.owner), ...urls, commands: [] },
          );
        }
        const label = caller.operator ? (deps.operatorLabel(caller.clientId) || caller.clientId) : '';
        const outcome = await deps.consent().request({ chatId: caller.consentKey, port, ttlMs, reason, label });
        const where = caller.operator ? 'in the Cretli Apps panel' : 'in this chat';
        if (outcome === 'deny') return refusal(403, 'expose-denied-user', `The user declined exposing port ${port}.`);
        if (outcome === 'timeout') return refusal(408, 'expose-consent-timeout', `The user did not answer within ${Math.round(EXPOSE_CONSENT_TIMEOUT_MS / 60000)} minutes.`);
        if (outcome === 'limit') return refusal(429, 'consent-limit', `Too many exposure cards are waiting ${where}.`);
        if (outcome === 'pending') {
          return refusal(409, 'consent-pending', `Waiting for the user to answer the card ${where}. Call port_expose for port ${port} again after they decide.`, { retry: true });
        }
      }
      const result = await svc.expose({ port, ttlMs, reason }, caller.actor, { consented: policy.agentMode === 'ask' });
      if (!result.ok) return fromService(result);
      const report = await deps.report().catch(() => null);
      const urls = buildUrls(port, [], result.entry, report);
      const manual = result.entry.state !== 'active';
      let registry = null;
      if (args?.register_app !== false) {
        const listener = (report?.listeners || []).find((l) => l.port === port && !isLoopback(l.address)) || null;
        const bind = listener?.address || '*';
        try {
          registry = registerExposedApp(deps.apps(), chatScope(ctx), {
            port, reason, bind: String(bind).replace(/^\[|\]$/g, ''), command: listener?.command || '',
            note: `Registered by port_expose (${caller.owner}) on ${new Date().toISOString().slice(0, 10)}. Started outside Cretli: Cretli observes it and never stops it.`,
          });
        } catch (err) {
          registry = { action: 'skipped', reason: String(/** @type {any} */ (err)?.message || err) };
        }
      }
      const registryText = registry?.action === 'added' ? ` Registered as app "${registry.appId}" in the Apps panel.` : '';
      const took = result.superseded ? ` Replaced a stale exposure (${result.superseded.state}, owner ${result.superseded.owner}).` : '';
      // A helper failure is not a request for manual work: name the cause and the way out.
      const pendingText = result.entry.lastError
        ? `Port ${port} exposure recorded but not active yet (${result.entry.state}): the network helper failed with ${result.entry.lastError}.`
          + ` Next: fix that cause (net_env shows the helper state), then call port_expose for port ${port} again; until then the user can run the listed commands.`
        : `Port ${port} exposure recorded but not active yet (${result.entry.state}); the user must run the listed commands.`;
      const minutes = describeEntry(result.entry, caller.owner)?.expiresInMinutes;
      const expiryText = minutes !== undefined ? ` It expires in ${minutes} min; after that the link stops working.` : '';
      const activeText = urls.lanReason === 'lan-profile-public'
        ? `Port ${port} rule was written, but LAN devices cannot reach it yet. ${LAN_PROFILE_PUBLIC_HINT}${expiryText}`
        : urls.lanReason === 'lan-unreachable'
        ? `Port ${port} rule was written, but the LAN address refuses connections (${result.entry.reachability?.error || 'probe failed'}). ${LAN_UNREACHABLE_HINT}${expiryText}`
        : `Port ${port} exposed${urls.lanUrl ? `: ${urls.lanUrl}` : ''}.${expiryText}`;
      return mcpToolResult(
        (manual ? pendingText : activeText) + took + registryText,
        {
          ok: true, port, exposure: describeEntry(result.entry, caller.owner), ...urls, commands: result.commands || [],
          ...(registry ? { app: registry } : {}),
          ...(result.superseded ? { superseded: result.superseded } : {}),
        },
      );
    },
  },
  {
    name: N.portClose,
    readOnly: false,
    description: 'Close a port exposure that this chat (or this external operator session) created. Exposures owned by the user, an app or another chat are refused.',
    inputSchema: { type: 'object', properties: { port: portSchema }, required: ['port'], additionalProperties: false },
    async handler(args, { session }) {
      const port = requirePort(args?.port);
      const { actor } = requireCaller(session);
      const result = await requireService(deps.exposure(), 'port exposure').close(port, actor);
      if (!result.ok) return fromService(result);
      return mcpToolResult(`Port ${port} ${result.closeState === 'closed' ? 'closed' : 'close requested (manual step pending)'}.`, {
        ok: true, port, closeState: result.closeState, commands: result.commands || [],
      });
    },
  },
  {
    name: N.netEnv,
    readOnly: true,
    description: 'Short network environment summary: platform, WSL networking mode, LAN host, bind address, helper state, listener count and detected issues.',
    inputSchema: { type: 'object', properties: { refresh: { type: 'boolean' } }, additionalProperties: false },
    async handler(args) {
      const report = await deps.report({ refresh: args?.refresh === true });
      const summary = {
        ok: true,
        platform: report.platform,
        networkingMode: report.networkingMode,
        lanHost: report.cretli?.lanHost || null,
        bind: report.cretli?.bind || null,
        lanExposed: Boolean(report.cretli?.lanExposed),
        wslAddresses: report.wslAddresses || [],
        helper: report.helper ? { state: report.helper.state, installed: report.helper.installed } : null,
        listenerCount: (report.listeners || []).length,
        portproxyRules: (report.portproxy || []).length,
        issues: report.issues || [],
        partial: Boolean(report.partial),
      };
      return mcpToolResult(`${summary.platform}${summary.networkingMode ? `/${summary.networkingMode}` : ''}, ${summary.listenerCount} listener(s), ${summary.issues.length} issue(s).`, summary);
    },
  },
];
