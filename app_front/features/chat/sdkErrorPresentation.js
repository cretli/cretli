import { t } from '../../i18n/index.js';

/**
 * Run completion and error frames can describe the same failure in either order.
 * @param {any} chat
 * @param {unknown} message
 * @param {unknown} [code]
 */
export function appendSdkErrorOnce(chat, message, code = '') {
  const text = String(message || code || 'unknown').trim();
  if (chat._lastShownSdkErrorText === text) return false;
  chat._lastShownSdkErrorText = text;
  const key = {
    cursor_rate_limit: 'chat.sdkRateLimitError',
    cursor_auth_error: 'chat.sdkAuthError',
    qwen_quota: 'chat.qwenQuotaError',
    qwen_rate_limit: 'chat.qwenQuotaError',
    qwen_auth: 'chat.qwenAuthError',
  }[String(code || '')];
  const formatted = key ? t(key, { detail: text }) : text;
  if (code === 'run_stuck_auto_recovery') chat._sdkRichView.appendMetaNotice(formatted);
  else chat._sdkRichView.appendError(formatted);
  return true;
}
