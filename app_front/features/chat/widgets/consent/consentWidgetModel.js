/**
 * Pure view model of the `consent` chat widget and of the pending-actions shortcut, kept DOM-free
 * so it can be unit tested in node. The server owns every value shown here: props are only
 * `{ kind, consent_id }`, the live presentation comes from `GET /api/chat-widgets/:id` and the
 * outcome from the instance `resolution`.
 */

/** Answers per kind, matching the existing REST routes. */
export const CONSENT_DECISIONS = Object.freeze({
  port_expose: Object.freeze(['once', 'session', 'allow', 'deny']),
  browser_nav: Object.freeze(['once', 'allow', 'shared', 'deny']),
  chrome_ext_domain: Object.freeze(['allow', 'interact', 'deny']),
  chrome_ext_policy: Object.freeze(['once', 'allow', 'deny']),
  chrome_ext_upload: Object.freeze(['once', 'deny']),
  admin_run: Object.freeze(['once', 'deny']),
  terminal_run: Object.freeze(['once', 'deny']),
  device_run: Object.freeze(['once', 'deny']),
  android_test_run: Object.freeze(['once', 'deny']),
  android_device_access: Object.freeze(['once', 'session', 'hours8', 'hours24', 'permanent', 'deny']),
  android_device_remove: Object.freeze(['approve', 'deny']),
  android_device_adopt: Object.freeze(['approve', 'approve_all', 'deny']),
  android_avd_assign: Object.freeze(['approve', 'clean', 'deny']),
  widget_trust: Object.freeze(['once', 'allow', 'deny']),
  play_release: Object.freeze(['approve', 'approve_trust', 'deny']),
  desktop_agent: Object.freeze(['grant', 'deny']),
});

/**
 * The inline Cretli Admin frame works only on the one parent origin configured on the server.
 * The broker's `topOrigin` check stays the real control.
 *
 * @param {unknown} configuredOrigin `adminParentOrigin` from the server settings
 * @param {string} locationOrigin
 * @returns {boolean}
 */
export function adminFrameAllowed(configuredOrigin, locationOrigin) {
  return typeof configuredOrigin === 'string' && configuredOrigin !== '' && configuredOrigin === locationOrigin;
}

const UNLOCK_CARD_WAIT_MS = 20000;
/** @type {Map<string, number>} chat id -> until when its next unlock card opens by itself */
const expectedUnlocks = new Map();

/** The owner allowed desktop access on a locked screen; the unlock card of this chat comes next. */
export function expectUnlockCard(chatId, now = Date.now()) {
  if (chatId) expectedUnlocks.set(chatId, now + UNLOCK_CARD_WAIT_MS);
}

export function forgetUnlockCard(chatId) { expectedUnlocks.delete(chatId); }

/**
 * Claims the expectation, so only one rendered copy of the card opens.
 * @param {string} chatId
 * @returns {boolean}
 */
export function takeUnlockCard(chatId, now = Date.now()) {
  const until = expectedUnlocks.get(chatId);
  expectedUnlocks.delete(chatId);
  return until !== undefined && until > now;
}

const ADMIN_METHOD_KEY = 'cretli.adminSignMethod';

/** How the owner last signed in the phone app on this device: 'phone' (biometrics), 'browser', or '' before the first choice. */
export function readAdminMethod(storage = globalThis.localStorage) {
  try {
    const value = storage?.getItem(ADMIN_METHOD_KEY);
    return value === 'phone' || value === 'browser' ? value : '';
  } catch { return ''; }
}

/** @param {'phone' | 'browser'} method */
export function saveAdminMethod(method, storage = globalThis.localStorage) {
  try { storage?.setItem(ADMIN_METHOD_KEY, method); } catch { /* Storage may be restricted: the card asks again. */ }
}

/** Widget types that wait for a human answer while `live` (the shortcut bar counts them). */
export const ACTION_WIDGET_TYPES = Object.freeze(['consent', 'secret_request', 'external_action', 'browser_handoff']);

