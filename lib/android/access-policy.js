/**
 * The single agent/runner access policy for Android devices. Every entry point
 * that lets an agent or the test runner touch a device (all `android_*` MCP
 * tools, the runner, fleet REST) calls `check` before any ADB work. There is
 * no global bypass: the former `androidMcpAllowPhysical` setting is ignored.
 *
 * Emulators are always allowed. A physical device is allowed iff:
 *   registered (workspace-visible) ∧ testPool ∧
 *   [ (personal=false ∧ use=free) ∨ (release window open ∧ use ∈ {free, busy}) ]
 * `unknown` and `locked` always block. The human-use classification runs only
 * after the cheap registry checks pass.
 */

import { androidError } from './adb.js';
import { classifyDeviceUse } from './device-use.js';
import { getAndroidFleet } from './fleet.js';

export const POLICY_ERRORS = Object.freeze({
  notInPool: 'device-not-in-pool',
  notReleased: 'device-not-released',
  inHumanUse: 'device-in-human-use',
  locked: 'device-locked',
});

/** Formats a compact diagnostic suffix for policy error messages. */
function describeUse(use) {
  if (!use?.reason) return '';
  return use.foreground ? `${use.reason} (${use.foreground})` : use.reason;
}

/**
 * @param {{ fleet?: ReturnType<typeof getAndroidFleet>, classify?: typeof classifyDeviceUse, classifyOptions?: Record<string, any> }} [options]
 */
export function createAndroidAccessPolicy(options = {}) {
  const fleet = () => options.fleet || getAndroidFleet();
  const classify = options.classify || classifyDeviceUse;

  return {
    /**
     * Throws a stable error code when the caller may not use `serial`.
     * Set `requireScreenFree: false` for background-only operations that do not
     * interact with or read the screen (e.g. `android_lease`, `android_install`);
     * registry membership, testPool and personal/release checks still apply.
     * @param {string} serial
     * @param {{ workspace?: string, allowPackages?: Iterable<string>, requireScreenFree?: boolean }} [opts]
     * @returns {Promise<{ serial: string, kind: 'emulator'|'registered', deviceId?: string, use?: { state: string, reason: string, foreground?: string }, released?: boolean }>}
     */
    async check(serial, { workspace, allowPackages = [], requireScreenFree = true } = {}) {
      const target = fleet().resolve(serial, { workspace });
      if (target.kind === 'emulator') return { serial, kind: 'emulator' };
      if (target.kind === 'forbidden-emulator') {
        if (target.reason === 'assignment-uncertain') throw androidError('emulator-assignment-uncertain', 403);
        // Never leak the owning project or trigger an adoption card for a managed AVD.
        throw androidError(POLICY_ERRORS.notInPool, 403);
      }
      if (target.kind !== 'registered' && target.otherWorkspace) {
        // Same stable code; the message tells the agent the device exists, only in another workspace.
        throw Object.assign(androidError(POLICY_ERRORS.notInPool, 403), {
          otherWorkspace: target.otherWorkspace,
          message: `${POLICY_ERRORS.notInPool}: registered in another workspace (${target.otherWorkspace}), not in this one. Register it in this project's Devices panel to use it here.`,
        });
      }
      if (target.kind !== 'registered' || target.entry.testPool !== true) throw androidError(POLICY_ERRORS.notInPool, 403);
      const released = target.releasePermanent === true || (target.releaseUntil !== null && target.releaseUntil !== undefined);
      if (target.entry.personal !== false && !released) {
        throw Object.assign(androidError(POLICY_ERRORS.notReleased, 403), {
          deviceId: target.entry.id,
          deviceName: target.entry.name,
        });
      }
      if (!requireScreenFree) return { serial, kind: 'registered', deviceId: target.entry.id, released };
      const use = await classify(serial, { ...(options.classifyOptions || {}), allowPackages });
      const detail = describeUse(use);
      if (use.state === 'locked') {
        const err = androidError(POLICY_ERRORS.locked, 409);
        if (detail) err.message = `${POLICY_ERRORS.locked}: ${detail}`;
        throw Object.assign(err, { use });
      }
      if (use.state === 'free' || (use.state === 'busy' && released)) return { serial, kind: 'registered', deviceId: target.entry.id, use, released };
      const err = androidError(POLICY_ERRORS.inHumanUse, 409);
      if (detail) err.message = `${POLICY_ERRORS.inHumanUse}: ${detail}`;
      throw Object.assign(err, { use, deviceId: target.entry.id, deviceName: target.entry.name });
    },
  };
}

let shared = null;
/** Process-wide policy over the shared fleet. */
export function getAndroidAccessPolicy() {
  if (!shared) shared = createAndroidAccessPolicy();
  return shared;
}
export function setAndroidAccessPolicy(policy) { shared = policy; }
