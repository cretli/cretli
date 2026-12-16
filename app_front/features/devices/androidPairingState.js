import { createAndroidLabApi } from '../../core/api/androidLab.js';

const POLL_FATAL_STATUSES = Object.freeze([401, 403, 404]);
const MAX_POLL_FAILURES = 5;
const CODE_RE = /^\d{6}$/;

/** Terminal pairing states; polling stops and cancel DELETE is skipped. */
export const PAIRING_TERMINAL_STATES = Object.freeze(['done', 'failed', 'expired']);

/** Server states during which 1 s progress polling runs. */
export const PAIRING_POLLING_STATES = Object.freeze([
  'waiting-scan',
  'pairing',
  'connecting',
  'switching-tcp',
  'registering',
]);

/** Ordered progress steps shown in the wizard. */
export const PAIRING_PROGRESS_STEPS = Object.freeze([
  'waiting-scan',
  'pairing',
  'connecting',
  'switching-tcp',
  'registering',
  'done',
]);

/**
 * Monotonic progression rank per pairing state. Prevents an older in-flight poll
 * snapshot from regressing a newer advanced or terminal state.
 */
const PAIRING_STATE_RANK = Object.freeze({
  'waiting-input': 0,
  'waiting-scan': 0,
  pairing: 1,
  'paired-needs-connect-port': 2,
  connecting: 3,
  'switching-tcp': 4,
  registering: 5,
  done: 6,
  failed: 6,
  expired: 6,
});