/** Known resolution decisions with a dedicated label; others fall back to a generic one. */
const RESOLUTION_LABELS = new Set(['auto', 'approve', 'failed', 'once', 'session', 'allow', 'interact', 'deny', 'timeout', 'unavailable', 'stored', 'cancelled', 'completed', 'dismissed', 'grant']);

/**
 * REST call answering one prompt of `kind`, or null for a kind without a route yet.
 * @param {string} kind
 * @param {string} consentId
 * @param {string} chatId
 * @param {string} decision
 * @param {Record<string, unknown>} [extra] kind-specific answer fields (desktop agent: level, minutes, actions)
 * @returns {{ url: string, body: Record<string, unknown> } | null}
 */
export function consentAnswerRequest(kind, consentId, chatId, decision, extra = {}) {
  if (!consentId || !chatId || !(CONSENT_DECISIONS[kind] || []).includes(decision)) return null;
  const id = encodeURIComponent(consentId);
  const base = kind === 'port_expose' ? '/api/port-exposures/consent/'
    : kind === 'browser_nav' ? '/api/browser/consent/'
      : kind === 'chrome_ext_domain' ? '/api/browser/chrome-ext/domain-consents/'
      : kind === 'chrome_ext_policy' ? '/api/browser/chrome-ext/policy-consents/'
      : kind === 'chrome_ext_upload' ? '/api/browser/chrome-ext/upload-consents/'
        : kind === 'admin_run' ? '/api/admin/consents/'
        : kind === 'terminal_run' ? '/api/terminal/consents/'
        : kind === 'device_run' ? '/api/devices/chat-run-consents/'
          : kind === 'android_test_run' ? '/api/devices/android/test-consents/'
            : kind === 'android_device_access' ? '/api/devices/android/access-consents/'
              : kind === 'android_device_remove' ? '/api/devices/android/remove-consents/'
                : kind === 'android_device_adopt' ? '/api/devices/android/adopt-consents/'
                : kind === 'android_avd_assign' ? '/api/devices/android/avd-consents/'
                  : kind === 'widget_trust' ? '/api/chat-widget-security/consent/'
                    : kind === 'play_release' ? '/api/devices/android/play/consents/'
                      : kind === 'desktop_agent' ? '/api/desktop/agent/consents/' : '';
  return base ? { url: `${base}${id}`, body: { ...(kind === 'desktop_agent' ? extra : {}), chatId, decision } } : null;
}

/**
 * @param {string} decision
 * @param {string} [kind] consent kind of the card
 * @returns {string} i18n key of the outcome label
 */
export function resolutionLabelKey(decision, kind = '') {
  if (kind === 'android_device_access') {
    if (decision === 'permanent') return 'chatWidgets.resolution.allow';
    if (['once', 'session', 'hours8', 'hours24'].includes(decision)) return 'chatWidgets.resolution.approve';
  }
  if (decision === 'approve' && kind === 'android_device_remove') return 'chatWidgets.resolution.removed';
  if ((decision === 'approve' || decision === 'approve_all') && kind === 'android_device_adopt') return 'chatWidgets.resolution.registered';
  if (kind === 'android_avd_assign' && (decision === 'approve' || decision === 'clean')) return `chatWidgets.resolution.avd_${decision}`;
  if (decision === 'error' && kind === 'desktop_agent') return 'chatWidgets.resolution.failed';
  return RESOLUTION_LABELS.has(decision) ? `chatWidgets.resolution.${decision}` : 'chatWidgets.resolution.other';
}

/**
 * Result line of a settled instance; null while live or when the server recorded no outcome.
 * @param {{ state?: string, props?: Record<string, any>, resolution?: { decision?: string, summary?: string, decidedAt?: string } } | null | undefined} item
 * @returns {{ decision: string, labelKey: string, summary: string, decidedAt: string } | null}
 */
export function resolvedWidgetView(item) {
  if (!item || item.state === 'live' || !item.resolution || typeof item.resolution.decision !== 'string') return null;
  const decision = item.resolution.decision;
  return {
    decision,
    labelKey: resolutionLabelKey(decision, item.props?.kind),
    summary: typeof item.resolution.summary === 'string' ? item.resolution.summary : '',
    decidedAt: typeof item.resolution.decidedAt === 'string' ? item.resolution.decidedAt : '',
  };
}

