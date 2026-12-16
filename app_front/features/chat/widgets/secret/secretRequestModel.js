/**
 * Pure view model of the `secret_request` chat widget, kept DOM-free so it can be unit tested in
 * node. The server owns every value shown here: props are `{ name, label, validate? }`, the live
 * side-channel data (`secret: { token, expiresAt, exists }`) comes from `GET /api/chat-widgets/:id`
 * and the outcome from the instance `resolution`. The secret value itself is never part of it.
 */

/** Server codes the card explains with a dedicated message; others use a generic one. */
const ERROR_KEYS = new Set([
  'empty_secret_value', 'secret_value_too_large', 'secret_value_multiline', 'secret_value_not_url',
  'secret_exists', 'secret_target_unsafe', 'invalid_secret_token',
]);

/**
 * @param {{ props?: Record<string, any>, secret?: Record<string, any> | null, state?: string } | null | undefined} item
 * @returns {{ name: string, label: string, validate: string, token: string, expiresAt: string, exists: boolean, missing: boolean }}
 */
export function secretRequestView(item) {
  const props = item?.props || {};
  const secret = item?.secret && typeof item.secret === 'object' ? item.secret : null;
  return {
    name: typeof props.name === 'string' ? props.name : '',
    label: typeof props.label === 'string' ? props.label : '',
    validate: typeof props.validate === 'string' ? props.validate : 'single_line',
    token: typeof secret?.token === 'string' ? secret.token : '',
    expiresAt: typeof secret?.expiresAt === 'string' ? secret.expiresAt : '',
    exists: secret?.exists === true,
    missing: !secret || typeof secret.token !== 'string' || !secret.token,
  };
}

/**
 * Side-channel request. The value is only in this body, sent once over the UI session.
 * @param {string} widgetId
 * @param {string} chatId
 * @param {string} token
 * @param {{ action: 'store', value: string, replace: boolean } | { action: 'cancel' }} input
 * @returns {{ url: string, body: Record<string, unknown> } | null}
 */
export function secretSubmitRequest(widgetId, chatId, token, input) {
  if (!widgetId || !token) return null;
  const url = `/api/chat-widgets/${encodeURIComponent(widgetId)}/secret`;
  if (input?.action === 'cancel') return { url, body: { token, chatId, action: 'cancel' } };
  if (input?.action !== 'store' || typeof input.value !== 'string' || !input.value) return null;
  return { url, body: { token, chatId, action: 'store', value: input.value, replace: input.replace === true } };
}

/**
 * @param {string} code server error code
 * @returns {string} i18n key
 */
export function secretErrorKey(code) {
  return ERROR_KEYS.has(code) ? `chatWidgets.secret.error.${code}` : 'chatWidgets.secret.error.generic';
}

/**
 * Whole minutes left until `expiresAt` (at least 0), or null when unknown.
 * @param {string} expiresAt
 * @param {number} [nowMs]
 */
export function secretMinutesLeft(expiresAt, nowMs = Date.now()) {
  const at = Date.parse(expiresAt);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, Math.ceil((at - nowMs) / 60000));
}
