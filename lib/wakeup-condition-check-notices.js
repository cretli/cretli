/**
 * Scheduler hooks for timed and conditional actions. Chat runs display their
 * own brief, so announceChat is a no-op. Disabled actions publish nothing.
 */

import { CONDITION_CHECK_KIND } from './wakeup-condition-check.js';

/**
 * @param {{ readSettings: () => { enabled: boolean }, publish: (payload: object) => Promise<unknown> }} deps
 * @returns {{ notify: Function, announceChat: Function }}
 */
export function createConditionCheckAnnouncers(deps) {
  const isOurs = (payload) => payload?.record?.kind === CONDITION_CHECK_KIND;
  return {
    notify: async (payload) => {
      if (!isOurs(payload) || deps.readSettings().enabled === false) return;
      await deps.publish(payload);
    },
    announceChat: async () => {},
  };
}
