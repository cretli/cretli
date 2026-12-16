import { antiReflexFromSummary, readAutonomyState } from './decision-autonomy.js';
import { getDecisionHistorySummary } from './decision-store.js';

/**
 * Adds the anti-reflex state of the card's workspace to a resolved `decision` widget reference.
 * A failed read keeps the answer as it is: the resolve route still enforces the rules.
 *
 * @param {string} dataDir
 * @param {Record<string, any>} result
 * @returns {Promise<Record<string, any>>}
 */
export async function withDecisionAutonomy(dataDir, result) {
  const folder = result?.state === 'found' ? result.decision?.workspaceFolder : '';
  if (!folder) return result;
  try {
    const summary = await getDecisionHistorySummary(dataDir, folder);
    return { ...result, autonomy: antiReflexFromSummary(summary, readAutonomyState(dataDir).policy) };
  } catch {
    return result;
  }
}
