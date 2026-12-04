/**
 * Fanout caps shared by the delegation settings schema and the parent-width
 * gate. Kept dependency-free so both sides can import it without side effects.
 */

/** Upper bound of `parallel_implement_fanout` (concurrent implement/fix jobs per parent). */
export const PARALLEL_IMPLEMENT_FANOUT_MAX = 5;
