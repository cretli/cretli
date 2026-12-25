/**
 * `consent` chat widget: the in-chat card of a pending consent prompt (`port_expose`,
 * `browser_nav`, `desktop_agent`, `chrome_ext_upload`, `device_run`, `android_test_run`, `android_device_access`, `android_device_remove`, `android_device_adopt`, `android_avd_assign`, `play_release`, `widget_trust` from lib/chat-widgets/security/consent.js).
 *
 * The consent registries stay the source of truth. This bridge observes them:
 * - on `create` it stores a server-only instance (`createdBy: 'server'`, props
 *   `{ kind, consent_id }`, references only) and appends a `meta/chatWidget` history record, so
 *   the card appears in the chat stream while the tool call still waits;
 * - on `settle` it moves the instance to `done` (or `expired` on a timeout) with a small,
 *   non-secret `resolution`, which broadcasts one `chatWidgetChanged` frame.
 * `GET /api/chat-widgets/:id` enriches a live instance with presentation data read by
 * `consent_id` from the registry, only when that prompt belongs to the instance's chat.
 * Operator prompts (`operator:<clientId>`) and device runs without a chat have no chat history
 * and keep their own surfaces (Apps panel, Devices panel).
 */

import { DEVICE_ACCESS_CONSENT_DECISIONS, DEVICE_ACCESS_RELEASE_MINUTES } from '../../android/device-access-options.js';
import { getBuiltinMcpRuntimeDeps } from '../../mcp/builtin/runtime-deps.js';
import { CONSENT_WIDGET_KINDS } from '../registry.js';

/**
 * Loaded on the first card only: the history writer pulls in the chat history service, which the
 * consent registries' importers (browser routes, device runs) must not load at import time.
 * @param {string} chatId
 * @param {string} widgetId
 */
async function appendWidgetRecord(chatId, widgetId) {
  const { appendChatWidgetHistoryRecord } = await import('../history.js');
  return appendChatWidgetHistoryRecord(chatId, widgetId);
}

export { CONSENT_WIDGET_KINDS };

/** Answers each kind accepts on its existing REST route. */
export const CONSENT_WIDGET_DECISIONS = Object.freeze({
  port_expose: Object.freeze(['once', 'session', 'allow', 'deny']),
  browser_nav: Object.freeze(['once', 'allow', 'shared', 'deny']),
  chrome_ext_domain: Object.freeze(['allow', 'interact', 'deny']),
  chrome_ext_policy: Object.freeze(['once', 'allow', 'deny']),
  chrome_ext_upload: Object.freeze(['once', 'deny']),
  admin_run: Object.freeze(['once', 'deny']),
  terminal_run: Object.freeze(['once', 'deny']),
  device_run: Object.freeze(['once', 'deny']),
  android_test_run: Object.freeze(['once', 'deny']),
  android_device_access: DEVICE_ACCESS_CONSENT_DECISIONS,
  android_device_remove: Object.freeze(['approve', 'deny']),
  android_device_adopt: Object.freeze(['approve', 'approve_all', 'deny']),
  android_avd_assign: Object.freeze(['approve', 'clean', 'deny']),
  widget_trust: Object.freeze(['once', 'allow', 'deny']),
  play_release: Object.freeze(['approve', 'approve_trust', 'deny']),
  // The answer also carries `level`, `minutes` and `actions`, validated by the desktop agent route.
  desktop_agent: Object.freeze(['grant', 'deny']),
});

const CHAT_ID = /^[A-Za-z0-9-]{1,128}$/;

/** @param {unknown} value */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * @param {Record<string, any> | null | undefined} props
 * @returns {{ kind: string, consentId: string }}
 */
export function readConsentWidgetProps(props) {
  return { kind: text(props?.kind), consentId: text(props?.consent_id) };
}

/**
 * Card data shown while the prompt is pending; only display fields, never grant internals.
 * @param {string} kind
 * @param {Record<string, any> | null | undefined} entry registry `describe` row
 */
