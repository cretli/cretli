import { androidError } from './adb.js';

/** Android's Settings.System.FONT_SCALE default is 1.0 when the row is absent. */
export function effectiveFontScale(raw) {
  if (raw === 'null') return '1';
  if (!/^(?:[0-9]+(?:\.[0-9]+)?)$/.test(raw) || !Number.isFinite(Number(raw)) || Number(raw) <= 0) return null;
  return String(Number(raw));
}

/** Preserve absent database rows rather than persisting a guessed previous value. */
export async function restoreSystemSetting(shell, key, raw) {
  await shell(raw === 'null' ? ['settings', 'delete', 'system', key] : ['settings', 'put', 'system', key, raw], { restore: true });
}

/** wm size uses natural dimensions; input reports the observed surface rotation. */
export async function applyProfileOrientation(shell, desired, restore) {
  const previous = [];
  for (const key of ['accelerometer_rotation', 'user_rotation']) {
    const raw = (await shell(['settings', 'get', 'system', key])).trim();
    if (raw !== 'null' && !/^[0-3]$/.test(raw)) throw androidError('orientation-state-unavailable', 409);
    previous.push([key, raw]);
  }
  const size = await shell(['wm', 'size']);
  const dimensions = /Override size:\s*(\d+)x(\d+)/.exec(size) || /Physical size:\s*(\d+)x(\d+)/.exec(size);
  if (!dimensions || dimensions[1] === dimensions[2]) throw androidError('natural-orientation-unavailable', 409);
  const naturalLandscape = Number(dimensions[1]) > Number(dimensions[2]);
  const rotation = (desired === 'landscape') === naturalLandscape ? 0 : 1;
  restore(async () => { for (const [key, raw] of [...previous].reverse()) await restoreSystemSetting(shell, key, raw); });
  await shell(['settings', 'put', 'system', 'accelerometer_rotation', '0']);
  await shell(['settings', 'put', 'system', 'user_rotation', String(rotation)]);
  // Rotation can settle asynchronously. Never count an unobserved request as coverage.
  for (let attempt = 0; attempt < 5; attempt++) {
    const input = await shell(['dumpsys', 'input']);
    const observed = /SurfaceOrientation:\s*([0-3])\b/.exec(input) || /(?:Viewport|DisplayViewport)[^\n]*displayId=0[^\n]*orientation=([0-3])\b/.exec(input);
    if (observed && Number(observed[1]) === rotation) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw androidError('orientation-change-unverified', 409);
}
