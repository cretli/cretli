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
  device_run: Object.freeze(['once', 'deny']),
  android_test_run: Object.freeze(['once', 'deny']),
  android_device_access: Object.freeze(['once', 'session', 'deny']),
  android_device_remove: Object.freeze(['approve', 'deny']),
  android_device_adopt: Object.freeze(['approve', 'deny']),
  widget_trust: Object.freeze(['once', 'allow', 'deny']),
  play_release: Object.freeze(['approve', 'deny']),
});

/** Widget types that wait for a human answer while `live` (the shortcut bar counts them). */
export const ACTION_WIDGET_TYPES = Object.freeze(['consent', 'secret_request', 'external_action']);

/** Known resolution decisions with a dedicated label; others fall back to a generic one. */
const RESOLUTION_LABELS = new Set(['auto', 'approve', 'failed', 'once', 'session', 'allow', 'interact', 'deny', 'timeout', 'unavailable', 'stored', 'cancelled', 'completed', 'dismissed']);

/**
 * REST call answering one prompt of `kind`, or null for a kind without a route yet.
 * @param {string} kind
 * @param {string} consentId
 * @param {string} chatId
 * @param {string} decision
 * @returns {{ url: string, body: { chatId: string, decision: string } } | null}
 */
export function consentAnswerRequest(kind, consentId, chatId, decision) {
  if (!consentId || !chatId || !(CONSENT_DECISIONS[kind] || []).includes(decision)) return null;
  const id = encodeURIComponent(consentId);
  const base = kind === 'port_expose' ? '/api/port-exposures/consent/'
    : kind === 'browser_nav' ? '/api/browser/consent/'
      : kind === 'chrome_ext_domain' ? '/api/browser/chrome-ext/domain-consents/'
      : kind === 'chrome_ext_policy' ? '/api/browser/chrome-ext/policy-consents/'
      : kind === 'chrome_ext_upload' ? '/api/browser/chrome-ext/upload-consents/'
        : kind === 'device_run' ? '/api/devices/chat-run-consents/'
          : kind === 'android_test_run' ? '/api/devices/android/test-consents/'
            : kind === 'android_device_access' ? '/api/devices/android/access-consents/'
              : kind === 'android_device_remove' ? '/api/devices/android/remove-consents/'
                : kind === 'android_device_adopt' ? '/api/devices/android/adopt-consents/'
                  : kind === 'widget_trust' ? '/api/chat-widget-security/consent/'
                    : kind === 'play_release' ? '/api/devices/android/play/consents/' : '';
  return base ? { url: `${base}${id}`, body: { chatId, decision } } : null;
}

/**
 * @param {string} decision
 * @param {string} [kind] consent kind of the card
 * @returns {string} i18n key of the outcome label
 */
export function resolutionLabelKey(decision, kind = '') {
  if (decision === 'approve' && kind === 'android_device_remove') return 'chatWidgets.resolution.removed';
  if (decision === 'approve' && kind === 'android_device_adopt') return 'chatWidgets.resolution.registered';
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

/**
 * What the consent card shows while live.
 * @param {{ props?: Record<string, any>, consent?: Record<string, any> | null, consentError?: string } | null | undefined} item
 * @returns {{ kind: string, consentId: string, decisions: readonly string[], data: Record<string, any> | null, missing: boolean }}
 */
export function consentWidgetView(item) {
  const kind = typeof item?.props?.kind === 'string' ? item.props.kind : '';
  const consentId = typeof item?.props?.consent_id === 'string' ? item.props.consent_id : '';
  const data = item?.consent && typeof item.consent === 'object' ? item.consent : null;
  const decisions = kind === 'browser_nav' && (!data?.canShare || data.self)
    ? ['once', 'allow', 'deny'] : CONSENT_DECISIONS[kind] || [];
  return { kind, consentId, decisions, data, missing: !data };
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
 * @returns {{ visible: boolean, count: number, targetId: string }}
 */
export function pendingActionsView(items, visibleIds, enabled) {
  if (!enabled) return { visible: false, count: 0, targetId: '' };
  const seen = visibleIds instanceof Set ? visibleIds : new Set(visibleIds || []);
  const pending = (Array.isArray(items) ? items : []).filter((item) => isPendingActionWidget(item) && !seen.has(String(item.id || '')));
  return { visible: pending.length > 0, count: pending.length, targetId: String(pending[0]?.id || '') };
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
