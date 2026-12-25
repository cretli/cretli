/**
 * Optional wait for the effect of an action. Platform independent: the adapter
 * only supplies `observe`, a read. Nothing here can send input, so neither a
 * timeout nor a failure can repeat a state-changing operation.
 *
 * `confirmed` needs proof that the condition did not hold before the action.
 */

import { guiError } from './errors.js';

export const GUI_EXPECT_STATES = Object.freeze(['appear', 'disappear']);
export const EFFECT_SETTLE_MS = 300;
export const EFFECT_POLL_MS = 500;

const KEYS = ['query', 'role', 'state'];

/** @returns {{ query: string, role?: string, state: 'appear'|'disappear' } | null} */
export function parseExpect(value) {
  if (value === undefined || value === null) return null;
  const bad = (detail) => guiError('invalid-contract', { detail });
  if (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !KEYS.includes(key))) throw bad('expect takes query, role and state');
  const { query, role, state = 'appear' } = value;
  if (typeof query !== 'string' || !query.trim() || query.length > 200) throw bad('expect.query must be 1 to 200 characters');
  if (role !== undefined && (typeof role !== 'string' || !role || role.length > 64)) throw bad('expect.role is invalid');
  if (!GUI_EXPECT_STATES.includes(state)) throw bad('expect.state must be appear or disappear');
  return { query: query.trim(), ...(role === undefined ? {} : { role }), state };
}

/** Matches sanitized labels and names only, so a query cannot probe a hidden value. */
function matches(view, { query, role }) {
  const wanted = query.toLowerCase();
  return view.entries.some((entry) => (role === undefined || entry.role === role)
    && (entry.label.toLowerCase().includes(wanted) || entry.name.toLowerCase().includes(wanted)));
}

/** Absence from an incomplete view proves nothing. */
export const conditionMet = (expect, view) => (expect.state === 'appear' ? matches(view, expect) : !view.partial && !matches(view, expect));

/** Whether meeting the condition after the action can be credited to it. */
export const provable = (expect, before) => (expect.state === 'appear' ? !before.partial && !matches(before, expect) : matches(before, expect));

/**
 * Observes until the condition holds or the deadline passes. When it cannot be
 * credited to the action anyway, one observation is enough.
 *
 * @template {{ entries: any[], partial: boolean }} V
 * @param {{ expect: NonNullable<ReturnType<typeof parseExpect>>, before: V | null, deadline: number,
 *   observe: (remainingMs: number) => Promise<V | null>, sleep: (ms: number) => Promise<unknown>,
 *   now?: () => number }} options `observe` returns null for a failure worth
 *   another look and throws for one that ends the wait.
 * @returns {Promise<{ status: 'confirmed'|'dispatched'|'unknown', met: boolean, heldBefore: boolean,
 *   view: V | null, error: any, waitedMs: number }>}
 */
export async function awaitEffect({ expect, before, deadline, observe, sleep, now = Date.now }) {
  const started = now();
  const creditable = Boolean(before) && provable(expect, before);
  const heldBefore = Boolean(before) && conditionMet(expect, before);
  let view = null, met = false, error = null;
  try {
    for (let pause = EFFECT_SETTLE_MS; ; pause = EFFECT_POLL_MS) {
      if (deadline - now() <= 0) break;
      await sleep(Math.min(pause, deadline - now()));
      const remaining = deadline - now();
      if (remaining <= 0) break;
      const next = await observe(remaining);
      if (!next) continue;
      view = next;
      met = conditionMet(expect, view);
      if (met || heldBefore) break;
    }
  } catch (failure) {
    error = failure;
  }
  const status = met ? (creditable ? 'confirmed' : 'dispatched') : 'unknown';
  return { status, met, heldBefore, view, error, waitedMs: Math.max(0, now() - started) };
}
