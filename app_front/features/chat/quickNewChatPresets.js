/**
 * Harness+model pairs offered by the header quick new-chat menu (long press on "+").
 *
 * Order: the pair last picked in the new-chat modal, then pairs of the most recently used chats,
 * then favourites to fill the remaining slots. Pairs are unique and filtered by `isAllowed`
 * (disabled harnesses or models must not be offered).
 */

/** @typedef {{ harness: string, model: string }} QuickNewChatPreset */

export const QUICK_NEW_CHAT_PRESET_LIMIT = 4;

/**
 * @param {unknown} harness
 * @param {unknown} model
 * @returns {QuickNewChatPreset | null}
 */
function toPreset(harness, model) {
  const h = typeof harness === 'string' ? harness.trim().toLowerCase() : '';
  const m = typeof model === 'string' ? model.trim() : '';
  if (!m) return null;
  return { harness: h || 'sdk', model: m };
}

/**
 * @param {{
 *   lastExecutor?: { harness?: string, model?: string } | null,
 *   recentModels?: Map<string, number> | null,
 *   favorites?: Array<{ harness?: string, model?: string }> | null,
 *   isAllowed?: (preset: QuickNewChatPreset) => boolean,
 *   limit?: number,
 * }} input `recentModels` is keyed `harness\u0000model` with a last-used timestamp
 *   (see `buildNewChatRecency`).
 * @returns {QuickNewChatPreset[]}
 */
export function buildQuickNewChatPresets(input = {}) {
  const limit = Number.isInteger(input.limit) && input.limit > 0 ? input.limit : QUICK_NEW_CHAT_PRESET_LIMIT;
  const isAllowed = typeof input.isAllowed === 'function' ? input.isAllowed : () => true;
  /** @type {QuickNewChatPreset[]} */
  const out = [];
  const seen = new Set();

  /** @param {QuickNewChatPreset | null} preset */
  function push(preset) {
    if (!preset || out.length >= limit) return;
    const key = `${preset.harness}\u0000${preset.model}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (isAllowed(preset)) out.push(preset);
  }

  const last = input.lastExecutor;
  if (last) push(toPreset(last.harness, last.model));

  const recent = input.recentModels instanceof Map ? Array.from(input.recentModels) : [];
  recent.sort((a, b) => b[1] - a[1]);
  for (const [key] of recent) {
    const [harness, model] = String(key).split('\u0000');
    push(toPreset(harness, model));
  }

  for (const row of Array.isArray(input.favorites) ? input.favorites : []) {
    push(toPreset(row?.harness, row?.model));
  }
  return out;
}
