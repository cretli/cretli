/**
 * Keeps the Settings → Harness health cards in step with the account selection: each harness card
 * reads and unlocks limits for the default managed account, and stays on the legacy view otherwise.
 */
import { markHarnessHealthContextUnavailable, setHarnessHealthProfile } from '../harness-health/harnessHealthCard.js';
import { ACCOUNT_HARNESSES, healthProfileOfHarness } from './accountsModel.js';
import { beginHealthProfileTransaction, isCurrentHealthProfileTransaction } from './healthProfileCoordinator.js';

/**
 * @param {any} listing account listing from `GET /api/integration-profiles` (null = unknown)
 * @param {(harness: string, profile: { credentialProfileId: string, credentialProfileGeneration: number } | null) => void} [apply]
 * @param {{ revision: number, source: string }} [token]
 * @returns {boolean}
 */
export function syncHarnessHealthProfiles(listing, apply = setHarnessHealthProfile, token = beginHealthProfileTransaction('accounts')) {
  if (!listing?.ok || !isCurrentHealthProfileTransaction(token)) return false;
  for (const harness of ACCOUNT_HARNESSES) apply(harness, healthProfileOfHarness(listing, harness));
  return true;
}

export { beginHealthProfileTransaction, isCurrentHealthProfileTransaction };
export { markHarnessHealthContextUnavailable };