const PLAY_TILE_ACTIONS = Object.freeze(['prepare', 'submit', 'publish_draft', 'promote', 'reconcile', 'trust_folder', 'listing']);
const PLAY_TILE_TRACKS = Object.freeze(['internal', 'alpha', 'beta', 'production']);
const PLAY_STAGES = Object.freeze(['signing-key', 'tests', 'lint', 'bundle', 'build', 'manifest', 'signature']);
const PLAY_RESULTS = Object.freeze({ running: 'info', done: 'success', failed: 'error' });

/**
 * Parts of a settled Google Play card, read from the stored summary line so that cards already in
 * history get the same layout. Null when the line names no known action.
 * @param {{ type?: string, props?: Record<string, any>, resolution?: Record<string, any> } | null | undefined} item
 * @returns {{ action: string, note: string, facts: Array<{ text: string, track: boolean }>, result: string, tone: string, error: string, stage: string } | null}
 */
export function playTileView(item) {
  if (item?.type !== 'consent' || item.props?.kind !== 'play_release') return null;
  const parts = String(item.resolution?.summary || '').split(' — ').filter(Boolean);
  const at = parts.findIndex((part) => PLAY_TILE_ACTIONS.includes(part));
  if (at < 0) return null;
  const result = Object.hasOwn(PLAY_RESULTS, String(item.resolution?.result)) ? String(item.resolution?.result) : '';
  return {
    action: parts[at],
    note: parts.slice(0, at).join(' — '),
    // The separate result card of an automatic run repeats its state in the line; the badge shows it.
    facts: parts.slice(at + 1).filter((part) => part !== 'done' && part !== 'failed')
      .map((part) => ({ text: part, track: PLAY_TILE_TRACKS.includes(part) })),
    result,
    tone: result ? PLAY_RESULTS[/** @type {keyof typeof PLAY_RESULTS} */ (result)] : '',
    error: result === 'failed' ? String(item.resolution?.error || '') : '',
    stage: result === 'failed' && PLAY_STAGES.includes(String(item.resolution?.stage)) ? String(item.resolution?.stage) : '',
  };
}

/**
 * What the consent card shows while live.
 * @param {{ props?: Record<string, any>, consent?: Record<string, any> | null, consentError?: string } | null | undefined} item
 * @returns {{ kind: string, consentId: string, decisions: readonly string[], data: Record<string, any> | null, missing: boolean }}
 */
export function consentWidgetView(item) {
  const kind = typeof item?.props?.kind === 'string' ? item.props.kind : '';
  const consentId = typeof item?.props?.consent_id === 'string' ? item.props.consent_id : '';
  const data = item?.consent && typeof item.consent === 'object' ? item.consent : null;
  const decisions = kind === 'chrome_ext_domain' && data?.selfUrl ? ['allow', 'deny'] : kind === 'browser_nav' && (!data?.canShare || data.self)
    ? ['once', 'allow', 'deny'] : kind === 'play_release' && !data?.trustOffer?.length
      ? ['approve', 'deny'] : CONSENT_DECISIONS[kind] || [];
  return { kind, consentId, decisions, data, missing: !data };
}

/** Title of a consent card. @param {Parameters<typeof consentWidgetView>[0]} item */
export function consentTitleKey(item) {
  const { kind, data } = consentWidgetView(item);
  return kind === 'chrome_ext_domain' && data?.selfUrl ? 'chat.chromeExtLocalTitle' : `chatWidgets.consent.title.${kind}`;
}

/**
 * Cards that can be answered in a dialog. Signing in Cretli Admin, and the desktop consent that leads
 * to such a signature, stay on the card in the chat: the signing step opens there.
 *
 * @param {({ type?: string, state?: string } & NonNullable<Parameters<typeof consentWidgetView>[0]>) | null | undefined} item
 */