export function consentWidgetPresentation(kind, entry) {
  if (!entry) return null;
  const expiresAt = Number(entry.expiresAt) || null;
  if (kind === 'port_expose') {
    return { port: Number(entry.port) || null, reason: text(entry.reason), ttlMs: Number(entry.ttlMs) || null, expiresAt };
  }
  if (kind === 'browser_nav') return { origin: text(entry.origin), self: entry.scope === 'self', ...(entry.canShare ? { canShare: true } : {}), expiresAt };
  if (kind === 'chrome_ext_domain') return { domain: text(entry.domain), ...(entry.selfUrl ? { selfUrl: text(entry.selfUrl) } : {}), toolName: text(entry.toolName), expiresAt };
  if (kind === 'chrome_ext_policy') return { toolName: text(entry.toolName), expiresAt };
  if (kind === 'desktop_agent') {
    return {
      ...(entry.locked ? { locked: true } : {}),
      ...(entry.stage ? { stage: text(entry.stage) } : {}),
      ...(entry.unlock ? { unlock: { id: text(entry.unlock.id), ref: text(entry.unlock.ref), expiresAt: Number(entry.unlock.expiresAt) || null } } : {}),
      ...(entry.askOnce ? { askOnce: true } : {}),
      ...(entry.canChooseSource === true ? { canChooseSource: true } : {}),
      requestedLevel: text(entry.requestedLevel) === 'view' ? 'view' : 'control',
      workspaceLabel: text(entry.workspaceLabel),
      levels: ['view', 'control'], minutes: [5, 15, 30], actions: [50, 200, 500],
      expiresAt,
    };
  }
  if (kind === 'chrome_ext_upload') {
    const files = Array.isArray(entry.files) ? entry.files : [];
    return {
      domain: text(entry.domain),
      files: files.map((file) => ({ name: text(file.name), path: text(file.path), size: Number(file.size) || 0 })),
      expiresAt,
    };
  }
  if (kind === 'admin_run') return { description: entry.description, ref: entry.ref, ...(entry.purpose === 'desktop_unlock' ? { purpose: 'desktop_unlock' } : {}), expiresAt };
  if (kind === 'terminal_run') return { command: entry.command, cwd: entry.cwd, expiresAt };
  if (kind === 'device_run') {
    return { deviceLabel: text(entry.deviceName) || text(entry.deviceId), scriptPath: text(entry.scriptPath), hash: text(entry.hash), expiresAt };
  }
  if (kind === 'android_test_run') {
    const list = (value, max) => (Array.isArray(value) ? value.slice(0, max).map(text).filter(Boolean) : []);
    return {
      workspace: text(entry.workspace), configPath: text(entry.configPath), hash: text(entry.hash), suite: text(entry.suite),
      commands: list(entry.commands, 16), devices: list(entry.devices, 32),
      operationTarget: entry.operationTarget && typeof entry.operationTarget === 'object' ? {
        workspaceId: text(entry.operationTarget.workspaceId), moduleId: text(entry.operationTarget.moduleId),
        path: text(entry.operationTarget.path), deviceId: text(entry.operationTarget.deviceId), deviceIds: list(entry.operationTarget.deviceIds, 32),
      } : null,
      expiresAt,
    };
  }
  if (kind === 'android_device_access') {
    return {
      deviceId: text(entry.deviceId),
      deviceLabel: text(entry.deviceName) || text(entry.serial),
      serial: text(entry.serial),
      reason: text(entry.reason),
      foreground: text(entry.foreground),
      toolName: text(entry.toolName),
      expiresAt,
    };
  }
  if (kind === 'android_device_remove') {
    return {
      deviceId: text(entry.deviceId),
      deviceLabel: text(entry.deviceName) || text(entry.serial),
      address: text(entry.address),
      serial: text(entry.serial),
      state: text(entry.state),
      toolName: text(entry.toolName),
      expiresAt,
    };
  }
  if (kind === 'android_device_adopt') {
    return {
      deviceId: text(entry.deviceId),
      deviceLabel: text(entry.deviceName) || text(entry.serial),
      serial: text(entry.serial),
      otherWorkspace: text(entry.otherWorkspace),
      toolName: text(entry.toolName),
      expiresAt,
    };
  }
  if (kind === 'android_avd_assign') {
    return { avd: text(entry.avd), workspace: text(entry.workspace), toolName: text(entry.toolName), expiresAt };
  }
  if (kind === 'play_release') {
    const notes = entry.notes && typeof entry.notes === 'object' ? entry.notes : {};
    return {
      action: text(entry.action),
      folder: text(entry.folder),
      buildFolder: text(entry.buildFolder),
      ...(entry.autoAt ? { autoAt: entry.autoAt } : {}),
      autoBlocked: text(entry.autoBlocked),
      autoBlockedFolder: text(entry.autoBlockedFolder),
      ...(Array.isArray(entry.trustOffer) && entry.trustOffer.length
        ? { trustOffer: entry.trustOffer.map((offer) => ({ path: text(offer.path), worktrees: offer.worktrees === true })) } : {}),
      trustFolder: text(entry.trustFolder),
      worktrees: entry.worktrees === true,
      packageName: text(entry.packageName),
      versionName: text(entry.versionName),
      versionCode: Array.isArray(entry.versionCodes) ? entry.versionCodes.join(', ') : String(entry.versionCode ?? ''),
      track: text(entry.track),
      notes: Object.entries(notes).map(([language, value]) => ({ language: text(language), text: text(value) })).filter((note) => note.text),
      hash: text(entry.hash),
      fingerprint: text(entry.fingerprint),
      certificateCompared: entry.certificateCompared === true,
      releaseState: text(entry.releaseState),
      replaces: text(entry.replaces),
      ...(entry.action === 'listing' ? {
        language: text(entry.language),
        newLanguage: entry.newLanguage === true,
        texts: Object.entries(entry.texts || {}).map(([field, value]) => ({ field: text(field), text: text(value) })),
        images: (Array.isArray(entry.images) ? entry.images : []).map((group) => ({
          type: text(group.type),
          replaces: Number(group.replaces) || 0,
          files: (Array.isArray(group.files) ? group.files : []).map((file) => ({ name: text(file.name), size: `${Number(file.width)}×${Number(file.height)}` })),
        })),
      } : {}),
      expiresAt,
    };
  }
  if (kind === 'widget_trust') {
    const domains = entry.domains && typeof entry.domains === 'object' ? entry.domains : {};
    return {
      widgetKind: text(entry.kind),
      serverId: text(entry.serverId),
      resourceUri: text(entry.resourceUri),
      label: text(entry.label),
      domains: {
        connect: Array.isArray(domains.connectDomains) ? domains.connectDomains.filter((d) => typeof d === 'string') : [],
        resource: Array.isArray(domains.resourceDomains) ? domains.resourceDomains.filter((d) => typeof d === 'string') : [],
        frame: Array.isArray(domains.frameDomains) ? domains.frameDomains.filter((d) => typeof d === 'string') : [],
        baseUri: Array.isArray(domains.baseUriDomains) ? domains.baseUriDomains.filter((d) => typeof d === 'string') : [],
      },
      permissions: Array.isArray(entry.permissions) ? entry.permissions.filter((p) => typeof p === 'string') : [],
      tools: Array.isArray(entry.tools) ? entry.tools.filter((p) => typeof p === 'string') : [],
      notice: text(entry.notice),
      changed: entry.stale === true,
      expiresAt,
    };
  }
  return { expiresAt };
}

