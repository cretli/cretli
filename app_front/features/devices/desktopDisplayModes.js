/** Choose a driver-advertised mode by aspect ratio first, then logical pixel size. */
export function nearestDisplayMode(modes, width, height) {
  if (!Array.isArray(modes) || !modes.length || width <= 0 || height <= 0) return null;
  const score = (mode) => Math.abs(Math.log((mode.width / mode.height) / (width / height))) * 8
    + Math.abs(Math.log((mode.width * mode.height) / (width * height)));
  return [...modes].sort((a, b) => score(a) - score(b))[0];
}
