// Injected on demand (chrome.scripting) into tabs of approved domains only.
// Reads link candidates, page text/wireframes, and interacts with elements via
// CSS selectors or document-scoped refs (fill, click, type_text, scroll, wait_for).
// Never reads form values, passwords, cookies, or storage, never types into password
// fields, and never executes anything derived from page text.
(() => {
  if (globalThis.__cretliExt) return;
  const DOC_HINT = /\.(pdf|csv)(\?|#|$)/i;
  // Document-scoped ref: e<8-hex-generation>-<sequence> so stale refs from another
  // document or tab never alias elements in the current document.
  const REF_RE = /^e[0-9a-f]{8}-[1-9]\d*$/;
  const CHOICE_INPUT = 'input[type="radio"], input[type="checkbox"]';
  const CHOICE_HOST = 'material-radio, material-checkbox, [role="radio"], [role="checkbox"], [role="option"]';
  const DEFAULT_ELEM_QUERY = 'input, textarea, select, button, [role="button"], [role="combobox"], ' + CHOICE_HOST;
  const ELEM_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON']);
  const ELEM_ROLES = new Set(['button', 'combobox', 'option', 'radio', 'checkbox']);

  function cssEscape(value) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(String(value));
    }
    return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  function queryAll(selector, root = document) {
    return globalThis.__cretliPageRead?.queryAll
      ? globalThis.__cretliPageRead.queryAll(selector, root)
      : root.querySelectorAll(selector);
  }

  function safeText(el) {
    return globalThis.__cretliPageRead?.safeText
      ? globalThis.__cretliPageRead.safeText(el)
      : String(el?.innerText ?? el?.textContent ?? '');
  }

  function cssPath(el) {
    if (el.id && queryAll(`#${cssEscape(el.id)}`).length === 1) return `#${cssEscape(el.id)}`;
    const root = el.getRootNode?.() || document;
    const parts = [];
    for (let node = el; node && node.nodeType === 1 && node !== document.body; node = node.parentElement) {
      const parent = node.parentNode || node.parentElement;
      const same = parent?.children ? [...parent.children].filter((c) => c.tagName === node.tagName) : [];
      parts.unshift(`${node.tagName.toLowerCase()}${same.length > 1 ? `:nth-of-type(${same.indexOf(node) + 1})` : ''}`);
    }
    return root.host ? parts.join(' > ') : `body > ${parts.join(' > ')}`;
  }

  function regex(pattern) {
    try { return pattern ? new RegExp(pattern, 'i') : null; } catch { return null; }
  }

  // Document-scoped element ref map: invalidated on navigation, pagehide, or detachment.
  function currentUrl() {
    return String(globalThis.location?.href || document?.URL || '');
  }

  function createRefGeneration(prev = '') {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      let hex = '';
      if (globalThis.crypto?.getRandomValues) {
        const buf = new Uint32Array(1);
        globalThis.crypto.getRandomValues(buf);
        hex = buf[0].toString(16).padStart(8, '0');
      } else {
        hex = Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0');
      }
      if (hex !== prev) return hex;
    }
    return ((parseInt(prev || '0', 16) + 1) >>> 0).toString(16).padStart(8, '0');
  }

  let refDoc = typeof document !== 'undefined' ? document : null;
  let refUrl = currentUrl();
  let refGen = createRefGeneration();
  let refCounter = 0;
  let refMap = new Map();
  let elToRef = new WeakMap();

  function resetRefs() {
    refMap = new Map();
    elToRef = new WeakMap();
    refDoc = typeof document !== 'undefined' ? document : null;
    refUrl = currentUrl();
    refGen = createRefGeneration(refGen);
    refCounter = 0;
  }

  function ensureRefScope() {
    const doc = typeof document !== 'undefined' ? document : null;
    const url = currentUrl();
    if (doc !== refDoc || url !== refUrl) {
      resetRefs();
      return false;
    }
    return true;
  }

  function registerRef(el) {
    ensureRefScope();
    const existing = elToRef.get(el);
    if (existing && refMap.get(existing) === el) return existing;
    refCounter += 1;
    const ref = `e${refGen}-${refCounter}`;
    refMap.set(ref, el);
    elToRef.set(el, ref);
    return ref;
  }

  function resolveRef(ref) {
    if (typeof ref !== 'string' || !REF_RE.test(ref)) return { error: 'E_STALE_REF' };
    if (!ensureRefScope()) return { error: 'E_STALE_REF' };
    const el = refMap.get(ref);
    if (!el) return { error: 'E_STALE_REF' };
    if (el.isConnected === false) {
      refMap.delete(ref);
      return { error: 'E_STALE_REF' };
    }
    if (typeof document?.contains === 'function' && !(el.getRootNode ? el.getRootNode({ composed: true }) === document : document.contains(el))) {
      refMap.delete(ref);
      return { error: 'E_STALE_REF' };
    }
    return { el };
  }

  function resolveTarget({ selector, ref }) {
    const hasSelector = typeof selector === 'string' && selector.trim().length > 0;
    const hasRef = typeof ref === 'string' && ref.trim().length > 0;
    if (hasSelector && hasRef) return { error: 'E_SELECTOR' };
    if (!hasSelector && !hasRef) return { error: 'E_SELECTOR' };
    if (hasRef) {
      const trimmed = ref.trim();
      const resolved = resolveRef(trimmed);
      if (resolved.error) return resolved;
      return { el: resolved.el, ref: trimmed };
    }
    const trimmed = selector.trim();
    let nodes;
    try { nodes = queryAll(trimmed); } catch { return { error: 'E_SELECTOR' }; }
    if (nodes.length !== 1) return { error: 'E_SELECTOR' };
    return { el: nodes[0], selector: trimmed };
  }

  function matchesDefaultElem(el) {
    if (!el || el.nodeType !== 1) return false;
    if (typeof el.matches === 'function') {
      try { return el.matches(DEFAULT_ELEM_QUERY); } catch { /* fallback below */ }
    }
    const tag = String(el.tagName || '').toUpperCase();
    if (ELEM_TAGS.has(tag)) return true;
    const role = String(el.getAttribute?.('role') || '').toLowerCase();
    return ELEM_ROLES.has(role);
  }

  const BUTTON_SELECTOR = 'button, [role="button"], material-button, input[type="submit"], input[type="button"]';
  // Keep the original input for state checks even when the visible control handles the click.
  function choiceControl(el) {
    if (el.matches?.(CHOICE_INPUT)) {
      const host = el.parentElement?.closest(CHOICE_HOST) || el.getRootNode?.().host?.closest(CHOICE_HOST);
      const canHit = (node) => node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
        && getComputedStyle(node).pointerEvents !== 'none';
      const box = el.getBoundingClientRect();
      let visible = el;
      if (host && canHit(host)) visible = host;
      else if (box.width <= 1 || box.height <= 1 || !canHit(el)) {
        visible = Array.from(el.labels || []).find(canHit) || el;
      }
      return { input: el, host, visible };
    }
    if (el.matches?.(CHOICE_HOST)) {
      const inputs = el.querySelectorAll(CHOICE_INPUT);
      return { input: inputs.length === 1 ? inputs[0] : null, host: el, visible: el };
    }
    return null;
  }

  function controlState(el, choice) {
    const state = {};
    if (choice?.input?.isConnected) state.checked = choice.input.checked;
    for (const key of ['aria-checked', 'aria-disabled', 'aria-expanded', 'aria-selected']) {
      const value = choice?.host?.getAttribute(key) ?? el.getAttribute?.(key) ?? choice?.input?.getAttribute(key);
      if (value === 'true' || value === 'false' || (key === 'aria-checked' && value === 'mixed')) state[key] = value;
    }
    return state;
  }

  function disabledReason(el, choice) {
    for (const node of [el, choice?.input, choice?.host, choice?.visible]) {
      if (!node) continue;
      if (node.disabled || node.matches?.(':disabled, [disabled]')) return 'disabled';
      if (node.getAttribute?.('aria-disabled') === 'true' || node.closest?.('[aria-disabled="true"]')) return 'aria_disabled';
    }
    return '';
  }

  const clickChecks = new Map();
  function observeClick(el, id, choice, trusted = false) {
    let received = false;
    const onClick = (event) => {
      if (event.isTrusted && event.composedPath().includes(el)) received = true;
    };
    if (trusted) el.addEventListener('click', onClick, true);
    const before = choice && controlState(el, choice);
    const href = location.href;
    let changed = false;
    const observer = new MutationObserver(() => { changed = true; });
    const options = { subtree: true, childList: true, characterData: true, attributes: true };
    observer.observe(document, options);
    const root = el.getRootNode();
    if (root !== document) observer.observe(root, options);
    const timer = setTimeout(() => finish(), 5000);
    function finish() {
      clearTimeout(timer);
      clickChecks.delete(id);
      observer.disconnect();
      const effect = location.href !== href ? 'navigation' : changed ? 'dom' : 'none';
      if (trusted) el.removeEventListener('click', onClick, true);
      const report = trusted ? { effect, target_received: received } : { effect };
      if (!choice) return trusted ? report : effect;
      if (!el.isConnected || (choice.input && !choice.input.isConnected)) return report;
      const after = controlState(el, choice);
      const key = ['aria-checked', 'aria-selected', 'checked'].find((name) => name in before && name in after);
      return { ...report, ...after, ...(key ? { selection_changed: before[key] !== after[key] } : {}) };
    }
    clickChecks.set(id, finish);
  }

  function performClick(target, navOnly, checkId, nativeButton = false, hoverOnly = false) {
    const choice = !navOnly && checkId ? choiceControl(target.el) : null;
    const el = choice?.visible || target.el;
    // Keep self-origin navigation and armed downloads on the original single-click path.
    if (navOnly && !el.hasAttribute?.('data-agent-nav')) return { error: 'E_SELF_RESTRICTED' };
    const reason = disabledReason(el, choice);
    if (reason) return { error: 'E_NOT_CLICKABLE', reason };
    el.scrollIntoView?.({ block: 'center', behavior: 'instant' });
    const where = target.ref ? { ref: target.ref } : { selector: target.selector };
    if (!navOnly && checkId && el.getBoundingClientRect) {
      where.observing = true;
      const box = el.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      if (!box.width || !box.height) return { error: 'E_NOT_CLICKABLE', reason: 'zero_box' };
      if (nativeButton) {
        if (!choice && !el.matches(BUTTON_SELECTOR)) return { error: 'E_STALE_REF' };
        // Move the agent badge (glow.js) away so the input cannot land on its Stop button.
        // The point is kept too, for a badge that is painted only after this hit test.
        globalThis.__cretliAgentAvoidPoint = { x, y };
        globalThis.__cretliAgentGlowDodge?.(x, y);
        // Check the actual hit through every shadow boundary before sending tab-wide input.
        let node = el;
        while (node) {
          const root = node.getRootNode();
          const hit = root.elementFromPoint(x, y);
          // A terms label can contain a separate link. Never activate that link instead.
          const inner = choice && hit?.closest('a[href], button, input, select, textarea, [role="button"]');
          if (!node.contains(hit) || hit.matches('iframe, object, embed')
            || (inner && node.contains(inner) && inner !== node && inner !== choice.input)) {
            return { error: 'E_NOT_CLICKABLE', reason: 'covered', hit_tag: hit?.localName };
          }
          node = root.host;
        }
        if (hoverOnly) return { point: { x, y }, hoverRef: registerRef(target.el) };
        observeClick(el, checkId, choice, true);
        return { point: { x, y }, ...where };
      }
      observeClick(el, checkId, choice);
      const emit = (type, buttons = 0) => {
        const pointer = type.startsWith('pointer') || type === 'click';
        const EventClass = pointer ? PointerEvent : MouseEvent;
        const enter = type.endsWith('enter');
        return el.dispatchEvent(new EventClass(type, {
          view: window, bubbles: !enter, composed: !enter, cancelable: !enter,
          clientX: x, clientY: y, button: 0, buttons, pointerId: 1, pointerType: 'mouse',
          isPrimary: true, detail: /^(mousedown|mouseup|click)$/.test(type) ? 1 : 0,
        }));
      };
      for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']) emit(type);
      const mouse = emit('pointerdown', 1);
      if (mouse && emit('mousedown', 1)) el.focus?.({ preventScroll: true });
      emit('pointerup');
      if (mouse) emit('mouseup');
      if (el.isConnected && !el.matches(':disabled')) emit('click');
      else return { clicked: false, ...where };
    } else {
      el.click();
    }
    return { clicked: true, ...where };
  }

  // --- Blob download capture for `click` with expect_download (docs section 5) ---
  // The ISOLATED world owns every security decision of the capture:
  // - It creates the private channel: a detached element that is never attached to
  //   the document. Its reference reaches the MAIN hook once, as `relatedTarget` of
  //   a one-shot event whose random name only the worker's arguments carry; after
  //   that, events dispatched on the detached node are invisible to page code (no
  //   propagation, no global, no window.postMessage, no token in the page).
  // - It is the authoritative user-activation check: this world's
  //   navigator.userActivation is a separate wrapper the page cannot patch. The MAIN
  //   hook asks synchronously ('cretli-check') before holding a download back.
  // - Trusted-event listeners (capture phase on document and window) taint the whole
  //   command. Page listeners registered earlier can stopImmediatePropagation and
  //   hide an event from them; that is exactly why the activation check is
  //   authoritative and these listeners are only a second layer.
  const TAINT_EVENTS = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'keydown', 'keyup', 'touchstart', 'submit'];
  const PAGE_ERRORS = new Set(['E_DOWNLOAD_AMBIGUOUS', 'E_LIMIT', 'E_TYPE']);
  const downloadArms = new Map();

  function bytesToBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }

  function sameOriginBlobUrl(url) {
    if (typeof url !== 'string' || !url.startsWith('blob:')) return false;
    try {
      const inner = new URL(url.slice(5));
      const own = String(location.origin || '');
      return inner.origin !== 'null' && own !== 'null' && inner.origin === own;
    } catch { return false; }
  }

  function readActivation() {
    const ua = typeof navigator !== 'undefined' ? navigator.userActivation : null;
    if (!ua) return null;
    try { return { isActive: ua.isActive === true, hasBeenActive: ua.hasBeenActive === true }; } catch { return null; }
  }

  function disarmDownload(token) {
    const arm = downloadArms.get(token);
    if (!arm) return false;
    downloadArms.delete(token);
    arm.done = true;
    for (const target of [document, window]) {
      for (const type of TAINT_EVENTS) target.removeEventListener(type, arm.onTrusted, true);
    }
    // Restores the MAIN-world prototypes (the hook listens on the private channel).
    try { arm.channel.dispatchEvent(new Event('cretli-stop')); } catch { /* MAIN hook already gone */ }
    for (const [type, fn] of arm.channelListeners) arm.channel.removeEventListener(type, fn);
    clearTimeout(arm.expiry);
    return true;
  }

  function armDownload({ token, maxBytes, chunkBytes, expireMs } = {}) {
    if (typeof token !== 'string' || !/^[0-9a-f]{48}$/.test(token)) return { error: 'E_INTERNAL' };
    const limit = Number.isInteger(maxBytes) && maxBytes > 0 ? Math.min(maxBytes, 20 * 1024 * 1024) : 20 * 1024 * 1024;
    const chunk = Number.isInteger(chunkBytes) && chunkBytes > 0 ? Math.min(chunkBytes, 512 * 1024) : 512 * 1024;
    // One armed command per document: a leftover arm (worker restart) is dropped,
    // which also stops its MAIN hook before a new one wraps the prototypes.
    for (const other of [...downloadArms.keys()]) disarmDownload(other);
    const baseline = readActivation();
    const arm = {
      token, channel: document.createElement('span'), channelListeners: [], seenNonces: new Set(), linked: false, go: false,
      approved: false, captured: false, tainted: false, reported: false, done: false, onTrusted: null, expiry: null,
      // Without a readable activation state nothing is ever captured (fail closed).
      hadActivation: baseline ? baseline.hasBeenActive : true, activationKnown: !!baseline,
    };
    const report = (payload) => Promise.resolve()
      .then(() => chrome.runtime.sendMessage({ ...payload, token }))
      .catch(() => null);
    const reportError = (code) => {
      if (arm.reported || arm.done) return;
      arm.reported = true;
      void report({ type: 'cretli.blob.error', code });
    };
    const userActivated = () => {
      const now = readActivation();
      if (!arm.activationKnown || !now) return true;
      return now.isActive || (!arm.hadActivation && now.hasBeenActive);
    };
    const onChannel = (type, fn) => {
      arm.channel.addEventListener(type, fn);
      arm.channelListeners.push([type, fn]);
    };
    onChannel('cretli-ready', () => { arm.linked = true; });
    // The answer is the cancellation of this event (see blob-hook.js), never an
    // attribute the MAIN world reads back. Only a fresh 32-hex nonce is answered.
    onChannel('cretli-check', (event) => {
      const nonce = arm.channel.getAttribute('data-check') || '';
      const fresh = /^[0-9a-f]{32}$/.test(nonce) && !arm.seenNonces.has(nonce);
      if (fresh) arm.seenNonces.add(nonce);
      const clear = fresh && arm.linked && arm.go && !arm.done && !arm.captured && !arm.approved && !arm.tainted && !userActivated();
      if (clear) {
        arm.approved = true;
        event.preventDefault();
        return;
      }
      // Invariant: whenever this world denies, the command ends with
      // E_DOWNLOAD_AMBIGUOUS and no bytes are accepted afterwards (approved stays false).
      if (!arm.captured) reportError('E_DOWNLOAD_AMBIGUOUS');
    });
    onChannel('cretli-error', () => {
      const code = arm.channel.getAttribute('data-code');
      arm.channel.removeAttribute('data-code');
      if (!arm.linked || arm.captured) return;
      reportError(PAGE_ERRORS.has(code) ? code : 'E_INTERNAL');
    });
    onChannel('cretli-blob', () => {
      const url = arm.channel.getAttribute('data-url') || '';
      const mime = String(arm.channel.getAttribute('data-mime') || '').slice(0, 100);
      const filename = String(arm.channel.getAttribute('data-name') || 'document').slice(0, 200);
      for (const name of ['data-url', 'data-mime', 'data-name']) arm.channel.removeAttribute(name);
      // Only the single transfer this world approved a moment ago.
      if (!arm.approved || arm.captured || arm.done) return;
      arm.captured = true;
      // Only a blob: URL of this document's own (non-opaque) origin is fetched.
      if (!sameOriginBlobUrl(url)) { reportError('E_TYPE'); return; }
      if (arm.tainted || userActivated()) { reportError('E_DOWNLOAD_AMBIGUOUS'); return; }
      void (async () => {
        let bytes;
        try {
          const blob = await (await fetch(url)).blob();
          if (blob.size > limit) { reportError('E_LIMIT'); return; }
          bytes = new Uint8Array(await blob.arrayBuffer());
        } catch {
          reportError('E_TYPE');
          return;
        } finally {
          try { arm.channel.dispatchEvent(new Event('cretli-release')); } catch { /* MAIN hook gone */ }
        }
        if (arm.done) return;
        const begun = await report({ type: 'cretli.blob.begin', size: bytes.length, mime, filename });
        if (!begun?.ok) return;
        for (let at = 0, index = 0; at < bytes.length; at += chunk, index += 1) {
          if (arm.done) return;
          const sent = await report({ type: 'cretli.blob.chunk', index, data: bytesToBase64(bytes.subarray(at, at + chunk)) });
          if (!sent?.ok) return;
        }
        // Re-read the activation right before reporting success.
        if (arm.done) return;
        if (arm.tainted || userActivated()) { reportError('E_DOWNLOAD_AMBIGUOUS'); return; }
        await report({ type: 'cretli.blob.end' });
      })();
    });
    arm.onTrusted = (event) => {
      if (event.isTrusted !== true || arm.done || arm.tainted) return;
      arm.tainted = true;
      // Synchronous hand-off to the MAIN hook so a later a.click() in this command is not held back.
      try { arm.channel.dispatchEvent(new Event('cretli-taint')); } catch { /* the report below still ends the command */ }
      if (!arm.captured) reportError('E_DOWNLOAD_AMBIGUOUS');
    };
    for (const target of [document, window]) {
      for (const type of TAINT_EVENTS) target.addEventListener(type, arm.onTrusted, true);
    }
    const lifetime = Number.isInteger(expireMs) && expireMs > 0 ? Math.min(expireMs, 120000) : 65000;
    arm.expiry = setTimeout(() => disarmDownload(token), lifetime);
    downloadArms.set(token, arm);
    return { armed: true };
  }

  /** Hands the private channel to the MAIN hook armed with `handoffEvent` (see blob-hook.js). */
  function linkDownload({ token, handoffEvent } = {}) {
    const arm = downloadArms.get(token);
    if (!arm || arm.done || arm.linked) return { error: 'E_INTERNAL' };
    if (typeof handoffEvent !== 'string' || !/^cretli-handoff-[0-9a-f]{48}$/.test(handoffEvent)) return { error: 'E_INTERNAL' };
    try { window.dispatchEvent(new MouseEvent(handoffEvent, { relatedTarget: arm.channel })); } catch { return { error: 'E_INTERNAL' }; }
    // `cretli-ready` arrives synchronously on our own node only if the MAIN hook took it.
    return arm.linked ? { linked: true } : { error: 'E_INTERNAL' };
  }

  globalThis.addEventListener?.('pagehide', () => {
    for (const token of [...downloadArms.keys()]) disarmDownload(token);
    dropAllUploadSessions();
  });

  globalThis.addEventListener?.('pagehide', resetRefs);

  // --- User stop (docs section 5): a real Escape key press in the agent tab stops the agent ---
  // This listener lives in the ISOLATED world, so page script can neither remove it nor
  // read it. Only trusted input counts: an Escape created by page script or by the
  // extension's own synthetic typing has isTrusted === false and is ignored. The worker
  // additionally accepts the stop only from the main frame of an agent tab, and there is
  // no message from here that could resume the agent.
  function onStopKey(event) {
    if (!event || event.isTrusted !== true || event.key !== 'Escape' || event.repeat === true) return;
    try {
      const sent = chrome.runtime.sendMessage({ type: 'cretli-worker-command', command: 'stop-agent', source: 'esc' });
      sent?.catch?.(() => {});
    } catch { /* Worker restarting: the popup and the glow badge still stop the agent. */ }
  }
  globalThis.addEventListener?.('keydown', onStopKey, true);

  // --- type_text, scroll and wait_for (docs section 4) ---
  // type_text dispatches keydown / keypress / beforeinput / input / keyup per character,
  // like a real keyboard, and writes the value through the native prototype setter so
  // React-style value trackers notice it. Every event it creates has isTrusted === false,
  // so a typed Escape never triggers the user stop above.
  //
  // Password guard (E_FIELD_FORBIDDEN), checked before focus, after focus, before every
  // step and again right before each insertion (page handlers may flip a field's type):
  // - the target is an <input> whose type attribute or property is "password";
  // - the target has an autocomplete attribute containing "password";
  // - the target contains such a field in its light DOM or open shadow root;
  // - after focus, the deeply focused element (through open shadow roots) is such a field.
  // Targets are resolved only in this main-frame document (selectors and refs do not
  // pierce iframes; open shadow roots are supported), so fields inside iframes are unreachable.
  const TYPE_MAX_CHARS = 2000;
  const TYPE_MAX_KEYS = 50;
  const SPECIAL_KEYS = new Map([
    ['Enter', { code: 'Enter', keyCode: 13 }],
    ['Tab', { code: 'Tab', keyCode: 9 }],
    ['Escape', { code: 'Escape', keyCode: 27 }],
    ['Backspace', { code: 'Backspace', keyCode: 8 }],
    ['ArrowLeft', { code: 'ArrowLeft', keyCode: 37 }],
    ['ArrowUp', { code: 'ArrowUp', keyCode: 38 }],
    ['ArrowRight', { code: 'ArrowRight', keyCode: 39 }],
    ['ArrowDown', { code: 'ArrowDown', keyCode: 40 }],
  ]);
  const TEXT_INPUT_TYPES = new Set(['', 'text', 'search', 'email', 'url', 'tel', 'number']);
  const PASSWORD_QUERY = 'input[type="password" i], [autocomplete*="password" i]';

  function isPasswordField(el) {
    if (!el || el.nodeType !== 1) return false;
    if (String(el.getAttribute?.('autocomplete') || '').toLowerCase().includes('password')) return true;
    if (String(el.tagName || '').toUpperCase() !== 'INPUT') return false;
    return String(el.getAttribute?.('type') || '').toLowerCase() === 'password' || String(el.type || '').toLowerCase() === 'password';
  }

  function containsPasswordField(el) {
    if (globalThis.__cretliPageRead?.queryAll) {
      try { return queryAll(PASSWORD_QUERY, el).length > 0; } catch { return true; }
    }
    for (const root of [el, globalThis.__cretliPageRead?.shadowOf?.(el) || el?.shadowRoot]) {
      if (!root || typeof root.querySelector !== 'function') continue;
      try {
        if (root.querySelector(PASSWORD_QUERY)) return true;
      } catch { return true; } // A failing query cannot prove the subtree is safe.
    }
    return false;
  }

  function deepActiveElement() {
    let active = document.activeElement || null;
    const shadowOf = (node) => globalThis.__cretliPageRead?.shadowOf?.(node) || node?.shadowRoot;
    for (let depth = 0; depth < 32 && shadowOf(active)?.activeElement; depth += 1) active = shadowOf(active).activeElement;
    return active;
  }

  function typingForbidden(el, afterFocus) {
    if (isPasswordField(el) || containsPasswordField(el)) return true;
    return afterFocus === true && isPasswordField(deepActiveElement());
  }

  function textFieldKind(el) {
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA') return 'textarea';
    if (tag === 'INPUT') {
      const type = String(el.getAttribute?.('type') || el.type || '').toLowerCase();
      return TEXT_INPUT_TYPES.has(type) ? 'input' : '';
    }
    return el.isContentEditable === true ? 'editable' : '';
  }

  function isWritable(el, kind) {
    if (!kind) return false;
    if (kind === 'editable') return true;
    return el.disabled !== true && el.readOnly !== true;
  }

  function nativeValueSetter(el) {
    const tag = String(el.tagName || '').toUpperCase();
    const ctor = tag === 'TEXTAREA' ? globalThis.HTMLTextAreaElement : tag === 'INPUT' ? globalThis.HTMLInputElement : null;
    return ctor?.prototype ? Object.getOwnPropertyDescriptor(ctor.prototype, 'value')?.set || null : null;
  }

  function fieldSelection(el) {
    const value = String(el.value ?? '');
    let start = value.length;
    let end = value.length;
    try {
      if (Number.isInteger(el.selectionStart) && Number.isInteger(el.selectionEnd)) {
        start = el.selectionStart;
        end = el.selectionEnd;
      }
    } catch { /* email/number inputs have no selection API: append at the end */ }
    start = Math.max(0, Math.min(start, value.length));
    end = Math.max(start, Math.min(end, value.length));
    return { value, start, end };
  }

  function writeField(el, next, caret) {
    const setter = nativeValueSetter(el);
    if (setter) setter.call(el, next);
    else el.value = next;
    try { el.setSelectionRange?.(caret, caret); } catch { /* no selection API */ }
  }

  /** Inserts `data` (or deletes one character backward when data is null) in a contenteditable. */
  function editRich(el, data) {
    const selection = globalThis.getSelection?.();
    let range = selection && selection.rangeCount ? selection.getRangeAt(0) : null;
    if (!range || !el.contains?.(range.commonAncestorContainer)) {
      range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
    }
    if (data === null) {
      if (range.collapsed && selection?.modify) {
        selection.removeAllRanges();
        selection.addRange(range);
        selection.modify('extend', 'backward', 'character');
        range = selection.getRangeAt(0);
      }
      range.deleteContents();
    } else {
      range.deleteContents();
      const node = data === '\n' ? document.createElement('br') : document.createTextNode(data);
      range.insertNode(node);
      range.setStartAfter(node);
      range.collapse(true);
    }
    if (selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
  }

  function keyInit(key, extra = {}) {
    const special = SPECIAL_KEYS.get(key);
    let code = special?.code || '';
    if (!special) {
      if (/^[a-z]$/i.test(key)) code = `Key${key.toUpperCase()}`;
      else if (/^[0-9]$/.test(key)) code = `Digit${key}`;
      else if (key === ' ') code = 'Space';
    }
    const keyCode = special?.keyCode || (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
    return { key, code, keyCode, which: keyCode, bubbles: true, cancelable: true, composed: true, ...extra };
  }

  /** Dispatches one synthetic event; returns false when a listener cancelled it. */
  function fire(el, type, init) {
    const Ctor = type === 'beforeinput' || type === 'input'
      ? (typeof InputEvent === 'function' ? InputEvent : Event)
      : (typeof KeyboardEvent === 'function' ? KeyboardEvent : Event);
    return el.dispatchEvent(new Ctor(type, init));
  }

  /** beforeinput -> edit -> input; the edit is skipped when beforeinput is cancelled. */
  function applyEdit(el, kind, inputType, data) {
    if (!isWritable(el, kind)) return true;
    if (!fire(el, 'beforeinput', { inputType, data, bubbles: true, cancelable: true, composed: true })) return true;
    // A beforeinput handler may have turned the field into a password field.
    if (typingForbidden(el, true)) return false;
    if (kind === 'editable') {
      editRich(el, inputType === 'deleteContentBackward' ? null : data);
    } else {
      const { value, start, end } = fieldSelection(el);
      if (inputType === 'deleteContentBackward') {
        if (start === end && start === 0) return true;
        let from = start === end ? start - 1 : start;
        // Never split a surrogate pair.
        if (start === end && from > 0 && /[\udc00-\udfff]/.test(value[from]) && /[\ud800-\udbff]/.test(value[from - 1])) from -= 1;
        writeField(el, value.slice(0, from) + value.slice(end), from);
      } else {
        writeField(el, value.slice(0, start) + data + value.slice(end), start + data.length);
      }
    }
    fire(el, 'input', { inputType, data, bubbles: true, cancelable: false, composed: true });
    return true;
  }

  /** One printable character: keydown, keypress, beforeinput, input, keyup. */
  function typeChar(el, kind, ch) {
    const init = keyInit(ch);
    if (fire(el, 'keydown', init) && fire(el, 'keypress', { ...init, charCode: ch.codePointAt(0) })) {
      if (typingForbidden(el, true)) return false;
      if (!applyEdit(el, kind, 'insertText', ch)) return false;
    }
    fire(el, 'keyup', init);
    return true;
  }

  /** One whitelisted special key. Enter never submits a form implicitly and Tab never moves focus. */
  function pressKey(el, kind, key) {
    const init = keyInit(key);
    if (fire(el, 'keydown', init)) {
      if (typingForbidden(el, true)) return false;
      if (key === 'Enter') {
        if (fire(el, 'keypress', { ...init, charCode: 13 }) && kind && kind !== 'input') {
          if (!applyEdit(el, kind, 'insertLineBreak', '\n')) return false;
        }
      } else if (key === 'Backspace') {
        if (!applyEdit(el, kind, 'deleteContentBackward', null)) return false;
      } else if ((key === 'ArrowLeft' || key === 'ArrowRight') && (kind === 'input' || kind === 'textarea')) {
        const { value, start, end } = fieldSelection(el);
        const caret = start !== end ? (key === 'ArrowLeft' ? start : end) : Math.max(0, Math.min(value.length, start + (key === 'ArrowLeft' ? -1 : 1)));
        try { el.setSelectionRange?.(caret, caret); } catch { /* no selection API */ }
      }
    }
    fire(el, 'keyup', init);
    return true;
  }

  /** Empties a text field or contenteditable the way a user would (select all, delete), with beforeinput/input events. */
  function clearField(el, kind) {
    if (!isWritable(el, kind)) return false;
    if (!fire(el, 'beforeinput', { inputType: 'deleteContent', data: null, bubbles: true, cancelable: true, composed: true })) return false;
    if (typingForbidden(el, true)) return false;
    if (kind === 'editable') {
      const range = document.createRange();
      range.selectNodeContents(el);
      range.deleteContents();
      const selection = globalThis.getSelection?.();
      if (selection) { selection.removeAllRanges(); selection.addRange(range); }
    } else {
      writeField(el, '', 0);
    }
    fire(el, 'input', { inputType: 'deleteContent', data: null, bubbles: true, cancelable: false, composed: true });
    return true;
  }

  function typeText({ selector, ref, text = '', keys = [], clear = false } = {}) {
    if (typeof text !== 'string' || !Array.isArray(keys) || typeof clear !== 'boolean') return { error: 'E_INVALID_ARGS' };
    const chars = Array.from(text.replace(/\r\n?/g, '\n'));
    if (chars.length > TYPE_MAX_CHARS || keys.length > TYPE_MAX_KEYS) return { error: 'E_LIMIT' };
    if (!chars.length && !keys.length && !clear) return { error: 'E_INVALID_ARGS' };
    if (chars.some((ch) => ch !== '\n' && (ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f))) return { error: 'E_INVALID_ARGS' };
    if (keys.some((key) => typeof key !== 'string' || !SPECIAL_KEYS.has(key))) return { error: 'E_INVALID_ARGS' };
    const target = resolveTarget({ selector, ref });
    if (target.error) return target;
    const el = target.el;
    if (typingForbidden(el, false)) return { error: 'E_FIELD_FORBIDDEN' };
    try { el.focus?.({ preventScroll: true }); } catch { /* not focusable: events still go to the target */ }
    if (typingForbidden(el, true)) return { error: 'E_FIELD_FORBIDDEN' };
    const kind = textFieldKind(el);
    if (clear && !clearField(el, kind)) return { error: 'E_FIELD_FORBIDDEN' };
    const steps = [...chars.map((ch) => (ch === '\n' ? { key: 'Enter' } : { ch })), ...keys.map((key) => ({ key }))];
    for (const step of steps) {
      if (el.isConnected === false) return { error: 'E_STALE_REF' };
      if (typingForbidden(el, true)) return { error: 'E_FIELD_FORBIDDEN' };
      const done = step.ch ? typeChar(el, kind, step.ch) : pressKey(el, kind, step.key);
      if (!done) return { error: 'E_FIELD_FORBIDDEN' };
    }
    return { typed: chars.length, keys: keys.length, ...(clear ? { cleared: true } : {}), ...(target.ref ? { ref: target.ref } : { selector: target.selector }) };
  }

  function scrollReport(kind, box, target) {
    const page = kind === 'page';
    const x = page ? Number(globalThis.scrollX ?? box?.scrollLeft ?? 0) : Number(box.scrollLeft || 0);
    const y = page ? Number(globalThis.scrollY ?? box?.scrollTop ?? 0) : Number(box.scrollTop || 0);
    const height = Number(box?.scrollHeight || 0);
    const viewport = page ? Number(globalThis.innerHeight || box?.clientHeight || 0) : Number(box.clientHeight || 0);
    return {
      scrolled: true, target: kind, x: Math.round(x), y: Math.round(y), height: Math.round(height),
      viewport_height: Math.round(viewport), at_end: y + viewport >= height - 2,
      ...(target ? (target.ref ? { ref: target.ref } : { selector: target.selector }) : {}),
    };
  }

  /**
   * Scrolls the page or one element: a target alone is scrolled into view; `to`
   * ("top"/"bottom") or `delta_y` scroll the page, or the target's own content when
   * a target is given (for lists that lazy-load inside a scroll container).
   */
  function scrollPage({ selector, ref, to, delta_y: deltaY } = {}) {
    const hasTarget = (typeof selector === 'string' && selector.trim()) || (typeof ref === 'string' && ref.trim());
    const target = hasTarget ? resolveTarget({ selector, ref }) : null;
    if (target?.error) return target;
    const page = document.scrollingElement || document.documentElement;
    if (target && to === undefined && deltaY === undefined) {
      target.el.scrollIntoView?.({ block: 'center', inline: 'nearest', behavior: 'instant' });
      return scrollReport('page', page, target);
    }
    const box = target ? target.el : page;
    const current = target ? Number(box.scrollTop || 0) : Number(globalThis.scrollY ?? page?.scrollTop ?? 0);
    let top;
    if (to === 'bottom') top = Number(box?.scrollHeight || 0);
    else if (to === 'top') top = 0;
    else if (Number.isInteger(deltaY)) top = current + deltaY;
    else return { error: 'E_INVALID_ARGS' };
    top = Math.max(0, top);
    if (target) {
      if (typeof box.scrollTo === 'function') box.scrollTo({ top, behavior: 'instant' });
      else box.scrollTop = top;
    } else {
      globalThis.scrollTo?.({ top, left: Number(globalThis.scrollX || 0), behavior: 'instant' });
    }
    return scrollReport(target ? 'element' : 'page', box, target);
  }

  /**
   * One poll of wait_for: is a visible match for the selector, or the text, on the page?
   * Returns booleans and a count only, never page text.
   */
  function waitCheck({ selector, text } = {}) {
    if (typeof selector === 'string' && selector.trim()) {
      let nodes;
      try { nodes = queryAll(selector.trim()); } catch { return { error: 'E_SELECTOR' }; }
      const isHidden = globalThis.__cretliPageRead?.isHiddenOrHasHiddenAncestor;
      let matches = 0;
      for (const node of nodes) {
        if (matches >= 1000) break;
        if (typeof isHidden === 'function' && isHidden(node)) continue;
        matches += 1;
      }
      return { present: matches > 0, matches };
    }
    if (typeof text === 'string' && text.trim()) {
      const needle = text.replace(/\s+/g, ' ').trim().toLowerCase();
      const body = document.body;
      const haystack = safeText(body).replace(/\s+/g, ' ').toLowerCase();
      return { present: haystack.includes(needle) };
    }
    return { error: 'E_INVALID_ARGS' };
  }

  // --- Chunked file upload, drop events and effect observation ---
  const UPLOAD_SESSION_TTL_MS = 120_000;
  const UPLOAD_DEFAULT_VERIFY_MS = 3_000;
  const UPLOAD_MIN_VERIFY_MS = 200;
  const UPLOAD_MAX_VERIFY_MS = 15_000;
  const UPLOAD_DROPZONE_QUERY = '[data-dropzone], [data-testid*="drop" i], [class*="dropzone" i], [class*="drop-zone" i], [class*="drop_zone" i], [class*="upload-zone" i], [class*="file-drop" i]';
  const CRETLI_OVERLAY_IDS = new Set(['__cretli_agent_glow__', '__cretli_agent_cursor__']);
  const uploadSessions = new Map();

  function dropUploadSession(uploadId) {
    const session = uploadSessions.get(uploadId);
    if (!session) return false;
    uploadSessions.delete(uploadId);
    clearTimeout(session.timer);
    for (const file of session.files) file.parts.length = 0;
    return true;
  }

  function dropAllUploadSessions() {
    for (const uploadId of [...uploadSessions.keys()]) dropUploadSession(uploadId);
  }

  function decodeBase64Chunk(base64) {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function resolveUploadInput(selector) {
    if (typeof selector !== 'string' || !selector.trim()) return { error: 'E_SELECTOR' };
    let nodes;
    try { nodes = queryAll(selector.trim()); } catch { return { error: 'E_SELECTOR' }; }
    if (nodes.length !== 1) return { error: 'E_SELECTOR' };
    const el = nodes[0];
    if (String(el.tagName || '').toUpperCase() !== 'INPUT' || String(el.type || el.getAttribute?.('type') || '').toLowerCase() !== 'file') {
      return { error: 'E_SELECTOR' };
    }
    return { el };
  }

  function resolveDropTarget(inputEl, dropSelector) {
    if (typeof dropSelector === 'string' && dropSelector.trim()) {
      const trimmed = dropSelector.trim();
      let nodes;
      try { nodes = queryAll(trimmed); } catch { return { error: 'E_SELECTOR' }; }
      if (nodes.length !== 1) return { error: 'E_SELECTOR' };
      return { el: nodes[0], dropSelector: trimmed };
    }
    let zone = null;
    try { zone = inputEl.closest?.(UPLOAD_DROPZONE_QUERY) || null; } catch { /* ignore */ }
    return { el: zone || inputEl.parentElement || inputEl, dropSelector: '' };
  }

  function createDragEvent(type, dataTransfer) {
    const init = { bubbles: true, cancelable: true, composed: true, dataTransfer };
    let ev;
    if (typeof DragEvent === 'function') {
      try { ev = new DragEvent(type, init); } catch { ev = new Event(type, { bubbles: true, cancelable: true, composed: true }); }
    } else {
      ev = new Event(type, { bubbles: true, cancelable: true, composed: true });
    }
    if (!ev.dataTransfer) {
      try { Object.defineProperty(ev, 'dataTransfer', { value: dataTransfer, configurable: true }); } catch { /* ignore */ }
    }
    return ev;
  }

  function isCretliOverlayNode(node) {
    if (!node) return false;
    if (CRETLI_OVERLAY_IDS.has(node.id)) return true;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el) return false;
    if (CRETLI_OVERLAY_IDS.has(el.id)) return true;
    return Boolean(el.closest?.('#__cretli_agent_glow__, #__cretli_agent_cursor__'));
  }

  function isMeaningfulMutation(record) {
    if (!record) return false;
    if (isCretliOverlayNode(record.target)) return false;
    if (record.type === 'childList') {
      const nodes = [...(record.addedNodes || []), ...(record.removedNodes || [])];
      if (!nodes.length) return false;
      return nodes.some((n) => !isCretliOverlayNode(n));
    }
    return true;
  }

  function dispatchAndObserveUpload({ el, dropEl, dropSelector, selector, files, verify = true, verifyTimeoutMs }) {
    const dt = new DataTransfer();
    for (const file of files) dt.items.add(file);
    const dispatchAll = () => {
      el.files = dt.files;
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      try { dt.dropEffect = 'copy'; } catch { /* read-only in some environments */ }
      dropEl.dispatchEvent(createDragEvent('dragenter', dt));
      dropEl.dispatchEvent(createDragEvent('dragover', dt));
      dropEl.dispatchEvent(createDragEvent('drop', dt));
    };
    const baseResult = {
      uploaded: dt.files.length,
      selector,
      ...(dropSelector ? { dropSelector } : {}),
    };
    if (verify === false) {
      dispatchAll();
      return { ...baseResult, observed: false };
    }
    const timeoutMs = Number.isInteger(verifyTimeoutMs)
      ? Math.max(UPLOAD_MIN_VERIFY_MS, Math.min(UPLOAD_MAX_VERIFY_MS, verifyTimeoutMs))
      : UPLOAD_DEFAULT_VERIFY_MS;
    const startPerf = typeof performance?.now === 'function' ? performance.now() : 0;
    const perfBefore = typeof performance?.getEntriesByType === 'function'
      ? performance.getEntriesByType('resource').length
      : 0;
    return new Promise((resolve) => {
      let settled = false;
      let domChanged = false;
      let networkSeen = false;
      let mutationObserver = null;
      let perfObserver = null;
      let pollTimer = null;
      let timeoutTimer = null;

      const checkPerfEntries = () => {
        if (typeof performance?.getEntriesByType !== 'function') return false;
        const entries = performance.getEntriesByType('resource');
        if (entries.length > perfBefore) return true;
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          if (entries[i].startTime >= startPerf - 1) return true;
          if (entries[i].startTime < startPerf - 50) break;
        }
        return false;
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        clearInterval(pollTimer);
        try { mutationObserver?.disconnect(); } catch { /* ignore */ }
        try { perfObserver?.disconnect(); } catch { /* ignore */ }
        if (!networkSeen && checkPerfEntries()) networkSeen = true;
        resolve({ ...baseResult, domChanged, networkSeen });
      };

      if (typeof MutationObserver === 'function') {
        const root = document.documentElement || document.body;
        if (root) {
          try {
            mutationObserver = new MutationObserver((records) => {
              if (records.some(isMeaningfulMutation)) {
                domChanged = true;
                finish();
              }
            });
            mutationObserver.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
          } catch { mutationObserver = null; }
        }
      }
      if (typeof PerformanceObserver === 'function') {
        try {
          perfObserver = new PerformanceObserver((list) => {
            if (list.getEntries().some((e) => e.startTime >= startPerf - 1)) {
              networkSeen = true;
              finish();
            }
          });
          perfObserver.observe({ entryTypes: ['resource'] });
        } catch { perfObserver = null; }
      }
      dispatchAll();
      if (checkPerfEntries()) {
        networkSeen = true;
        finish();
        return;
      }
      pollTimer = setInterval(() => {
        if (checkPerfEntries()) {
          networkSeen = true;
          finish();
        }
      }, 100);
      timeoutTimer = setTimeout(finish, timeoutMs);
    });
  }

  globalThis.__cretliExt = {
    /**
     * Viewport box of the target of an upcoming click/fill/upload, for the agent cursor.
     * Scrolls the element into view first so the cursor points where the action lands.
     */
    targetRect({ selector, ref } = {}) {
      const target = resolveTarget({ selector, ref });
      if (target.error) return target;
      const choice = choiceControl(target.el);
      const el = choice?.visible || target.el;
      try { el.scrollIntoView?.({ block: 'center', behavior: 'instant' }); } catch { /* best effort */ }
      const box = el.getBoundingClientRect?.();
      if (!box) return { rect: null };
      const rect = { x: Math.round(box.left), y: Math.round(box.top), w: Math.round(box.width), h: Math.round(box.height) };
      return { button: !!choice || !!el.matches?.(BUTTON_SELECTOR), rect: [rect.x, rect.y, rect.w, rect.h].every(Number.isFinite) ? rect : null };
    },
    pageRead(opts = {}) {
      if (!globalThis.__cretliPageRead?.readPage) return { error: 'E_INTERNAL' };
      return globalThis.__cretliPageRead.readPage(opts, { registerRef });
    },
    list({ selector, match = {}, limit = 50 }) {
      const hrefRe = regex(match.hrefPattern);
      const textRe = regex(match.textPattern);
      const nodes = queryAll(selector || 'a[href]');
      const items = [];
      for (const el of nodes) {
        const href = el.href || el.getAttribute?.('href') || '';
        if (!href.startsWith('https://')) continue;
        const text = safeText(el).replace(/\s+/g, ' ').trim().slice(0, 200);
        if (hrefRe && !hrefRe.test(href)) continue;
        if (textRe && !textRe.test(text)) continue;
        if (!selector && !hrefRe && !textRe && !DOC_HINT.test(href)) continue;
        const mimeHint = /\.csv(\?|#|$)/i.test(href) ? 'text/csv' : /\.pdf(\?|#|$)/i.test(href) ? 'application/pdf' : '';
        items.push({ selector: cssPath(el), href, text, mimeHint });
        if (items.length >= limit) break;
      }
      return { items };
    },
    /** Resolves one selector to exactly one https link, or reports why not. */
    resolve(selector) {
      let nodes;
      try { nodes = queryAll(selector); } catch { return { error: 'E_SELECTOR' }; }
      if (nodes.length !== 1) return { error: 'E_SELECTOR' };
      const href = nodes[0].href || '';
      return href.startsWith('https://') ? { href } : { error: 'E_SELECTOR' };
    },
    /** Lists visible interactive form fields & buttons (never reads input/textarea/select values). */
    listElements({ selector, ref, limit = 80 } = {}) {
      const hasSelector = typeof selector === 'string' && selector.trim().length > 0;
      const hasRef = typeof ref === 'string' && ref.trim().length > 0;
      if (hasSelector && hasRef) return { error: 'E_SELECTOR' };

      let nodes;
      if (hasRef) {
        const resolved = resolveRef(ref.trim());
        if (resolved.error) return resolved;
        const root = resolved.el;
        const list = [];
        const seen = new Set();
        if (matchesDefaultElem(root)) {
          seen.add(root);
          list.push(root);
        }
        for (const child of queryAll(DEFAULT_ELEM_QUERY, root)) {
          if (!seen.has(child)) {
            seen.add(child);
            list.push(child);
          }
        }
        nodes = list;
      } else {
        const query = hasSelector ? selector.trim() : DEFAULT_ELEM_QUERY;
        try { nodes = queryAll(query); } catch { return { error: 'E_SELECTOR' }; }
      }

      const elements = [];
      for (const el of nodes) {
        if (elements.length >= limit) break;
        const tag = String(el.tagName || '').toUpperCase();
        const type = String(el.getAttribute?.('type') || el.type || '').toLowerCase();
        if (tag === 'INPUT' && (type === 'password' || type === 'hidden')) continue;
        if (globalThis.__cretliPageRead?.isHiddenOrHasHiddenAncestor?.(el) || globalThis.__cretliPageRead?.isHiddenElement?.(el)) continue;
        const rect = el.getBoundingClientRect?.();
        const isFile = tag === 'INPUT' && type === 'file';
        if (!isFile && rect && rect.width === 0 && rect.height === 0) continue;
        const label = globalThis.__cretliPageRead?.extractLabel
          ? globalThis.__cretliPageRead.extractLabel(el).slice(0, 200)
          : (el.getAttribute?.('aria-label') || (el.id ? document.querySelector?.(`label[for="${cssEscape(el.id)}"]`) : el.closest?.('label'))?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200);
        const isValueTag = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
        const isExcludedText = isValueTag || Boolean(globalThis.__cretliPageRead?.isInExcludedTextSubtree?.(el));
        const choice = choiceControl(el);
        elements.push({
          ref: registerRef(el),
          selector: cssPath(el).slice(0, 500),
          tag: tag.toLowerCase().slice(0, 32),
          type: type.slice(0, 32),
          role: (el.getAttribute?.('role') || '').slice(0, 32),
          name: (el.getAttribute?.('name') || '').slice(0, 100),
          label,
          placeholder: (el.getAttribute?.('placeholder') || '').slice(0, 200),
          text: (isExcludedText ? '' : safeText(el)).replace(/\s+/g, ' ').trim().slice(0, 200),
          disabled: Boolean(disabledReason(el, choice)),
          ...controlState(el, choice),
        });
      }
      return { elements };
    },
    /**
     * Replaces the whole content of an input, textarea, select or contenteditable.
     * Prefers a real editing command (what a user's select-all + type does), which
     * Angular/React/Lit forms pick up; falls back to the native value setter + events.
     * `verified` tells whether the field actually holds the requested value afterwards.
     */
    fill({ selector, ref, value }) {
      const target = resolveTarget({ selector, ref });
      if (target.error) return target;
      const el = target.el;
      const tag = String(el.tagName || '').toUpperCase();
      if (tag === 'INPUT' && String(el.type || el.getAttribute?.('type') || '').toLowerCase() === 'password') {
        return { error: 'E_SELECTOR' };
      }
      const next = String(value);
      el.focus?.();
      const where = target.ref ? { ref: target.ref } : { selector: target.selector };
      const read = () => (el.isContentEditable === true && tag !== 'INPUT' && tag !== 'TEXTAREA' ? String(el.innerText ?? el.textContent ?? '') : String(el.value ?? ''));
      const same = () => read().replace(/\r\n?/g, '\n') === next.replace(/\r\n?/g, '\n');
      const textual = tag === 'TEXTAREA' || (tag === 'INPUT' && TEXT_INPUT_TYPES.has(String(el.type || el.getAttribute?.('type') || 'text').toLowerCase()));
      if (textual || (el.isContentEditable === true && tag !== 'SELECT')) {
        try {
          if (textual) el.select?.();
          else {
            const range = document.createRange();
            range.selectNodeContents(el);
            const selection = globalThis.getSelection?.();
            selection?.removeAllRanges();
            selection?.addRange(range);
          }
          const ran = next === '' ? document.execCommand?.('delete') : document.execCommand?.('insertText', false, next);
          if (ran && same()) return { filled: true, verified: true, length: next.length, ...where };
        } catch { /* fall through to the setter path */ }
      }
      const proto = tag === 'TEXTAREA'
        ? (typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement.prototype : null)
        : tag === 'SELECT'
          ? (typeof HTMLSelectElement !== 'undefined' ? HTMLSelectElement.prototype : null)
          : (typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : null);
      const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
      if (el.isContentEditable === true && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') el.textContent = next;
      else if (setter) setter.call(el, next);
      else el.value = next;
      if (typeof Event !== 'undefined' && typeof el.dispatchEvent === 'function') {
        const InputCtor = typeof InputEvent === 'function' ? InputEvent : Event;
        el.dispatchEvent(new InputCtor('input', { bubbles: true, composed: true, inputType: 'insertReplacementText', data: next }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return { filled: true, verified: same(), length: next.length, ...where };
    },
    clickEffect(id) { return clickChecks.get(id)?.() || 'unknown'; },
    click({ selector, ref, navOnly, checkId, nativeButton, hoverOnly, hoverRef }) {
      const target = resolveTarget({ selector, ref });
      if (target.error) return target;
      if (hoverRef && resolveRef(hoverRef).el !== target.el) return { error: 'E_STALE_REF' };
      return performClick(target, navOnly, checkId, nativeButton, hoverOnly);
    },
    /** The agent click of an armed expect_download command: tells the MAIN hook to start recording Blobs first. */
    downloadClick({ token, selector, ref }) {
      const arm = downloadArms.get(token);
      if (!arm || arm.done || !arm.linked) return { error: 'E_INTERNAL' };
      const target = resolveTarget({ selector, ref });
      if (target.error) return target;
      arm.go = true;
      try { arm.channel.dispatchEvent(new Event('cretli-go')); } catch { return { error: 'E_INTERNAL' }; }
      return performClick(target);
    },
    typeText,
    scrollPage,
    waitCheck,
    armDownload,
    linkDownload,
    disarmDownload(token) { return { disarmed: disarmDownload(token) }; },
    /** Begins a chunked upload session in this document, validating target selectors first. */
    uploadBegin({ uploadId, selector, dropSelector, files = [] } = {}) {
      if (typeof uploadId !== 'string' || !uploadId || !Array.isArray(files) || !files.length) {
        return { error: 'E_INVALID_ARGS' };
      }
      const inputTarget = resolveUploadInput(selector);
      if (inputTarget.error) return inputTarget;
      const dropTarget = resolveDropTarget(inputTarget.el, dropSelector);
      if (dropTarget.error) return dropTarget;
      dropAllUploadSessions();
      const planned = [];
      for (const meta of files) {
        const chunks = Number.isInteger(meta?.chunks) && meta.chunks > 0 ? meta.chunks : 0;
        if (!chunks || typeof meta?.name !== 'string' || !meta.name) return { error: 'E_INVALID_ARGS' };
        planned.push({
          name: meta.name,
          mime: typeof meta.mime === 'string' && meta.mime ? meta.mime : 'application/octet-stream',
          size: Number.isInteger(meta.size) && meta.size > 0 ? meta.size : 0,
          expectedChunks: chunks,
          parts: new Array(chunks),
          received: 0,
        });
      }
      const session = {
        uploadId,
        selector,
        dropSelector: dropTarget.dropSelector,
        files: planned,
        timer: setTimeout(() => dropUploadSession(uploadId), UPLOAD_SESSION_TTL_MS),
      };
      uploadSessions.set(uploadId, session);
      return { uploadId, ready: true };
    },
    /** Appends one base64-encoded chunk to an active upload session as a Blob part. */
    uploadChunk({ uploadId, fileIndex, chunkIndex, base64 } = {}) {
      const session = typeof uploadId === 'string' ? uploadSessions.get(uploadId) : null;
      if (!session) return { error: 'E_INTERNAL' };
      if (!Number.isInteger(fileIndex) || fileIndex < 0 || fileIndex >= session.files.length) {
        return { error: 'E_INVALID_ARGS' };
      }
      const entry = session.files[fileIndex];
      if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= entry.expectedChunks || typeof base64 !== 'string') {
        return { error: 'E_INVALID_ARGS' };
      }
      clearTimeout(session.timer);
      session.timer = setTimeout(() => dropUploadSession(uploadId), UPLOAD_SESSION_TTL_MS);
      let bytes;
      try { bytes = decodeBase64Chunk(base64); } catch { return { error: 'E_INVALID_ARGS' }; }
      const part = typeof Blob === 'function' ? new Blob([bytes]) : bytes;
      if (entry.parts[chunkIndex] === undefined) entry.received += 1;
      entry.parts[chunkIndex] = part;
      return { received: entry.received };
    },
    /** Assembles buffered chunks into File objects, dispatches upload + drop events, and observes reaction. */
    uploadCommit({ uploadId, selector, dropSelector, verify = true, verify_timeout_ms } = {}) {
      const session = typeof uploadId === 'string' ? uploadSessions.get(uploadId) : null;
      if (!session) return { error: 'E_INTERNAL' };
      const targetSelector = selector || session.selector;
      const targetDropSelector = dropSelector !== undefined ? dropSelector : session.dropSelector;
      const inputTarget = resolveUploadInput(targetSelector);
      if (inputTarget.error) {
        dropUploadSession(uploadId);
        return inputTarget;
      }
      const dropTarget = resolveDropTarget(inputTarget.el, targetDropSelector);
      if (dropTarget.error) {
        dropUploadSession(uploadId);
        return dropTarget;
      }
      const assembled = [];
      try {
        for (const entry of session.files) {
          if (entry.received !== entry.expectedChunks || entry.parts.some((p) => p === undefined)) {
            return { error: 'E_INTERNAL' };
          }
          assembled.push(new File(entry.parts, entry.name, { type: entry.mime }));
        }
      } finally {
        dropUploadSession(uploadId);
      }
      return dispatchAndObserveUpload({
        el: inputTarget.el,
        dropEl: dropTarget.el,
        dropSelector: dropTarget.dropSelector,
        selector: targetSelector,
        files: assembled,
        verify,
        verifyTimeoutMs: verify_timeout_ms,
      });
    },
    /** Discards any buffered chunks for an aborted upload session. */
    uploadAbort({ uploadId } = {}) {
      const aborted = typeof uploadId === 'string' ? dropUploadSession(uploadId) : false;
      return { aborted };
    },
    /** Injects inline base64-encoded files into <input type="file"> via DataTransfer + drop events. */
    uploadFiles({ selector, dropSelector, files = [], verify = true, verify_timeout_ms } = {}) {
      const inputTarget = resolveUploadInput(selector);
      if (inputTarget.error) return inputTarget;
      const dropTarget = resolveDropTarget(inputTarget.el, dropSelector);
      if (dropTarget.error) return dropTarget;
      const assembled = [];
      for (const f of files) {
        const bytes = decodeBase64Chunk(f.base64);
        assembled.push(new File([bytes], f.name, { type: f.mime }));
      }
      return dispatchAndObserveUpload({
        el: inputTarget.el,
        dropEl: dropTarget.el,
        dropSelector: dropTarget.dropSelector,
        selector,
        files: assembled,
        verify,
        verifyTimeoutMs: verify_timeout_ms,
      });
    },
  };
})();