export function canOpenConsentDialog(item) {
  if (item?.type !== 'consent' || item.state !== 'live') return false;
  const { kind, data, decisions } = consentWidgetView(item);
  return Boolean(data) && decisions.length > 0 && kind !== 'admin_run'
    && !(kind === 'desktop_agent' && (data?.locked || data?.stage));
}

/**
 * @param {{ type?: string, state?: string } | null | undefined} item
 */
export function isPendingActionWidget(item) {
  return Boolean(item && item.state === 'live' && ACTION_WIDGET_TYPES.includes(String(item.type || '')));
}

/**
 * Shortcut bar state: live action widgets of the chat that are not in view.
 * @param {Array<{ id?: string, type?: string, state?: string }>} items instances of the chat
 * @param {Set<string> | string[]} visibleIds widget ids currently visible in the chat stream
 * @param {boolean} enabled Settings toggle
 * @returns {{ visible: boolean, count: number, targetIds: string[] }}
 */
export function pendingActionsView(items, visibleIds, enabled) {
  if (!enabled) return { visible: false, count: 0, targetIds: [] };
  const seen = visibleIds instanceof Set ? visibleIds : new Set(visibleIds || []);
  const pending = (Array.isArray(items) ? items : []).filter((item) => isPendingActionWidget(item) && !seen.has(String(item.id || '')));
  return { visible: pending.length > 0, count: pending.length, targetIds: pending.map((item) => String(item.id)) };
}

/** End reasons of a desktop session by the text that explains them; anything else reads as a lost connection. */
const DESKTOP_ENDS = Object.freeze({
  'released-by-agent': 'released', takeover: 'takeover', stopped: 'stopped', expired: 'expired', limit: 'limit',
  'sharing-ended': 'sharing', 'screen-locked': 'locked', 'monitor-changed': 'monitor', 'monitor-unverified': 'monitor',
  'desktop-monitor-unverified': 'monitor', logout: 'logout', 'policy-off': 'policy', 'consent-required': 'portal', 'desktop-unlock-expired': 'signature',
  revoked: 'closed', 'chat-closed': 'closed', 'chat-archived': 'closed', 'chat-deleted': 'closed',
});
/** Ends after which asking again makes no sense from this card. */
const DESKTOP_ENDS_FINAL = new Set(['released', 'policy', 'closed']);

/**
 * How a desktop session of a settled card ended; null while it runs or for another card.
 * @param {{ type?: string, props?: Record<string, any>, resolution?: Record<string, any> } | null | undefined} item
 * @returns {{ textKey: string, lockKey: string, warn: boolean, canAskAgain: boolean } | null}
 */
export function desktopEndView(item) {
  const end = item?.type === 'consent' && item.props?.kind === 'desktop_agent' ? item.resolution?.end : null;
  if (!end || typeof end.reason !== 'string') return null;
  const name = Object.hasOwn(DESKTOP_ENDS, end.reason) ? DESKTOP_ENDS[/** @type {keyof typeof DESKTOP_ENDS} */ (end.reason)]
    : item?.resolution?.decision === 'error' ? 'failed' : 'lost';
  return {
    textKey: `chatWidgets.desktopEnd.${name}`,
    lockKey: typeof end.locked === 'boolean' ? `chatWidgets.desktopEnd.${end.locked ? 'relocked' : 'unlocked'}` : '',
    warn: end.locked === false,
    canAskAgain: !DESKTOP_ENDS_FINAL.has(name),
  };
}

/** Only timeouts and lost requests can be retried. Never replay a human decision. */
export function expiredWidgetAction(item) {
  if (item?.state !== 'expired' || !item.chatId || !['timeout', 'unavailable'].includes(item.resolution?.decision)) return '';
  if (item.type === 'secret_request') return 'draft';
  if (item.type !== 'consent') return '';
  const { kind, consentId } = consentWidgetView(item);
  if (!Object.hasOwn(CONSENT_DECISIONS, kind)) return '';
  if (kind !== 'play_release' || !consentId || item.resolution.decision !== 'timeout') return 'draft';
  if (item.renewalStatus === 'available') return 'renew';
  return item.renewalStatus === 'superseded' || item.renewalStatus === 'inactive' ? '' : 'draft';
}
