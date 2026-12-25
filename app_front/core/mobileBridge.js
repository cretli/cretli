/** Fired on the window after every successful activation: `supports` answers may have changed. */
export const MOBILE_FEATURES_EVENT = 'cretli-mobile-features';

/** Command groups as listed in `features`; `activate` belongs to none. */
const COMMAND_GROUPS = Object.freeze({
  configure: 'configure', reconnect: 'reconnect', openExternal: 'openExternal', adminPhone: 'adminPhone',
  companionPair: 'companion', companionStatus: 'companion', companionForget: 'companion', companionBubble: 'companionBubble',
  notificationPermission: 'notifications', requestNotificationPermission: 'notifications',
  showNotification: 'notifications', notificationTarget: 'notifications',
  scanChromeCode: 'chromeScan', mediaPrepare: 'media', clipboardImage: 'clipboard',
  sharePending: 'share', shareConfirm: 'share', shareValidate: 'share', shareRead: 'share', shareCancel: 'share', shareComplete: 'share',
  usbAdbInstall: 'usbAdb', usbAdbStatus: 'usbAdb', usbAdbStart: 'usbAdb', usbAdbRetry: 'usbAdb', usbAdbReset: 'usbAdb', usbAdbOpenUsbSettings: 'usbAdb',
});

/** Remote UI adapter for the origin-scoped Android message transport (protocol 1). */
export function createMobileBridge(win = globalThis.window) {
  const transport = /** @type {Window & {cretliMobileTransport?: {
    postMessage: (value: string) => void,
    onmessage: ((event: {data: string}) => void) | null,
  }}} */ (win)?.cretliMobileTransport;
  const isAndroid = Boolean(transport?.postMessage && win.top === win.self && win.location?.protocol === 'https:');
  const pending = new Map();
  let serial = 0;
  let active = false;
  let activated = false;
  let adminPhone = false;
  let adminProgress = false;
  // Command groups reported by `activate`. null: an app that predates the list, so nothing is hidden.
  /** @type {Set<string> | null} */
  let features = null;
  const supports = (group) => !features || features.has(group);
  let disposed = false;
  let activation = Promise.resolve();
  /** @type {Promise<boolean> | null} */
  let activating = null;
  let attempted = false;
  let stopNotifications = () => {};
  const unavailable = (code) => Object.assign(new Error(code), { code });

  function request(command, options = {}) {
    if (!isAndroid || disposed) return Promise.reject(unavailable('unavailable'));
    if (command === 'activate') return send(command, options);
    // Checked at the moment of sending: a queued command sees the list its activation brought.
    const deliver = () => (supports(COMMAND_GROUPS[command]) ? send(command, options) : Promise.reject(unavailable('unsupported')));
    if (active) return deliver();
    // Nothing is sent before the first activation; a bridge that went inactive is reactivated first.
    if (!attempted) return Promise.reject(unavailable('unauthenticated'));
    return activate().then((ok) => {
      if (!ok) throw unavailable('unavailable');
      return deliver();
    });
  }

  function send(command, options) {
    return new Promise((resolve, reject) => {
      const id = String(++serial);
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(unavailable('timeout'));
      }, 15000);
      pending.set(id, { resolve, reject, timer });
      try { transport.postMessage(JSON.stringify({ ...options, id, protocol: 1, command })); }
      catch {
        clearTimeout(timer);
        pending.delete(id);
        reject(unavailable('unavailable'));
      }
    });
  }

  if (isAndroid) transport.onmessage = (event) => {
    let value;
    try { value = JSON.parse(event.data); } catch { return; }
    const call = pending.get(value?.id);
    if (!call) return;
    pending.delete(value.id);
    clearTimeout(call.timer);
    if (value.protocol !== 1 || value.platform !== 'android' || value.origin !== win.location.origin) {
      active = false;
      call.reject(unavailable('incompatible'));
    } else if (value.ok !== true) {
      // Other errors (e.g. `unsupported`, a refused pairing code) reject only their own command.
      if (value.error === 'unauthenticated' || value.error === 'incompatible') active = false;
      call.reject(unavailable(value.error || 'unavailable'));
    } else call.resolve(value);
  };

  const resume = () => {
    if (disposed) return;
    // Existing online handlers restore sockets, the chat list and history revisions.
    if (activated) win.dispatchEvent(new win.Event('online'));
    if (attempted && !active) void activate().catch(() => {});
  };
  function dispose() {
    disposed = true;
    active = false;
    stopNotifications();
    win?.removeEventListener('cretli-mobile-resume', resume);
    win?.removeEventListener('pagehide', dispose);
    if (isAndroid) transport.onmessage = null;
    for (const call of pending.values()) {
      clearTimeout(call.timer);
      call.reject(unavailable('disposed'));
    }
    pending.clear();
  }
  if (isAndroid) {
    win.addEventListener('cretli-mobile-resume', resume);
    win.addEventListener('pagehide', dispose);
  }
  function activate() {
    if (activating) return activating;
    if (isAndroid) attempted = true;
    const attempt = runActivation().finally(() => { activating = null; });
    activating = attempt;
    activation = attempt.then(() => {}, () => {});
    return attempt;
  }
  async function runActivation() {
    if (!isAndroid) return false;
    const capabilities = await request('activate');
    adminPhone = capabilities.adminPhone === true;
    adminProgress = capabilities.adminProgress === true;
    features = Array.isArray(capabilities.features) ? new Set(capabilities.features) : null;
    if (disposed) return false;
    active = true;
    activated = true;
    win.dispatchEvent(new win.Event(MOBILE_FEATURES_EVENT));
    return true;
  }

  // Settings may mount before activation, or after a transient transport error.
  async function phoneRequest(options) {
    if (!active) await activate();
    if (!adminPhone) throw unavailable('unsupported');
    return request('adminPhone', { ...options, theme: win.document?.documentElement?.dataset?.theme });
  }

  return Object.freeze({
    isAndroid,
    activate,
    supports,
    /** Resolves once the latest activation has answered, so `supports` reflects the app. */
    settled: () => activation,
    get supportsAdminProgress() { return !disposed && adminProgress; },
    get supportsAdminPhone() { return !disposed && adminPhone; },
    pairAdminPhone: () => phoneRequest({ pair: true }),
    reviewAdmin: (token, ref, chat, consentId, review, expiresAt) => phoneRequest({
      token, ref, chat, consentId, expiresAt, review: review && JSON.stringify(review).length <= 24000 ? review : undefined,
    }),
    configureServer: () => request('configure'),
    reconnect: () => request('reconnect'),
    notificationPermission: () => request('notificationPermission'),
    requestNotificationPermission: () => request('requestNotificationPermission'),
    showNotification: (payload) => request('showNotification', payload),
    scanChromeCode: () => request('scanChromeCode'),
    notificationTarget: () => request('notificationTarget'),
    pairCompanion: (code) => request('companionPair', { code }),
    companionStatus: () => request('companionStatus'),
    forgetCompanion: () => request('companionForget'),
    companionBubble: () => request('companionBubble'),
    prepareMedia: (kind) => request('mediaPrepare', { kind }),
    // Optional entry points read as absent when the app does not implement their group.
    get clipboardImages() { return supports('clipboard') ? () => request('clipboardImage') : undefined; },
    sharePending: () => request('sharePending'),
    shareConfirm: (payload) => request('shareConfirm', payload),
    shareValidate: (payload) => request('shareValidate', payload),
    shareRead: (payload) => request('shareRead', payload),
    shareCancel: (token) => request('shareCancel', { token }),
    shareComplete: (token) => request('shareComplete', { token }),
    get usbAdbStatus() { return supports('usbAdb') ? () => request('usbAdbStatus') : undefined; },
    usbAdbInstall: (workspaceFolder) => request('usbAdbInstall', { workspaceFolder }),
    usbAdbStart: () => request('usbAdbStart'),
    usbAdbRetry: () => request('usbAdbRetry'),
    usbAdbReset: () => request('usbAdbReset'),
    usbAdbOpenUsbSettings: () => request('usbAdbOpenUsbSettings'),
    startNotifications(stop) { if (disposed) stop(); else stopNotifications = stop; },
    openExternal(url) {
      try {
        const target = new URL(url);
        if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error();
        return request('openExternal', { url: target.href });
      } catch { return Promise.reject(unavailable('invalid')); }
    },
    dispose,
  });
}

