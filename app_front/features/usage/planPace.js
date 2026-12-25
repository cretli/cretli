const HOUR_MS = 3600000;

/** Window length by `rateLimitType` suffix (Codex prefixes non-default buckets with `<id>:`). */
function windowLengthMs(type) {
  const suffix = String(type || '').toLowerCase().split(':').pop();
  if (suffix === 'five_hour') return 5 * HOUR_MS;
  if (suffix.startsWith('seven_day')) return 7 * 24 * HOUR_MS;
  return null;
}

/**
 * Pace of a quota window: used share vs. share of the window time that has
 * already passed. `slack` > 0 means usage is behind an even burn rate.
 */
export function computePace({ type, resetMs, now, used }) {
  const length = windowLengthMs(type);
  if (!length || !Number.isFinite(resetMs) || !Number.isFinite(used)) return null;
  const elapsed = Math.min(100, Math.max(0, ((length - (resetMs - now)) / length) * 100));
  const unitMs = length <= 5 * HOUR_MS ? HOUR_MS : 24 * HOUR_MS;
  const elapsedUnits = (elapsed / 100) * (length / unitMs);
  return {
    elapsed,
    slack: elapsed - used,
    ticks: Math.round(length / unitMs),
    unit: unitMs === HOUR_MS ? 'h' : 'd',
    rate: elapsedUnits > 0.05 ? used / elapsedUnits : null,
    even: 100 / (length / unitMs),
  };
}

export function paceState(pace) {
  return Math.abs(pace.slack) < 2 ? 'even' : pace.slack > 0 ? 'ahead' : 'behind';
}

export function paceText(pace, { t, lang }) {
  const fmt = (n) => n.toLocaleString(lang, { maximumFractionDigits: 1 });
  const state = paceState(pace);
  const text = t(`chat.contextPlanPace_${state}`, { points: fmt(Math.abs(pace.slack)) });
  const rate = pace.rate == null ? '' : ' · ' + t('chat.contextPlanPaceRate', { rate: fmt(pace.rate), even: fmt(pace.even), unit: pace.unit });
  return text + rate;
}
