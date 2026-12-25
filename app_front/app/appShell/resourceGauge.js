/**
 * Geometry and colour of the header resource gauge. Pure functions: the server still decides the
 * admission level, this only turns the same measurements into a needle position.
 */

/** Dial range reserved for each server level, so the needle never contradicts the label. */
const LEVEL_ZONES = [[0, 0.5], [0.5, 0.7], [0.7, 0.85], [0.85, 1]];

// Breakpoints mirror the thresholds of `pressureLevel()` in lib/host-pressure.js.
/** @type {Array<[number, number]>} */
const FREE_UNITS = [[0, 1], [6, 0.85], [10, 0.7], [16, 0.5], [64, 0]];
/** @type {Array<[number, number]>} */
const PSI = [[0, 0], [1, 0.5], [5, 0.7], [20, 0.85], [100, 1]];
// A busy CPU does not hold back new work, so it stops short of the critical zone.
/** @type {Array<[number, number]>} */
const CPU = [[0, 0], [1, 0.6], [2, 0.84]];

const SWEEP_DEG = 270;

/**
 * Piecewise linear interpolation, clamped to the first and last point.
 * @param {Array<[number, number]>} points
 * @param {number} x
 */
function interpolate(points, x) {
  if (x <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i += 1) {
    const [x1, y1] = points[i];
    if (x > x1) continue;
    const [x0, y0] = points[i - 1];
    return y0 + ((x - x0) / (x1 - x0)) * (y1 - y0);
  }
  return points[points.length - 1][1];
}

/**
 * @param {{ level: number, availableBytes?: number | null, totalBytes?: number, psi?: number, load?: number, cores?: number }} data
 * @returns {{ value: number, memory: number | null, cpu: number | null, parts: { memory: number, psi: number, cpu: number } }}
 *   Needle position 0–1, used shares, and the dial position of each measurement on its own.
 */
export function gaugeReading({ level, availableBytes, totalBytes = 0, psi = 0, load = NaN, cores = 0 }) {
  const memoryKnown = availableBytes != null && totalBytes > 0;
  const freeUnits = memoryKnown ? availableBytes / Math.min(1024 ** 3, totalBytes / 64) : 64;
  const cpu = cores > 0 && Number.isFinite(load) ? load / cores : null;
  const parts = { memory: interpolate(FREE_UNITS, freeUnits), psi: interpolate(PSI, psi), cpu: interpolate(CPU, cpu ?? 0) };
  const [low, high] = LEVEL_ZONES[level] || LEVEL_ZONES[0];
  // The level lags behind the samples on purpose; keep the memory reading inside its zone.
  const pressure = Math.min(high, Math.max(low, parts.memory, parts.psi));
  return {
    value: Math.max(pressure, parts.cpu),
    memory: memoryKnown ? 1 - availableBytes / totalBytes : null,
    cpu,
    parts,
  };
}

/** @param {number} value Needle position 0–1. */
export function gaugeAngle(value) {
  return (value - 0.5) * SWEEP_DEG;
}

/**
 * Green up to a quarter of the dial, yellow in the middle, red from the critical zone on.
 * @param {number} value Needle position 0–1.
 */
export function gaugeColor(value) {
  const mix = (to, from, share) => `color-mix(in srgb, var(${to}) ${Math.round(Math.min(1, Math.max(0, share)) * 100)}%, var(${from}))`;
  return value < 0.55
    ? mix('--cr-warn', '--cr-success', (value - 0.25) / 0.3)
    : mix('--cr-error', '--cr-warn', (value - 0.55) / 0.3);
}
