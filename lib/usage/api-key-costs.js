import { billedTotalTokens, resolveAccountingScope } from './usage-contract.js';
import { readUsageEvents, warmUsageEvents } from '../persist/usage-persist.js';

/** @param {number} now */
function costWindow(now) {
  const to = new Date(now).toISOString();
  return { from: new Date(Date.parse(to) - 30 * 86400000).toISOString().slice(0, 10), to };
}

/**
 * Load the days `readApiKeyCosts()` needs without holding up the server.
 * @param {{ dataDir?: string, now?: number }} [options]
 */
export function warmApiKeyCosts({ dataDir, now = Date.now() } = {}) {
  return warmUsageEvents({ dataDir, ...costWindow(now) });
}

/**
 * Daily totals allow independent billing anniversaries without re-reading the journal.
 * @param {{ dataDir?: string, now?: number }} [options]
 */
export function readApiKeyCosts({ dataDir, now = Date.now() } = {}) {
  const { from, to } = costWindow(now);
  const groups = new Map();
  const recent = [];
  for (const event of readUsageEvents({ dataDir, from, to, shared: true })) {
    if (!event.keyTag || event.source !== 'server' || event.eventType === 'run'
      || event.billingMode === 'subscription' || event.billingClass === 'subscription_quota'
      || resolveAccountingScope(event) !== 'own' || event.at > to) continue;
    const { keyTag, model, feature } = event;
    const provider = event.provider === 'other' && /^claude-/i.test(model) ? 'anthropic' : event.provider;
    if (feature === 'quick-replies' || feature === 'auto-title') {
      recent.push({ at: event.at, provider, keyTag, model, feature, includesTitle: event.includesTitle === true, usd: event.usd });
    }
    const day = event.at.slice(0, 10);
    const id = JSON.stringify([provider, day, keyTag, model, feature]);
    const row = groups.get(id) || { provider, day, keyTag, model, feature, micros: 0, tokens: 0, missing: 0 };
    if (Number.isFinite(event.usd)) row.micros += Math.round(event.usd * 1e6);
    else row.missing++;
    row.tokens += billedTotalTokens(event.tokens, event.harness);
    groups.set(id, row);
  }
  recent.sort((a, b) => b.at.localeCompare(a.at));
  return { ok: true, recent: recent.slice(0, 30), today: to.slice(0, 10), rows: [...groups.values()] };
}
