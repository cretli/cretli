/**
 * Stable GUI Use error codes and the retry rule of each.
 *
 * Retry rules:
 * - `never`: repeating the same request cannot succeed.
 * - `after-read`: read the view again, then act on a fresh ref.
 * - `after-delay`: the same request may be repeated after `retryAfterMs`.
 *
 * A rule never authorizes repeating a mutation on its own: once input may have
 * reached the target (`dispatched`, `confirmed` or `unknown`), see `mayRetry`.
 */

export const GUI_ERRORS = Object.freeze({
  'feature-disabled': { httpStatus: 403, retry: 'never' },
  'unsupported-schema-version': { httpStatus: 400, retry: 'never' },
  'invalid-contract': { httpStatus: 400, retry: 'never' },
  'capability-unavailable': { httpStatus: 422, retry: 'never' },
  'action-unavailable': { httpStatus: 422, retry: 'never' },
  'element-disabled': { httpStatus: 409, retry: 'after-read' },
  'foreign-scope': { httpStatus: 403, retry: 'never' },
  'unknown-ref': { httpStatus: 404, retry: 'after-read' },
  'stale-view': { httpStatus: 409, retry: 'after-read' },
  'stale-generation': { httpStatus: 409, retry: 'after-read' },
  'element-not-found': { httpStatus: 404, retry: 'after-read' },
  'ambiguous-element': { httpStatus: 409, retry: 'never' },
  'unsupported-window': { httpStatus: 409, retry: 'after-read' },
  'access-denied': { httpStatus: 403, retry: 'never' },
  'target-unavailable': { httpStatus: 409, retry: 'after-delay' },
  'target-busy': { httpStatus: 409, retry: 'after-delay' },
  timeout: { httpStatus: 504, retry: 'after-read' },
});

/** Upper bound accepted for `retryAfterMs`. */
export const MAX_RETRY_AFTER_MS = 5 * 60 * 1000;

/** The one range rule for `retryAfterMs`, in thrown errors and in results. */
export function isRetryAfterMs(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_RETRY_AFTER_MS;
}

/** True only for catalogue codes, not for inherited object keys. */
export function isGuiErrorCode(code) {
  return typeof code === 'string' && Object.hasOwn(GUI_ERRORS, code);
}

/**
 * @param {keyof typeof GUI_ERRORS} code
 * @param {{ detail?: string, retryAfterMs?: number }} [options] `detail` must
 * never carry screen content or typed text.
 */
export function guiError(code, { detail, retryAfterMs } = {}) {
  if (!isGuiErrorCode(code)) throw new TypeError(`unknown GUI error code: ${code}`);
  if (retryAfterMs !== undefined && !isRetryAfterMs(retryAfterMs)) throw new TypeError('retryAfterMs is out of range');
  const spec = GUI_ERRORS[code];
  const error = new Error(detail ? `${code}: ${detail}` : code);
  return Object.assign(error, {
    code,
    status: spec.httpStatus,
    retry: spec.retry,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  });
}

/**
 * Whether a caller may repeat a request automatically.
 * @param {{ mutation: boolean, status?: 'dispatched'|'confirmed'|'unknown', code?: string }} outcome
 * `status` is absent when the request was refused before any input.
 */
export function mayRetry({ mutation, status, code }) {
  if (mutation && status) return false;
  const rule = code ? GUI_ERRORS[code]?.retry : undefined;
  // A mutation refused with `after-read` needs a new ref, so it is a new request.
  return rule === 'after-delay' || (!mutation && rule === 'after-read');
}
