/**
 * Read-only description of Cretli's own UI for agents: the origin the server
 * itself configured as "self" for Browser (never a Host / X-Forwarded-Host
 * header or a client argument) and whether this workspace's Browser policy has
 * the human-only `allowSelfOrigin` debug opt-in.
 *
 * It never changes the policy. `lib/browser/url-policy.js` stays the only
 * gate: with the opt-in off `browser_open` on these origins is refused, with it
 * on the normal policy (DNS, redirects, ports) still applies.
 */

import { getBrowserAgentRuntime } from './agent-tools.js';
import { normalizeOrigin } from './url-policy.js';
import { SELF_ORIGIN_SETTING_PATH } from './navigation-consent.js';

/** Settings path a user follows to grant the opt-in (agents cannot). */
export { SELF_ORIGIN_SETTING_PATH } from './navigation-consent.js';

/**
 * @param {{ workspaceFolder?: string, workspaceFile?: string }} scope
 * @param {{ manager?: Record<string, any> } | null} [runtime]
 * @returns {{
 *   available: boolean,
 *   reason?: string,
 *   url: string,
 *   origins: string[],
 *   allowSelfOrigin: boolean,
 *   action: string,
 * }}
 */
export function describeCretliOwnUi(scope, runtime = getBrowserAgentRuntime()) {
  const manager = /** @type {Record<string, any> | null} */ (runtime?.manager || null);
  const origins = Array.isArray(manager?.selfOrigins)
    ? [...new Set(manager.selfOrigins.map((origin) => normalizeOrigin(origin)).filter(Boolean))]
    : [];
  if (!manager || origins.length === 0) {
    return {
      available: false,
      reason: 'self_origin_unknown',
      url: '',
      origins: [],
      allowSelfOrigin: false,
      action: 'The server does not know a trusted address of its own UI here. Ask the user to open Cretli and make the change in its Settings.',
    };
  }
  let allowSelfOrigin = false;
  try {
    const key = typeof manager.resolveWorkspaceKey === 'function'
      ? manager.resolveWorkspaceKey({ workspaceFile: scope?.workspaceFile, workspaceFolder: scope?.workspaceFolder, cwd: scope?.workspaceFolder })
      : String(scope?.workspaceFolder || '');
    allowSelfOrigin = typeof manager.policyFor === 'function' && manager.policyFor(key)?.allowSelfOrigin === true;
  } catch {
    allowSelfOrigin = false;
  }
  return {
    available: true,
    url: origins[0],
    origins,
    allowSelfOrigin,
    action: allowSelfOrigin
      ? 'browser_open on this url goes through the normal Browser policy for this workspace.'
      : `Browser cannot open Cretli's own origin for this workspace. Call browser_open anyway while the user has this chat open: they get an allow card in the chat. Otherwise only the user can allow it: ${SELF_ORIGIN_SETTING_PATH}. Agents cannot enable it themselves; do not try to work around the block.`,
  };
}
