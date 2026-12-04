/**
 * Process-wide wiring of the port exposure service: ledger, policy from server
 * settings, the stage-1 report as backend/listener source, the app-stop hook and
 * the periodic TTL + reconcile job. On WSL2 the Windows helper (cretli-netd) is
 * reached through netd-client.js; when it is missing or fails, WSL backends fall
 * back to `manual`. `setPortExposureExecutor` overrides it (tests).
 */

import { execFile } from 'node:child_process';
import os from 'node:os';
import { getDefaultNetdClient, isWslHost } from './netd-client.js';
import { createPortExposureService } from './service.js';
import { createExposureLedger } from './ledger.js';
import { createLanProber } from './lan-probe.js';
import { loadPortExposurePolicy, normalizePortExposurePolicy } from './policy.js';
import { loadSettings, saveSettings } from '../persist/settings.js';
import { compareInstalledScripts } from './helper-installer.js';
import { createNetEnvService } from '../net-env/index.js';
import { isLanExposed } from '../auth.js';
import { resolveBindHost } from '../bind-host.js';
import { getLanHost } from '../lan-host.js';
import { onAppStopped } from '../apps/runtime.js';
import { listChatListUpdateClients, sendChatListClientMessage, broadcastPortExposeConsentChanged } from '../chat-list-updates.js';
import { onChatArchived } from '../persist/chats-persist.js';
import { createExposeConsentRegistry, isOperatorConsentKey, OPERATOR_CONSENT_PREFIX } from './expose-consent.js';
import { publishNotification } from '../notifications/notification-store.ts';
import { getConsentWidgetBridge } from '../chat-widgets/types/consent.js';

const DEFAULT_RECONCILE_INTERVAL_MS = 30_000;
const MIN_RECONCILE_INTERVAL_MS = 5_000;

/** @type {ReturnType<typeof createPortExposureService> | null} */
let service = null;
/** @type {any} */
let helperExecutor = null;
let unsubscribeAppStop = null;
let unsubscribeChatArchived = null;
/** @type {ReturnType<typeof createExposeConsentRegistry> | null} */
let consent = null;
/** @type {ReturnType<typeof createNetEnvService> | null} */
let netEnvService = null;

/** Overrides the Windows helper executor (tests); by default WSL2 hosts use the cretli-netd client. */
export function setPortExposureExecutor(executor) {
  helperExecutor = executor || null;
}

function run(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 1500, windowsHide: true }, (error, stdout) => resolve(error ? null : String(stdout)));
  });
}

/** Linux-side executor: only detects an active firewall so a command can be suggested. */
const linuxDetector = {
  async detectFirewall() {
    const ufw = await run('ufw', ['status']);
    if (ufw && /Status:\s*active/i.test(ufw)) return 'ufw';
    const fw = await run('firewall-cmd', ['--state']);
    if (fw && /running/i.test(fw)) return 'firewalld';
    return null;
  },
};

export function broadcastPortExposureEvent(event) {
  const message = JSON.stringify(event);
  for (const [ws] of listChatListUpdateClients()) sendChatListClientMessage(ws, message);
}

/** @param {Partial<Parameters<typeof createPortExposureService>[0]>} [overrides] */
export function configurePortExposureRuntime(overrides = {}) {
  const wsl = isWslHost(process.platform, os.release());
  const netEnv = createNetEnvService({ getHost: getLanHost, getBind: resolveBindHost, getLanExposed: isLanExposed,
    getHelper: async () => {
      const status = await getDefaultNetdClient().status();
      // Only an installed helper has scripts to compare; the protocol `version` never changes.
      if (!status.installed) return status;
      const scripts = compareInstalledScripts();
      return { ...status, scriptsCurrent: scripts.current, outdatedScripts: scripts.outdated };
    } });
  netEnvService = netEnv;
  service = createPortExposureService({
    ledger: createExposureLedger(),
    getPolicy: loadPortExposurePolicy,
    getReport: (opts) => netEnv.getReport(opts),
    // An explicit override wins; on WSL2 the cretli-netd client applies the rules (any failure falls
    // back to `manual` inside the backends); elsewhere the Linux detector serves the `linux` backend.
    get executor() { return helperExecutor || (wsl ? getDefaultNetdClient().executor : linuxDetector); },
    broadcast: broadcastPortExposureEvent,
    // A close that keeps failing may leave a rule open past its TTL: tell the user once per streak.
    notify: (event) => {
      if (event.kind !== 'close-stuck') return;
      void Promise.resolve(publishNotification({
        category: 'system', severity: 'important',
        title: `Port ${event.port} may still be open to the LAN`,
        body: `Cretli failed to remove its rule ${event.failures} times in a row (${event.error}) and keeps retrying with a growing delay.`
          + ' Check the Windows helper in Settings -> Connection -> Network, or close the exposure there.',
        actionUrl: '/?panel=settings&tab=connection-network',
        fingerprint: `port-close-stuck:${event.port}:${event.since}`,
      })).catch(() => {});
    },
    // Only WSL backends are probed (service.js); elsewhere a local connect proves nothing.
    ...(wsl ? { probeLan: createLanProber({ getHost: getLanHost }) } : {}),
    ...overrides,
  });
  unsubscribeAppStop?.();
  unsubscribeAppStop = onAppStopped((appId) => { void service?.closeForApp(appId).catch(() => {}); });
  // Archiving a chat denies its consent cards and closes the exposures it owns.
  unsubscribeChatArchived?.();
  unsubscribeChatArchived = onChatArchived((chatId) => {
    getExposeConsentRegistry().clearChat(chatId);
    void service?.closeForChat(chatId).catch(() => {});
  });
  return service;
}

