/** Pure desktop widget props, crop model and text fallback; never accesses the desktop. */
export const FULL_DESKTOP_REGION = Object.freeze({ x: 0, y: 0, w: 1, h: 1 });
export function validDesktopRegion(r) {
  return r && typeof r === 'object' && !Array.isArray(r)
    && Object.keys(r).length === 4 && Object.keys(r).every((k) => ['x', 'y', 'w', 'h'].includes(k))
    && [r.x, r.y, r.w, r.h].every(Number.isFinite)
    && r.x >= 0 && r.y >= 0 && r.x < 1 && r.y < 1
    && r.w >= 0.02 && r.h >= 0.02 && r.w <= 1 && r.h <= 1 && r.x + r.w <= 1 && r.y + r.h <= 1;
}
export function buildDesktopWidgetModel(props) {
  return { title: props.title, region: { ...(props.region || FULL_DESKTOP_REGION) } };
}
export function describeDesktopWidgetFallback(props) {
  const { title, region: r } = buildDesktopWidgetModel(props);
  const percent = (n) => Math.round(n * 10000) / 100;
  return `Pulpit: "${title}" — ${props.region ? `wycinek ${percent(r.x)}%,${percent(r.y)}% ${percent(r.w)}%×${percent(r.h)}%` : 'cały ekran'}`;
}
export function desktopCropPoint(region, u, v) {
  const clamp = (n) => Math.max(0, Math.min(1, n));
  return { x: region.x + clamp(u) * region.w, y: region.y + clamp(v) * region.h };
}
export function desktopSelection(a, b) {
  const clamp = (n) => Math.max(0, Math.min(1, n));
  const x = Math.min(clamp(a.x), clamp(b.x)), y = Math.min(clamp(a.y), clamp(b.y));
  const w = Math.max(0.02, Math.abs(clamp(a.x) - clamp(b.x)));
  const h = Math.max(0.02, Math.abs(clamp(a.y) - clamp(b.y)));
  return { x: Math.min(x, 1 - w), y: Math.min(y, 1 - h), w, h };
}