const SVG_NS = 'http://www.w3.org/2000/svg';
const SAFE_VIEWBOX_RE = /^\s*-?\d+(?:\.\d+)?(?:\s+|,\s*)-?\d+(?:\.\d+)?(?:\s+|,\s*)\d+(?:\.\d+)?(?:\s+|,\s*)\d+(?:\.\d+)?\s*$/;
const SAFE_LENGTH_RE = /^\s*-?\d+(?:\.\d+)?(?:px|%|em|rem)?\s*$/;
const SAFE_PATH_D_RE = /^[MmLlHhVvCcSsQqTtAaZz0-9.,+\-\s]+$/;
const SAFE_SHAPE_RENDERING_RE = /^(?:auto|optimizeSpeed|crispEdges|geometricPrecision|inherit)$/;
const SAFE_FILL_RE = /^(?:none|currentColor|transparent|#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,20}|rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\))$/i;

/** @type {Record<string, Record<string, RegExp>>} */
const ALLOWED_SVG_ATTRS = Object.freeze({
  svg: Object.freeze({
    viewBox: SAFE_VIEWBOX_RE,
    width: SAFE_LENGTH_RE,
    height: SAFE_LENGTH_RE,
    'shape-rendering': SAFE_SHAPE_RENDERING_RE,
    fill: SAFE_FILL_RE,
  }),
  g: Object.freeze({
    fill: SAFE_FILL_RE,
    'shape-rendering': SAFE_SHAPE_RENDERING_RE,
  }),
  rect: Object.freeze({
    x: SAFE_LENGTH_RE,
    y: SAFE_LENGTH_RE,
    width: SAFE_LENGTH_RE,
    height: SAFE_LENGTH_RE,
    fill: SAFE_FILL_RE,
    'shape-rendering': SAFE_SHAPE_RENDERING_RE,
  }),
  path: Object.freeze({
    d: SAFE_PATH_D_RE,
    fill: SAFE_FILL_RE,
    'shape-rendering': SAFE_SHAPE_RENDERING_RE,
  }),
});

/**
 * Recursively rebuilds an allowlisted SVG subtree with fresh `createElementNS`
 * elements and validated geometry/presentation attributes only.
 * @param {any} source
 * @param {any} targetDoc
 * @returns {SVGElement | null}
 */
function rebuildSafeSvgElement(source, targetDoc) {
  const ns = source.namespaceURI;
  if (ns && ns !== SVG_NS) return null;
  const tag = String(source.localName || source.tagName || '').toLowerCase();
  const attrRules = Object.prototype.hasOwnProperty.call(ALLOWED_SVG_ATTRS, tag)
    ? ALLOWED_SVG_ATTRS[tag]
    : null;
  if (!attrRules) return null;

  const clean = /** @type {SVGElement} */ (targetDoc.createElementNS(SVG_NS, tag));
  if (tag === 'svg') {
    clean.setAttribute('xmlns', SVG_NS);
  }
  const attrs = source.attributes || [];
  for (let i = 0; i < attrs.length; i++) {
    const attr = attrs[i];
    if (!attr || attr.namespaceURI) continue;
    const name = attr.name;
    if (name === 'xmlns') continue;
    const rule = Object.prototype.hasOwnProperty.call(attrRules, name) ? attrRules[name] : null;
    if (!rule) continue;
    const value = String(attr.value ?? '');
    if (rule.test(value)) {
      clean.setAttribute(name, value);
    }
  }

  const children = source.children || [];
  for (let i = 0; i < children.length; i++) {
    const rebuilt = rebuildSafeSvgElement(children[i], targetDoc);
    if (rebuilt) clean.appendChild(rebuilt);
  }
  return clean;
}

/**
 * Parses a server-generated QR SVG string and rebuilds a safe `<svg>` DOM tree
 * using a strict tag/attribute allowlist (`svg`, `g`, `rect`, `path` and plain
 * geometry/presentation attributes only — no event handlers, `style`, `href`,
 * or `url()`).
 * @param {string} svgText
 * @param {{ ariaLabel?: string, DOMParserImpl?: typeof DOMParser, doc?: Document }} [options]
 * @returns {SVGElement | null}
 */
export function parseSafeQrSvg(svgText, {
  ariaLabel = '',
  DOMParserImpl = typeof DOMParser !== 'undefined' ? DOMParser : undefined,
  doc = typeof document !== 'undefined' ? document : undefined,
} = {}) {
  if (!svgText || !DOMParserImpl || !doc) return null;
  const parsed = new DOMParserImpl().parseFromString(svgText, 'image/svg+xml');
  const root = parsed?.documentElement;
  if (!root || String(root.localName || root.tagName || '').toLowerCase() !== 'svg') return null;
  if (parsed.getElementsByTagName?.('parsererror')?.length) return null;
  if (parsed.querySelector?.('parsererror')) return null;

  const rebuilt = rebuildSafeSvgElement(root, doc);
  if (!rebuilt) return null;
  rebuilt.setAttribute('role', 'img');
  if (ariaLabel) rebuilt.setAttribute('aria-label', ariaLabel);
  return rebuilt;
}

const KNOWN_ERROR_KEYS = Object.freeze({
  'mdns-unavailable': 'mdnsUnavailable',
  'qr-timeout': 'qrTimeout',
  'device-busy': 'deviceBusy',
  'device-registered-elsewhere': 'deviceRegisteredElsewhere',
  'tcpip-switch-failed': 'tcpipSwitchFailed',
  'pair-failed': 'pairFailed',
  'connect-failed': 'connectFailed',
  'registration-failed': 'registrationFailed',
  'expired': 'expired',
  'pairing-session-expired': 'expired',
  'pairing-address-busy': 'addressBusy',
  'too-many-pairing-sessions': 'tooManySessions',
  'invalid-pairing-code': 'invalidCode',
  'invalid-port': 'invalidPort',
  'invalid-host': 'invalidHost',
  'host-not-private': 'invalidHost',
  'endpoint-not-private': 'invalidHost',
  'loopback-or-private-only': 'invalidHost',
  'host-required': 'hostRequired',
  'internal-error': 'internal',
});

/** @param {string|null|undefined} state */
export const isTerminalPairingState = (state) => Boolean(state && PAIRING_TERMINAL_STATES.includes(state));

/** @param {string|null|undefined} state */
export const isPollingPairingState = (state) => Boolean(state && PAIRING_POLLING_STATES.includes(state));

/**
 * Maps a server or validation error code to an i18n key and recovery flags.
 * @param {string|null|undefined} code
 * @returns {{ key: string, params: Record<string, string>, showMdnsHelp: boolean, showUseCode: boolean } | null}
 */
export function pairingErrorInfo(code) {
  if (!code) return null;
  const known = KNOWN_ERROR_KEYS[code];
  const showMdnsHelp = code === 'mdns-unavailable' || code === 'qr-timeout';
  return {
    key: known ? `androidLab.pairing.error.${known}` : 'androidLab.pairing.error.other',
    params: known ? {} : { code: String(code) },
    showMdnsHelp,
    showUseCode: showMdnsHelp,
  };
}

/**
 * Formats remaining validity time of a pairing session (`m:ss`), or null when expired.
 * @param {string|null|undefined} expiresAt
 * @param {number} now
 * @returns {{ ms: number, label: string } | null}
 */
export function pairingRemaining(expiresAt, now) {
  const end = expiresAt ? Date.parse(expiresAt) : NaN;
  if (!Number.isFinite(end) || end <= now) return null;
  const ms = end - now;
  const total = Math.ceil(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return { ms, label: `${m}:${String(s).padStart(2, '0')}` };
}

/** @param {unknown} value @returns {number|null} */
function parsePort(value) {
  const text = String(value ?? '').trim();
  if (!/^\d{1,5}$/.test(text)) return null;
  const n = Number(text);
  return n >= 1 && n <= 65535 ? n : null;
}

/**
 * Viewmodel for the Android Lab "Pair device" wizard.
 *
 * Security & lifecycle invariants:
 * - The 6-digit pairing code lives only in memory on this instance, is cleared
 *   immediately on submit, error, close, mode switch or workspace change, and
 *   is never written to localStorage or URLs.
 * - The QR SVG is kept only in memory while the session is in `waiting-scan`
 *   and cleared on close, expiry, failure, mode switch, workspace change, or
 *   when the device scans and advances out of `waiting-scan`.
 * - Every async response is guarded by `generation`; responses from an earlier
 *   workspace, closed wizard, or switched mode are dropped.
 */
export class AndroidPairingState {
  /**
   * @param {{
   *   createApi?: typeof createAndroidLabApi,
   *   changed?: () => void,
   *   onPaired?: (device: Record<string, any> | null) => void,
   *   now?: () => number,
   *   setTimer?: (fn: () => void, ms: number) => any,
   *   clearTimer?: (id: any) => void,
   *   pollMs?: number,
   * }} [options]
   */
  constructor({
    createApi = createAndroidLabApi,
    changed = () => {},
    onPaired = () => {},
    now = Date.now,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    pollMs = 1000,
  } = {}) {
    this.createApi = createApi;
    this.changed = changed;
    this.onPaired = onPaired;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.pollMs = pollMs;

    this.generation = 0;
    this.workspace = '';
    /** @type {ReturnType<typeof createAndroidLabApi> | null} */
    this.api = null;
    this.open = false;
    /** @type {'code' | 'qr'} */
    this.mode = 'code';
    /** @type {Record<string, any> | null} */
    this.session = null;
    this.qrSvg = '';
    this.host = '';
    this.pairPort = '';
    this.code = '';
    this.connectPort = '';
    this.busy = false;
    this.errorCode = '';
    /** @type {any} */
    this.pollTimer = null;
    this.pollEpoch = 0;
    this.pollFailures = 0;
    this.notifiedSessionId = '';
  }

  /** Stops the 1 s poll timer and invalidates any in-flight poll GET. */
  stopPolling() {
    this.pollEpoch++;
    if (this.pollTimer !== null) {
      this.clearTimer(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /** Best-effort server DELETE for an active non-terminal session. */
  cancelRemoteSession() {
    const id = this.session?.id;
    const api = this.api;
    if (!id || !api || isTerminalPairingState(this.session?.state)) return;
    void api.cancelPairing(id).catch(() => {});
  }

  /** Best-effort server DELETE for a stale session returned after generation changed. */
  cancelStaleSession(api, session) {
    const id = session?.id;
    if (!id || !api || isTerminalPairingState(session?.state)) return;
    void api.cancelPairing(id).catch(() => {});
  }

  /** Clears transient session data (code, QR SVG, errors, polling). */
  clearSessionState({ preserveHost = false } = {}) {
    this.stopPolling();
    this.session = null;
    this.qrSvg = '';
    this.code = '';
    this.connectPort = '';
    if (!preserveHost) {
      this.host = '';
      this.pairPort = '';
    }
    this.busy = false;
    this.errorCode = '';
    this.pollFailures = 0;
    this.notifiedSessionId = '';
  }

  /** Switches workspace, cancelling any active session and dropping in-flight responses. */
  setWorkspace(workspace) {
    const next = String(workspace || '');
    if (next === this.workspace && (this.api || !next)) return;
    this.generation++;
    this.cancelRemoteSession();
    this.open = false;
    this.mode = 'code';
    this.clearSessionState();
    this.workspace = next;
    this.api = next ? this.createApi({ workspaceFolder: next }) : null;
    this.changed();
  }

  /** Disposes timers and cancels any active pairing session when the component detaches. */
  dispose() {
    this.generation++;
    this.cancelRemoteSession();
    this.open = false;
    this.clearSessionState();
  }

  /** Opens the wizard in default `code` mode. */
  openWizard() {
    if (!this.api) return;
    this.generation++;
    this.cancelRemoteSession();
    this.open = true;
    this.mode = 'code';
    this.clearSessionState();
    this.changed();
  }

  /** Closes the wizard, cancelling any active session on the server and clearing secrets. */
  close() {
    if (!this.open && !this.session) return;
    this.generation++;
    this.cancelRemoteSession();
    this.open = false;
    this.clearSessionState();
    this.changed();
  }

  /** Switches between `code` and `qr` modes. In `qr` mode, starts a QR session immediately. */
  async switchMode(nextMode) {
    if (nextMode !== 'code' && nextMode !== 'qr') return;
    if (!this.open || !this.api) return;
    if (this.busy) return;
    this.generation++;
    this.cancelRemoteSession();
    this.mode = nextMode;
    this.clearSessionState({ preserveHost: nextMode === 'code' });
    this.changed();
    if (nextMode === 'qr') {
      await this.startQrSession();
    }
  }

  /** Restarts the current mode after a terminal error or expiry. */
  async retry() {
    if (!this.open || !this.api || this.busy) return;
    this.generation++;
    this.cancelRemoteSession();
    this.clearSessionState({ preserveHost: this.mode === 'code' });
    this.changed();
    if (this.mode === 'qr') {
      await this.startQrSession();
    }
  }

  /** Starts a QR pairing session; handles immediate `mdns-unavailable` without rendering QR. */
  async startQrSession() {
    if (!this.api || !this.open) return;
    const generation = this.generation;
    const api = this.api;
    this.busy = true;
    this.errorCode = '';
    this.qrSvg = '';
    this.changed();
    try {
      const data = await api.createPairing('qr');
      if (generation !== this.generation) {
        this.cancelStaleSession(api, data?.session);
        return;
      }
      const session = data.session || null;
      this.busy = false;
      if (!session) {
        this.errorCode = 'internal-error';
        this.changed();
        return;
      }
      if (session.state === 'failed') {
        this.session = session;
        this.qrSvg = '';
        this.errorCode = session.errorCode || 'mdns-unavailable';
        this.changed();
        return;
      }
      this.qrSvg = typeof data.qrSvg === 'string' && session.state === 'waiting-scan' ? data.qrSvg : '';
      this.applySession(session, generation);
    } catch (err) {
      if (generation !== this.generation) return;
      this.busy = false;
      this.qrSvg = '';
      this.errorCode = err.code || err.message || 'internal-error';
      this.changed();
    }
  }

  /** Submits the code-mode form; clears `this.code` immediately before validation or network I/O. */
  async submitCode() {
    const rawCode = String(this.code || '').trim();
    const rawHost = String(this.host || '').trim();
    const rawPairPort = String(this.pairPort || '').trim();
    const rawConnectPort = String(this.connectPort || '').trim();

    // Always clear the 6-digit code from state immediately on submit.
    this.code = '';

    if (!this.api || !this.open || this.busy) {
      this.changed();
      return;
    }

    if (!rawHost) {
      this.errorCode = 'host-required';
      this.changed();
      return;
    }
    const pairPort = parsePort(rawPairPort);
    if (!pairPort) {
      this.errorCode = 'invalid-port';
      this.changed();
      return;
    }
    if (!CODE_RE.test(rawCode)) {
      this.errorCode = 'invalid-pairing-code';
      this.changed();
      return;
    }
    let connectPort;
    if (rawConnectPort) {
      const parsed = parsePort(rawConnectPort);
      if (!parsed) {
        this.errorCode = 'invalid-port';
        this.changed();
        return;
      }
      connectPort = parsed;
    }

    const generation = this.generation;
    const api = this.api;
    this.busy = true;
    this.errorCode = '';
    this.changed();

    try {
      let sessionId = this.session && this.session.mode === 'code' && this.session.state === 'waiting-input'
        ? this.session.id
        : '';
      if (!sessionId) {
        const created = await api.createPairing('code');
        if (generation !== this.generation) {
          this.cancelStaleSession(api, created?.session);
          return;
        }
        this.session = created.session || null;
        sessionId = this.session?.id || '';
        if (!sessionId) {
          this.busy = false;
          this.errorCode = 'internal-error';
          this.changed();
          return;
        }
      }

      // Poll while POST /:id/pair runs so intermediate states (pairing -> connecting -> switching-tcp -> registering) render live.
      this.schedulePoll(generation, sessionId);

      const payload = {
        host: rawHost,
        pairPort,
        code: rawCode,
        ...(connectPort ? { connectPort } : {}),
      };
      const data = await api.submitPairingCode(sessionId, payload);
      if (generation !== this.generation) return;
      this.busy = false;
      this.applySession(data.session, generation);
    } catch (err) {
      if (generation !== this.generation) return;
      this.stopPolling();
      this.busy = false;
      this.code = '';
      this.errorCode = err.code || err.message || 'pair-failed';
      this.changed();
    }
  }

  /** Continuation after `paired-needs-connect-port`: connects using only the connect port (no code). */
  async submitConnectPort() {
    if (!this.api || !this.open || this.busy) return;
    if (!this.session || this.session.state !== 'paired-needs-connect-port') return;
    const connectPort = parsePort(this.connectPort);
    if (!connectPort) {
      this.errorCode = 'invalid-port';
      this.changed();
      return;
    }

    const generation = this.generation;
    const api = this.api;
    const sessionId = this.session.id;
    this.busy = true;
    this.errorCode = '';
    this.changed();

    this.schedulePoll(generation, sessionId);
    try {
      const data = await api.connectPairing(sessionId, connectPort);
      if (generation !== this.generation) return;
      this.busy = false;
      this.applySession(data.session, generation);
    } catch (err) {
      if (generation !== this.generation) return;
      this.stopPolling();
      this.busy = false;
      this.errorCode = err.code || err.message || 'connect-failed';
      this.changed();
    }
  }

  /** Applies a server session snapshot, managing QR clearing, polling and completion callback. */
  applySession(session, generation) {
    if (generation !== this.generation || !session) return;
    if (this.session && this.session.id === session.id) {
      if (isTerminalPairingState(this.session.state)) return;
      const currentRank = Object.prototype.hasOwnProperty.call(PAIRING_STATE_RANK, this.session.state)
        ? PAIRING_STATE_RANK[this.session.state]
        : -1;
      const nextRank = Object.prototype.hasOwnProperty.call(PAIRING_STATE_RANK, session.state)
        ? PAIRING_STATE_RANK[session.state]
        : -1;
      if (currentRank >= 0 && nextRank >= 0 && nextRank < currentRank) return;
    }
    this.session = session;
    this.pollFailures = 0;

    if (session.state !== 'waiting-scan') {
      this.qrSvg = '';
    }

    if (session.state === 'failed') {
      this.stopPolling();
      this.code = '';
      this.errorCode = session.errorCode || 'pair-failed';
      this.changed();
      return;
    }

    if (session.state === 'expired') {
      this.stopPolling();
      this.code = '';
      this.qrSvg = '';
      this.errorCode = 'expired';
      this.changed();
      return;
    }

    if (session.state === 'done') {
      this.stopPolling();
      this.code = '';
      this.qrSvg = '';
      this.errorCode = '';
      this.changed();
      if (this.notifiedSessionId !== session.id) {
        this.notifiedSessionId = session.id;
        this.onPaired(session.device || null);
      }
      return;
    }

    if (session.state === 'paired-needs-connect-port') {
      this.stopPolling();
      this.code = '';
      this.errorCode = '';
      this.changed();
      return;
    }

    if (isPollingPairingState(session.state)) {
      this.errorCode = '';
      this.schedulePoll(generation, session.id);
    }
    this.changed();
  }

  schedulePoll(generation, sessionId) {
    this.stopPolling();
    const pollEpoch = this.pollEpoch;
    this.pollTimer = this.setTimer(() => {
      this.pollTimer = null;
      void this.poll(generation, sessionId, pollEpoch);
    }, this.pollMs);
  }

  async poll(generation, sessionId, pollEpoch) {
    if (generation !== this.generation || pollEpoch !== this.pollEpoch || !this.api || this.session?.id !== sessionId) return;
    const api = this.api;
    try {
      const data = await api.getPairing(sessionId);
      if (generation !== this.generation || pollEpoch !== this.pollEpoch || this.session?.id !== sessionId) return;
      this.applySession(data.session, generation);
    } catch (err) {
      if (generation !== this.generation || pollEpoch !== this.pollEpoch || this.session?.id !== sessionId) return;
      this.pollFailures++;
      if (POLL_FATAL_STATUSES.includes(err.status) || this.pollFailures >= MAX_POLL_FAILURES) {
        this.stopPolling();
        this.qrSvg = '';
        this.errorCode = err.code || err.message || 'internal-error';
        this.changed();
        return;
      }
      this.schedulePoll(generation, sessionId);
    }
  }

  /** Called on a 1 s UI tick to clear the QR SVG immediately if the local countdown expires. */
  tick() {
    if (!this.session || isTerminalPairingState(this.session.state)) return;
    if (this.session.expiresAt && pairingRemaining(this.session.expiresAt, this.now()) === null) {
      if (this.qrSvg) {
        this.qrSvg = '';
        this.changed();
      }
    }
  }
}