/**
 * Short, non-secret summary kept on the settled instance, so the card stays readable after a restart.
 * @param {string} kind
 * @param {Record<string, any> | null | undefined} entry
 * @param {string} [outcome]
 */
export function consentWidgetSummary(kind, entry, outcome = '') {
  if (!entry) return '';
  if (kind === 'port_expose') return entry.port ? `port ${Number(entry.port)}` : '';
  if (kind === 'admin_run') return [entry.description, entry.ref].join(' · ');
  if (kind === 'terminal_run') return 'Bash · Linux';
  if (kind === 'browser_nav') return text(entry.origin);
  if (kind === 'chrome_ext_domain') return text(entry.domain);
  if (kind === 'chrome_ext_policy') return text(entry.toolName);
  if (kind === 'desktop_agent') return text(entry.summary) || text(entry.workspaceLabel);
  if (kind === 'chrome_ext_upload') {
    const names = (Array.isArray(entry.files) ? entry.files : []).map((file) => text(file.name)).filter(Boolean);
    return [names.join(', '), text(entry.domain)].filter(Boolean).join(' — ');
  }
  if (kind === 'device_run') {
    const device = text(entry.deviceName) || text(entry.deviceId);
    return [text(entry.scriptPath), device].filter(Boolean).join(' — ');
  }
  if (kind === 'android_test_run') return [text(entry.suite), text(entry.hash).slice(0, 12)].filter(Boolean).join(' — ');
  if (kind === 'android_device_access') {
    const minutes = DEVICE_ACCESS_RELEASE_MINUTES[/** @type {keyof typeof DEVICE_ACCESS_RELEASE_MINUTES} */ (outcome)];
    const duration = minutes >= 480 ? `${minutes / 60} h` : minutes ? `${minutes} min` : '';
    return [text(entry.deviceName) || text(entry.serial), text(entry.foreground), duration].filter(Boolean).join(' — ');
  }
  if (kind === 'android_device_remove') return [text(entry.deviceName) || text(entry.serial), text(entry.address)].filter(Boolean).join(' — ');
  if (kind === 'android_device_adopt') return [text(entry.deviceName) || text(entry.serial), text(entry.otherWorkspace)].filter(Boolean).join(' — ');
  if (kind === 'android_avd_assign') return [text(entry.avd), text(entry.workspace).split('/').pop()].filter(Boolean).join(' — ');
  if (kind === 'play_release') {
    const codes = Array.isArray(entry.versionCodes) ? entry.versionCodes.join(', ') : entry.versionCode;
    // Audit line of an auto-approved action: no paths, the bundle hash shortened to fit the summary limit.
    if (outcome === 'auto') {
      const hash = text(entry.hash).slice(0, 12);
      return [`Zatwierdzono automatycznie (tryb ${text(entry.auto?.label)})`, text(entry.action), text(entry.packageName), codes ? `versionCode ${codes}` : '', text(entry.track), hash ? `AAB ${hash}` : ''].filter(Boolean).join(' — ');
    }
    // Separate result card of an auto-approved action: "completed" means the handling ended, the state says whether it failed.
    if (outcome === 'completed') {
      const hash = text(entry.hashShort);
      return [text(entry.action), text(entry.resultState), text(entry.packageName), codes ? `versionCode ${codes}` : '', hash ? `AAB ${hash}` : 'brak hasha'].filter(Boolean).join(' — ');
    }
    return [text(entry.action), text(entry.packageName), codes ? `versionCode ${codes}` : '', text(entry.track), text(entry.language)].filter(Boolean).join(' — ');
  }
  if (kind === 'widget_trust') return [text(entry.label) || text(entry.serverId), text(entry.resourceUri)].filter(Boolean).join(' — ');
  return '';
}

