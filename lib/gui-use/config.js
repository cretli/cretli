/**
 * Server gate for the new GUI Use APIs. Off by default; only the literal value
 * "1" turns it on. Existing tools never consult this flag, so disabling it
 * leaves their behaviour untouched. New GUI APIs must call
 * `assertGuiUseEnabled` before any device or browser work.
 */

import { guiError } from './errors.js';

export const GUI_USE_ENV = 'CRETLI_GUI_USE_ENABLED';

/**
 * Reads the flag on every call so an isolated test instance (or a test) can
 * toggle it through its own environment.
 * @param {Record<string, string | undefined>} [env]
 */
export function guiUseEnabled(env = process.env) {
  return env[GUI_USE_ENV] === '1';
}

/** @param {Record<string, string | undefined>} [env] */
export function assertGuiUseEnabled(env = process.env) {
  if (!guiUseEnabled(env)) throw guiError('feature-disabled');
}
