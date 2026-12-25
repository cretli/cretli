/** Pure calculations of the install statistics panel (no DOM), shared by the component and its tests. */

export const PERIODS = Object.freeze([7, 30, 90]);
export const METRICS = Object.freeze(['active', 'installs', 'upgrades', 'uninstalls']);

/** Sum of the known values, or `null` when none is known. @param {(number | null)[]} values */
const sum = (values) => { const known = values.filter((value) => value !== null); return known.length ? known.reduce((a, b) => Number(a) + Number(b), 0) : null; };
/** Newest known value. @param {(number | null)[]} values */
const last = (values) => values.findLast((value) => value !== null) ?? null;

/**
 * Days of the chosen period and one figure per metric: the newest level for active devices, a sum for the rest.
 * `change` compares with the period before it and is `null` unless the report covers that period completely.
 * @param {Record<string, any>[]} days oldest first, one entry per calendar day
 * @param {number} period
 */
export function periodView(days, period) {
  const shown = days.slice(-period), before = days.length >= period * 2 ? days.slice(-period * 2, -period) : null;
  const totals = Object.fromEntries(METRICS.map((metric) => {
    const read = metric === 'active' ? last : sum;
    const value = read(shown.map((day) => day[metric])), previous = before ? read(before.map((day) => day[metric])) : null;
    return [metric, { value, change: value === null || previous === null ? null : value - previous }];
  }));
  return { days: shown, totals };
}

/** Round axis top for small counts: 1, 2, 5, 10, 20, 50… @param {number} max */
export function niceMax(max) {
  if (!(max > 1)) return 1;
  const power = 10 ** Math.floor(Math.log10(max));
  return /** @type {number} */ ([1, 2, 5, 10].map((step) => step * power).find((value) => value >= max));
}

/**
 * Geometry of one series in a 0..width × 0..height box with a zero baseline. Unknown days draw nothing and break the line.
 * @param {(number | null)[]} values
 * @param {{ width: number, height: number }} box
 */
export function chartGeometry(values, { width, height }) {
  const max = niceMax(Math.max(0, ...values.map((value) => value || 0))), slot = width / Math.max(1, values.length);
  const y = (value) => height - value / max * height;
  const bar = Math.max(1, Math.min(24, slot * 0.8));
  const points = values.map((value, i) => ({ value, center: slot * (i + 0.5), x: slot * i, y: value === null ? null : y(value) }));
  let path = '', drawing = false;
  for (const point of points) {
    if (point.y === null) { drawing = false; continue; }
    path += `${drawing ? 'L' : 'M'}${point.center.toFixed(2)} ${point.y.toFixed(2)}`; drawing = true;
  }
  return { max, slot, bar, points, path };
}