/**
 * @param {string} outcome registry outcome: once | allow | deny | timeout | ...
 * @returns {'done' | 'expired'}
 */
export function consentWidgetStateFor(outcome) {
  return outcome === 'timeout' ? 'expired' : 'done';
}

/**
 * @param {{
 *   getStore?: () => any,
 *   appendHistory?: (chatId: string, widgetId: string) => Promise<unknown>,
 *   now?: () => Date,
 *   warn?: (message: string, details?: Record<string, unknown>) => void,
 * }} [options]
 */
export function createConsentWidgetBridge(options = {}) {
  const getStore = options.getStore || (() => getBuiltinMcpRuntimeDeps().chatWidgetStore || null);
  const appendHistory = options.appendHistory || appendWidgetRecord;
  const now = options.now || (() => new Date());
  const warn = options.warn || ((message, details) => console.warn(`[cretli] ${message}`, details || ''));
  /** @type {Map<string, (id: string) => Record<string, any> | null>} kind -> pending prompt lookup */
  const sources = new Map();
  /** @type {Map<string, (id: string, chatId: string) => string>} */
  const renewals = new Map();
  /** @type {Map<string, { widgetId: string, chatId: string }>} `${kind}:${consentId}` -> live instance */
  const live = new Map();
  /** @type {Map<string, (id: string) => boolean>} kind -> whether the approved action still runs */
  const running = new Map();
  /** @type {WeakSet<object>} registries already observed (routes can be registered more than once) */
  const attached = new WeakSet();

  const keyOf = (kind, consentId) => `${kind}:${consentId}`;

  /** @param {string} kind @param {Record<string, any>} event */
  function onCreate(kind, event) {
    const chatId = text(event?.chatId);
    const consentId = text(event?.id);
    // Operator keys and chat-less runs have no chat to show a card in.
    if (!CHAT_ID.test(chatId) || !consentId) return null;
    // The card that asked for this prompt shows it itself.
    if (event.entry?.embedded) return null;
    const store = getStore();
    if (!store) { warn('consent widget skipped: no chat widget store', { kind, chatId }); return null; }
    let item;
    try {
      item = store.create({ chatId, type: 'consent', props: { kind, consent_id: consentId }, createdBy: 'server' });
    } catch (error) {
      warn('consent widget not created', { kind, chatId, code: /** @type {any} */ (error)?.code || String(error) });
      return null;
    }
    live.set(keyOf(kind, consentId), { widgetId: item.id, chatId });
    void Promise.resolve()
      .then(() => appendHistory(chatId, item.id))
      .catch((error) => warn('consent widget history record failed', { kind, chatId, code: error?.code || String(error) }));
    return item;
  }

  /** @param {string} kind @param {Record<string, any>} event */
  function onSettle(kind, event) {
    const consentId = text(event?.id);
    const key = keyOf(kind, consentId);
    const known = live.get(key);
    live.delete(key);
    const store = getStore();
    if (!store || !consentId) return null;
    let widgetId = known?.widgetId || '';
    if (!widgetId) {
      const chatId = text(event?.chatId);
      if (!CHAT_ID.test(chatId)) return null;
      try {
        widgetId = store.list(chatId).find((row) => row.type === 'consent' && row.state === 'live'
          && row.props?.kind === kind && row.props?.consent_id === consentId)?.id || '';
      } catch { return null; }
    }
    if (!widgetId) return null;
    const outcome = text(event?.outcome) || 'deny';
    const summary = consentWidgetSummary(kind, event?.entry, outcome);
    try {
      return store.updateState(widgetId, consentWidgetStateFor(outcome), {
        decision: outcome, ...(summary ? { summary } : {}), decidedAt: now().toISOString(),
      });
    } catch (error) {
      warn('consent widget not settled', { kind, widgetId, code: /** @type {any} */ (error)?.code || String(error) });
      return null;
    }
  }

  /** @param {string} kind @param {Record<string, any>} event */
  function onResult(kind, event) {
    const consentId = text(event?.id);
    const chatId = text(event?.chatId);
    const store = getStore();
    if (!store || !consentId || !CHAT_ID.test(chatId)) return null;
    try {
      const item = store.list(chatId).find((row) => row.type === 'consent'
        && row.props?.kind === kind && row.props?.consent_id === consentId);
      return item ? store.setResult(item.id, { result: text(event.result), error: text(event.error), stage: text(event.stage) }) : null;
    } catch (error) {
      warn('consent widget result not recorded', { kind, chatId, code: /** @type {any} */ (error)?.code || String(error) });
      return null;
    }
  }

  /** @param {string} kind @param {Record<string, any>} event */
  function onEnd(kind, event) {
    const consentId = text(event?.id);
    const chatId = text(event?.chatId);
    const store = getStore();
    if (!store || !consentId || !CHAT_ID.test(chatId)) return null;
    try {
      const item = store.list(chatId).find((row) => row.type === 'consent'
        && row.props?.kind === kind && row.props?.consent_id === consentId);
      return item ? store.setEnd(item.id, { reason: text(event.reason), locked: event.locked }) : null;
    } catch (error) {
      warn('consent widget end not recorded', { kind, chatId, code: /** @type {any} */ (error)?.code || String(error) });
      return null;
    }
  }

  return {
    onCreate,
    onSettle,
    onResult,
    onEnd,

    /**
     * Observes a consent registry (`get` + `observe`) once and registers it as the lookup of `kind`.
     * @param {string} kind
     * @param {{ get?: (id: string) => any, renewalStatus?: (id: string, chatId: string) => string, isRunning?: (id: string) => boolean, observe?: (fn: (event: any) => void) => () => void } | null | undefined} registry
     */
    attach(kind, registry) {
      if (!CONSENT_WIDGET_KINDS.includes(kind) || !registry || typeof registry !== 'object') return;
      if (typeof registry.get === 'function') sources.set(kind, (id) => registry.get?.(id) || null);
      if (registry.renewalStatus) renewals.set(kind, registry.renewalStatus);
      if (registry.isRunning) running.set(kind, registry.isRunning);
      if (attached.has(registry) || typeof registry.observe !== 'function') return;
      attached.add(registry);
      registry.observe((event) => {
        if (event?.type === 'create') onCreate(kind, event);
        else if (event?.type === 'settle') onSettle(kind, event);
        else if (event?.type === 'result') onResult(kind, event);
        else if (event?.type === 'end') onEnd(kind, event);
      });
    },

    /**
     * Adds `consent` (presentation data) to a live instance whose prompt belongs to the same chat.
     * A live instance whose prompt is gone (the server restarted, the prompt settled unobserved)
     * is settled as `expired` with decision `unavailable`. Other types pass through untouched.
     *
     * @param {Record<string, any>} item
     * @param {any} [store] store used to settle a stale instance (defaults to the bridge store)
     */
    enrich(item, store = getStore()) {
      if (item?.type !== 'consent') return item;
      if (item.resolution?.result === 'running' && !running.get(item.props?.kind)?.(item.props.consent_id)) {
        const { result: _stale, ...resolution } = item.resolution;
        return { ...item, resolution };
      }
      if (item.state === 'expired' && item.resolution?.decision === 'timeout') {
        const status = renewals.get(item.props?.kind)?.(item.props.consent_id, item.chatId);
        return status ? { ...item, renewalStatus: status } : item;
      }
      if (item.state !== 'live') return item;
      const { kind, consentId } = readConsentWidgetProps(item.props);
      const lookup = sources.get(kind);
      if (!lookup || !consentId) return item;
      let entry = null;
      try { entry = lookup(consentId); } catch { return item; }
      if (entry && text(entry.chatId) !== item.chatId) {
        // Never expose another chat's prompt through this instance.
        return { ...item, consent: null, consentError: 'forbidden_chat' };
      }
      if (entry) return { ...item, consent: consentWidgetPresentation(kind, entry) };
      if (!store) return item;
      try {
        return store.updateState(item.id, 'expired', { decision: 'unavailable', decidedAt: now().toISOString() }) || item;
      } catch {
        return item;
      }
    },
  };
}

/** @type {ReturnType<typeof createConsentWidgetBridge> | null} */
let shared = null;

/** Process-wide bridge used by the consent registries and the chat widget routes. */
export function getConsentWidgetBridge() {
  if (!shared) shared = createConsentWidgetBridge();
  return shared;
}

/** Replaces the process-wide bridge (tests). */
export function setConsentWidgetBridge(bridge) {
  shared = bridge || null;
}
