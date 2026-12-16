// MAIN-world hook for `blob:` downloads started by an agent click (docs section 5).
//
// Injected with chrome.scripting.executeScript({ world: 'MAIN', allFrames: false })
// into the agent tab's main frame only, so Chrome serialises it: it must stay
// self-contained (no imports, no module-level references).
//
// The hook never touches Chrome's download manager API (the extension has no such
// permission). It only suppresses the page's own synthetic activation of an
// `<a download href="blob:...">` whose Blob was created after the agent click, and
// only when the ISOLATED world (content-script.js) confirms, synchronously, that
// there was no user activation and no trusted user event. Every other call passes
// through to the original implementation, so a user's download proceeds natively.
//
// Private channel (no token, no global, no window.postMessage):
// - The ISOLATED world creates a DETACHED element (the channel) and keeps it.
// - This function only registers a one-shot listener on `window` for a random
//   event name that exists solely in the worker's executeScript arguments. The
//   ISOLATED world then dispatches that event with `relatedTarget = channel`; DOM
//   nodes are shared between worlds, so this hands over the reference without
//   ever attaching the node to the document (no MutationObserver can see it).
// - From then on both worlds talk only through events dispatched ON the detached
//   channel. Events on a detached node do not propagate, so page code without a
//   reference can neither listen to them nor forge them, and nothing is stored on
//   `window` or posted as a message.
// Residual trust: page code that ran before arming can pre-patch MAIN-world
// prototypes this hook relies on (addEventListener, dispatchEvent, ...) and so
// observe the hand-off. That page is the origin of the downloaded content anyway:
// it may legitimately create a Blob and click an `<a download>` after the agent
// click. The guarantee is therefore "at most one file, relayed through the private
// channel, after the agent click, inside the command window, with the ISOLATED
// activation checks passing", never the authenticity of page content.

/**
 * @param {{ handoffEvent: string, maxBlobs?: number, maxBytes?: number, expireMs?: number }} config
 * @returns {{ ok: boolean, hadActivationBeforeArm?: boolean }}
 */