/** @type {Array<[string, () => Promise<(bridge: any) => () => void>]>} */
const FEATURE_INITIALIZERS = [
  ['notifications', async () => (await import('./mobileNotifications.js')).initMobileNotifications],
  ['share', async () => (await import('./mobileShareRuntime.js')).initMobileShare],
  ['companion', async () => (await import('./mobileCompanion.js')).initMobileCompanion],
  ['media', async () => (await import('./mobileMediaPermissions.js')).initMobileMediaPermissions],
];

/** Start the page-side features that send commands on their own, only for groups the app implements. */
export async function startMobileFeatures(bridge, initializers = FEATURE_INITIALIZERS) {
  const stops = [];
  for (const [group, load] of initializers) {
    if (bridge.supports(group)) stops.push((await load())(bridge));
  }
  bridge.startNotifications(() => stops.forEach((stop) => stop()));
}

let current;
/** Called only after the existing server auth gate succeeds. Native auth is checked separately. */
export function initMobileBridge() {
  if (!current) {
    const bridge = createMobileBridge();
    current = bridge;
    // A failed first activation is retried later, so the initializers wait for the first success.
    globalThis.window?.addEventListener(MOBILE_FEATURES_EVENT, () => {
      void startMobileFeatures(bridge).catch(() => {});
    }, { once: true });
    void bridge.activate().catch(() => {});
  }
  return current;
}

/** The Android transport exists only in the exact-origin main frame. */
export function getMobileBridge() { return current?.isAndroid ? current : null; }
