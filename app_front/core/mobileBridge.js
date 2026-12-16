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
  let disposed = false;
  let stopNotifications = () => {};
  const unavailable = (code) => Object.assign(new Error(code), { code });

  function request(command, options = {}) {
    if (!isAndroid || disposed) return Promise.reject(unavailable('unavailable'));
    if (command !== 'activate' && !active) return Promise.reject(unavailable('unauthenticated'));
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
      active = false;
      call.reject(unavailable(value.error || 'unavailable'));
    } else call.resolve(value);
  };

  const resume = () => {
    // Existing online handlers restore sockets, the chat list and history revisions.
    if (activated && !disposed) win.dispatchEvent(new win.Event('online'));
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
  return Object.freeze({
    isAndroid,
    async activate() {
      if (!isAndroid) return false;
      await request('activate');
      if (disposed) return false;
      active = true;
      activated = true;
      return true;
    },
    configureServer: () => request('configure'),
    reconnect: () => request('reconnect'),
    notificationPermission: () => request('notificationPermission'),
    requestNotificationPermission: () => request('requestNotificationPermission'),
    showNotification: (payload) => request('showNotification', payload),
    notificationTarget: () => request('notificationTarget'),
    pairCompanion: (code) => request('companionPair', { code }),
    companionStatus: () => request('companionStatus'),
    forgetCompanion: () => request('companionForget'),
    companionBubble: () => request('companionBubble'),
    prepareMedia: (kind) => request('mediaPrepare', { kind }),
    clipboardImages: () => request('clipboardImage'),
    sharePending: () => request('sharePending'),
    shareConfirm: (payload) => request('shareConfirm', payload),
    shareValidate: (payload) => request('shareValidate', payload),
    shareRead: (payload) => request('shareRead', payload),
    shareCancel: (token) => request('shareCancel', { token }),
    shareComplete: (token) => request('shareComplete', { token }),
    usbAdbStatus: () => request('usbAdbStatus'),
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

let current;
/** Called only after the existing server auth gate succeeds. Native auth is checked separately. */
export function initMobileBridge() {
  if (!current) {
    current = createMobileBridge();
    void current.activate().then(async (active) => {
      if (!active) return;
      const { initMobileNotifications } = await import('./mobileNotifications.js');
      const [{ initMobileShare }, { initMobileMediaPermissions }] = await Promise.all([
        import('./mobileShareRuntime.js'), import('./mobileMediaPermissions.js'),
      ]);
      const stops = [initMobileNotifications(current), initMobileShare(current), initMobileMediaPermissions(current)];
      current.startNotifications(() => stops.forEach((stop) => stop()));
    }).catch(() => {});
  }
  return current;
}

/** The Android transport exists only in the exact-origin main frame. */
export function getMobileBridge() { return current?.isAndroid ? current : null; }