/** Process-wide consent registry for agent `port_expose` calls (policy `ask`). */
export function getExposeConsentRegistry() {
  if (!consent) {
    consent = createExposeConsentRegistry({
      persistAllowInRange: () => {
        const policy = normalizePortExposurePolicy({ ...loadPortExposurePolicy(), agentMode: 'allow_in_range' });
        saveSettings(/** @type {any} */ ({ ...loadSettings(), portExposure: policy }));
      },
      // Operator keys (`operator:<clientId>`) reach every signed-in window, where the Apps panel
      // shows them; widgets only hear about their own chats.
      onChange: ({ chatId }) => {
        broadcastPortExposeConsentChanged({ chatId });
      },
      onCreate: ({ chatId, id, port }) => {
        if (!isOperatorConsentKey(chatId)) return;
        // The owner may not have the Apps panel open, so a notification points at the card.
        void Promise.resolve(publishNotification({
          category: 'system', severity: 'important',
          title: `An external MCP operator asks to expose port ${port} to the LAN`,
          body: 'Allow or deny it in the Apps panel. Nothing is exposed until you answer.',
          actionUrl: '/apps',
          fingerprint: `port-expose-consent:${id}`,
        })).catch(() => {});
      },
    });
    // A chat prompt becomes a `consent` widget in that chat's history (operator keys are skipped).
    getConsentWidgetBridge().attach('port_expose', consent);
    consent.observe(createUnclaimedGrantHandler({ registry: consent, getService: getPortExposureService }));
  }
  return consent;
}

const GRANTED = new Set(['once', 'session', 'allow']);

/**
 * Settle observer: a grant that no `port_expose` call was waiting for (the tool returned
 * `consent-pending` and the agent ended its turn) is carried out by the server for the card's
 * owner. The user answered a card that names this exact port, so the approval is the request;
 * without this the grant would sit unused until the agent happened to call again.
 * Hard blocks and policy are re-checked by `service.expose`.
 * @param {{
 *   registry: { consumeOnceGrant: (chatId: string, port: number) => boolean },
 *   getService: () => { expose: (input: any, actor: any, opts?: any) => Promise<any> },
 *   warn?: (message: string, details?: Record<string, unknown>) => void,
 * }} deps
 * @returns {(event: Record<string, any>) => void}
 */
export function createUnclaimedGrantHandler(deps) {
  const warn = deps.warn || ((message, details) => console.warn(`[port-exposure] ${message}`, details || ''));
  return (event) => {
    if (event?.type !== 'settle' || event.waited !== false || !GRANTED.has(event.outcome)) return;
    const ownerKey = String(event.chatId || '');
    const port = Number(event.entry?.port);
    if (!ownerKey || !Number.isInteger(port)) return;
    // A one-shot grant is spent here, so a later retry by the agent is not counted twice.
    if (event.outcome === 'once' && !deps.registry.consumeOnceGrant(ownerKey, port)) return;
    const actor = isOperatorConsentKey(ownerKey)
      ? { kind: 'mcp-operator', clientId: ownerKey.slice(OPERATOR_CONSENT_PREFIX.length) }
      : { kind: 'agent', chatId: ownerKey };
    const input = { port, reason: String(event.entry?.reason || ''), ...(event.entry?.ttlMs ? { ttlMs: event.entry.ttlMs } : {}) };
    void Promise.resolve()
      .then(() => deps.getService().expose(input, actor, { consented: true }))
      .then((result) => {
        if (!result?.ok) warn('approved exposure not applied', { port, owner: ownerKey, error: result?.error || 'unknown' });
      })
      .catch((error) => warn('approved exposure failed', { port, owner: ownerKey, error: String(error?.message || error) }));
  };
}

/** Replaces the consent registry (tests). */
export function setExposeConsentRegistry(registry) {
  consent = registry || null;
}

/** Cached stage-1 network report shared with the exposure service. */
export function getNetEnvReport(opts) {
  if (!netEnvService) configurePortExposureRuntime();
  return /** @type {NonNullable<typeof netEnvService>} */ (netEnvService).getReport(opts);
}

/** Last network report without waiting for a collection; null until the first one finishes. */
export function peekNetEnvReport() {
  if (!netEnvService) configurePortExposureRuntime();
  return /** @type {NonNullable<typeof netEnvService>} */ (netEnvService).peek();
}

export function getPortExposureService() {
  return service || configurePortExposureRuntime();
}

export function resolveReconcileIntervalMs(env = process.env) {
  const n = Number(env.CRETLI_PORT_EXPOSURE_RECONCILE_INTERVAL_MS);
  return Number.isFinite(n) && n > 0 ? Math.max(MIN_RECONCILE_INTERVAL_MS, Math.floor(n)) : DEFAULT_RECONCILE_INTERVAL_MS;
}

/**
 * Periodic job: TTL sweep and reconcile. Runs once at boot, so a restart closes
 * expired entries and repairs rules after a WSL address change.
 * @param {{ intervalMs?: number, getService?: () => { tick: () => Promise<unknown> } | null }} [options]
 */
export function createPortExposureJob(options = {}) {
  const getService = options.getService || getPortExposureService;
  return {
    id: 'port_exposure_reconcile',
    label: 'Port exposure TTL and reconcile',
    settingKey: 'CRETLI_PORT_EXPOSURE_RECONCILE_INTERVAL_MS',
    intervalMs: options.intervalMs || resolveReconcileIntervalMs(),
    runOnStart: true,
    jitterMs: 1000,
    isEnabled: () => Boolean(getService()),
    run: async () => (await getService()?.tick()) ?? null,
  };
}
