import { redactText } from '../browser/redaction.js';

/**
 * Token-shaped secrets, the same families the AI quick-reply suggestions refuse to show
 * (lib/chat-quick-reply-suggestions.js); here they are replaced instead of dropping the text.
 */
const TOKEN_SECRET_RES = [
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bBearer\s+\S{8,}/gi,
  /\b(?:ghp|gho|github_pat|xox[bp]|AKIA)[A-Za-z0-9_-]{8,}/g,
  /\b[A-Fa-f0-9]{32,}\b/g,
  /\b[A-Za-z0-9+/_-]{40,}\b/g,
];

/**
 * Mask secrets in text that leaves the host for the model (or comes back from it).
 * `key=value` style credentials go through the shared redactor first, then token shapes.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function maskSecrets(value) {
  let text = redactText(String(value ?? ''));
  for (const re of TOKEN_SECRET_RES) text = text.replace(re, '[redacted]');
  return text;
}