export function installBlobDownloadHook(config) {
  const input = config && typeof config === 'object' ? config : {};
  const handoffEvent = input.handoffEvent;
  if (typeof handoffEvent !== 'string' || !/^cretli-handoff-[0-9a-f]{48}$/.test(handoffEvent)) return { ok: false };
  const maxBlobs = Number.isInteger(input.maxBlobs) && input.maxBlobs > 0 ? Math.min(input.maxBlobs, 3) : 3;
  const maxBytes = Number.isInteger(input.maxBytes) && input.maxBytes > 0 ? Math.min(input.maxBytes, 20 * 1024 * 1024) : 20 * 1024 * 1024;
  const expireMs = Number.isInteger(input.expireMs) && input.expireMs > 0 ? Math.min(input.expireMs, 120000) : 65000;

  const original = {
    create: URL.createObjectURL,
    revoke: URL.revokeObjectURL,
    click: HTMLElement.prototype.click,
    dispatch: EventTarget.prototype.dispatchEvent,
    addListener: EventTarget.prototype.addEventListener,
    removeListener: EventTarget.prototype.removeEventListener,
    getAttribute: Element.prototype.getAttribute,
    setAttribute: Element.prototype.setAttribute,
    removeAttribute: Element.prototype.removeAttribute,
    EventCtor: Event,
    defaultPrevented: Object.getOwnPropertyDescriptor(Event.prototype, 'defaultPrevented')?.get || null,
    randomValues: typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function' ? crypto.getRandomValues.bind(crypto) : null,
    setTimer: setTimeout,
    clearTimer: clearTimeout,
  };

  // Early MAIN-world filter only; the authoritative activation check runs in the
  // ISOLATED world, whose navigator.userActivation the page cannot patch. This one
  // fails CLOSED: a missing or throwing getter counts as "possibly user-activated".
  const activationProto = typeof UserActivation === 'function' ? UserActivation.prototype : null;
  const getter = (name) => {
    const descriptor = activationProto ? Object.getOwnPropertyDescriptor(activationProto, name) : null;
    return descriptor && typeof descriptor.get === 'function' ? descriptor.get : null;
  };
  const isActiveGetter = getter('isActive');
  const hasBeenActiveGetter = getter('hasBeenActive');
  const activation = typeof navigator !== 'undefined' ? navigator.userActivation : null;
  const read = (get) => {
    if (!get || !activation) return true;
    try { return get.call(activation) !== false; } catch { return true; }
  };
  const hadActivationBeforeArm = read(hasBeenActiveGetter);
  const looksActivated = () => read(isActiveGetter) || (!hadActivationBeforeArm && read(hasBeenActiveGetter));

  const blobs = new Map();
  const oversized = new Set();
  let channel = null;
  let clickStarted = false;
  let active = true;
  let stopped = false;
  let tainted = false;
  let expiry = null;
  let relayUrl = '';

  const signal = (type, attrs = {}) => {
    if (!channel) return;
    for (const [name, value] of Object.entries(attrs)) original.setAttribute.call(channel, name, value);
    try { original.dispatch.call(channel, new original.EventCtor(type)); } catch { /* the ISOLATED world times out instead */ }
  };

  /**
   * Synchronous verdict from the ISOLATED world: true only when it is safe to hold
   * the download back. The ISOLATED world answers "clear" by cancelling this
   * cancelable check event, and only for the fresh nonce of this very check; any
   * other outcome (no listener, exception, no cancellation) lets the download
   * proceed natively. Both the dispatch return value and the defaultPrevented
   * getter (captured at arm time) must agree, so patching a single primitive such
   * as Element.prototype.getAttribute cannot fake a "clear".
   * This raises the bar but is not a boundary: page code that ran before arming
   * can patch every MAIN-world primitive. Such a page can only suppress its own
   * download (which it can always do without the extension); the ISOLATED world
   * still reports E_DOWNLOAD_AMBIGUOUS and accepts no bytes (docs section 5).
   */
  function isolatedAllows() {
    let nonce = '';
    try {
      if (original.randomValues) {
        nonce = Array.from(original.randomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
      }
    } catch { nonce = ''; }
    if (nonce.length !== 32) return false;
    let delivered = true;
    let cancelled = false;
    try {
      original.setAttribute.call(channel, 'data-check', nonce);
      const event = new original.EventCtor('cretli-check', { cancelable: true });
      delivered = original.dispatch.call(channel, event);
      cancelled = original.defaultPrevented ? original.defaultPrevented.call(event) === true : event.defaultPrevented === true;
    } catch {
      return false;
    } finally {
      try { original.removeAttribute.call(channel, 'data-check'); } catch { /* channel gone */ }
    }
    return delivered === false && cancelled;
  }

  /** Decides whether this activation is the agent's blob download; returns true when suppressed. */
  function intercept(anchor, event) {
    if (!active || stopped || !clickStarted || !channel) return false;
    if (!(anchor instanceof HTMLAnchorElement) || !anchor.hasAttribute('download')) return false;
    let href = '';
    try { href = String(anchor.href || ''); } catch { return false; }
    const blob = blobs.get(href);
    if (!blob && !oversized.has(href)) return false;
    if ((event && event.isTrusted === true) || tainted || looksActivated()) {
      // A real user may be behind this download: never hold it back.
      active = false;
      signal('cretli-error', { 'data-code': 'E_DOWNLOAD_AMBIGUOUS' });
      return false;
    }
    if (!blob) {
      active = false;
      signal('cretli-error', { 'data-code': 'E_LIMIT' });
      return false;
    }
    active = false;
    if (!isolatedAllows()) return false;
    blobs.clear();
    oversized.clear();
    let filename = 'document';
    try { filename = String(anchor.download || '').slice(0, 200) || 'document'; } catch { /* keep default */ }
    // A fresh URL for the kept Blob: the page may already have revoked its own one.
    try { relayUrl = original.create.call(URL, blob); } catch { relayUrl = ''; }
    if (!relayUrl) {
      signal('cretli-error', { 'data-code': 'E_TYPE' });
      return true;
    }
    signal('cretli-blob', { 'data-url': relayUrl, 'data-mime': String(blob.type || '').slice(0, 100), 'data-name': filename });
    return true;
  }

  const createObjectURL = function createObjectURL(value) {
    const url = original.create.apply(this, arguments);
    if (active && !stopped && clickStarted && value instanceof Blob && typeof url === 'string') {
      if (value.size > maxBytes) {
        if (oversized.size < maxBlobs) oversized.add(url);
      } else if (blobs.size < maxBlobs) {
        blobs.set(url, value);
      }
    }
    return url;
  };
  // HTMLElement.prototype.click is where click() lives, so this also covers
  // HTMLElement.prototype.click.call(detachedAnchor).
  const click = function click() {
    if (intercept(this, null)) return undefined;
    return original.click.apply(this, arguments);
  };
  // FileSaver.js-style a.dispatchEvent(new MouseEvent('click')), detached anchors included.
  const dispatchEvent = function dispatchEvent(event) {
    if (active && event && event.type === 'click' && event.isTrusted !== true && this instanceof HTMLAnchorElement && intercept(this, event)) {
      return false;
    }
    return original.dispatch.apply(this, arguments);
  };
  // Attached anchors clicked through a click reference the page cached before arming.
  const onWindowClick = (event) => {
    if (!active) return;
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
    const anchor = path.find((node) => node instanceof HTMLAnchorElement);
    if (anchor && intercept(anchor, event)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  const onGo = () => { clickStarted = true; };
  const onTaint = () => { tainted = true; };
  const onRelease = () => {
    if (!relayUrl) return;
    try { original.revoke.call(URL, relayUrl); } catch { /* already revoked */ }
    relayUrl = '';
  };
  const onStop = () => stop();

  function stop() {
    if (stopped) return false;
    stopped = true;
    active = false;
    if (URL.createObjectURL === createObjectURL) URL.createObjectURL = original.create;
    if (HTMLElement.prototype.click === click) HTMLElement.prototype.click = original.click;
    if (EventTarget.prototype.dispatchEvent === dispatchEvent) EventTarget.prototype.dispatchEvent = original.dispatch;
    original.removeListener.call(window, 'click', onWindowClick, true);
    original.removeListener.call(window, handoffEvent, onHandoff, true);
    if (channel) {
      for (const [type, fn] of channelListeners) original.removeListener.call(channel, type, fn);
      channel = null;
    }
    onRelease();
    blobs.clear();
    oversized.clear();
    if (expiry !== null) original.clearTimer.call(window, expiry);
    return true;
  }

  const channelListeners = [['cretli-go', onGo], ['cretli-taint', onTaint], ['cretli-release', onRelease], ['cretli-stop', onStop]];
  // One-shot: the first hand-off wins; the ISOLATED side only accepts a link
  // acknowledged on its own private node, so a foreign node fails closed.
  function onHandoff(event) {
    original.removeListener.call(window, handoffEvent, onHandoff, true);
    const node = event && event.relatedTarget;
    if (channel || stopped || !(node instanceof Element) || node.isConnected) return;
    channel = node;
    for (const [type, fn] of channelListeners) original.addListener.call(channel, type, fn);
    signal('cretli-ready');
  }

  URL.createObjectURL = createObjectURL;
  HTMLElement.prototype.click = click;
  EventTarget.prototype.dispatchEvent = dispatchEvent;
  original.addListener.call(window, 'click', onWindowClick, true);
  original.addListener.call(window, handoffEvent, onHandoff, true);
  // Self-removal if nobody disarms (worker restart, closed socket, lost content script).
  expiry = original.setTimer.call(window, () => stop(), expireMs);
  return { ok: true, hadActivationBeforeArm };
}
