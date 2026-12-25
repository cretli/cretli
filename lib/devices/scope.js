/**
 * Projects a registered device is available in.
 *
 * An entry keeps its first project in `workspace` ('' = every project) and any further ones in
 * `sharedWith`, so files written before `sharedWith` existed keep their meaning.
 */

export const MAX_DEVICE_PROJECTS = 50;
const MAX_FOLDER_LENGTH = 1024;

/** @param {unknown} value @returns {string|null} trimmed folder, null when it cannot be one */
function folder(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text && text.length <= MAX_FOLDER_LENGTH && !/[\0\r\n]/.test(text) ? text : null;
}

/** Further projects next to `workspace`: unique, bounded, empty for a device of every project. */
export function sanitizeSharedWith(input, workspace) {
  if (!workspace || !Array.isArray(input)) return [];
  const folders = input.map(folder).filter((item) => item && item !== workspace);
  return [...new Set(/** @type {string[]} */ (folders))].slice(0, MAX_DEVICE_PROJECTS - 1);
}

/** @param {Record<string, any>} device @returns {string[]} project folders; empty = every project */
export function deviceProjects(device) {
  return device?.workspace ? [device.workspace, ...(device.sharedWith || [])] : [];
}

/** @param {Record<string, any>} device @param {string|undefined} [workspace] */
export function deviceVisible(device, workspace) {
  return !device.workspace || Boolean(workspace && deviceProjects(device).includes(workspace));
}

/** True when at least one project that can use `entry` cannot see `other`, so its claim is hidden there. */
export function deviceHiddenFrom(entry, other) {
  if (!other.workspace) return false;
  const seen = new Set(deviceProjects(other));
  const own = deviceProjects(entry);
  return !own.length || own.some((project) => !seen.has(project));
}

/** Store patch of a device available in every project. Only for an explicit choice of the owner. */
export const ALL_PROJECTS = Object.freeze({ workspace: '', sharedWith: /** @type {string[]} */ ([]) });

/** @param {string} workspace @param {string[]} projects */
function bounded(workspace, projects) {
  const all = new Set([workspace, ...projects]);
  return all.size > MAX_DEVICE_PROJECTS ? null : { workspace, sharedWith: [...all].filter((item) => item !== workspace) };
}

/**
 * Store patch that adds one project. Null when the project is unknown (a missing or invalid folder
 * never means "every project") or the list is full.
 */
export function shareWithProject(device, workspace) {
  if (!folder(workspace)) return null;
  return device.workspace ? bounded(device.workspace, [...(device.sharedWith || []), workspace]) : { ...ALL_PROJECTS };
}

/** Store patch for a merged entry: every project of both, all when either had all, null when too many. */
export function mergedProjects(a, b) {
  if (!a.workspace || !b.workspace) return { workspace: '', sharedWith: [] };
  return bounded(a.workspace, [...deviceProjects(a), ...deviceProjects(b)]);
}

/** True when `expected` lists exactly the projects `device` has now (order does not matter). */
export function sameProjects(device, expected) {
  if (!Array.isArray(expected)) return false;
  const now = deviceProjects(device), seen = new Set(expected);
  return seen.size === now.length && now.every((project) => seen.has(project));
}

/**
 * Owner's choice from the UI: `'all'` or a list of project folders. The current first project stays
 * first while it is on the list.
 * @param {Record<string, any>} device @param {unknown} projects
 * @returns {{ workspace: string, sharedWith: string[] } | null} null for an invalid choice
 */
export function projectsPatch(device, projects) {
  if (projects === 'all') return { workspace: '', sharedWith: [] };
  if (!Array.isArray(projects) || !projects.length || projects.length > MAX_DEVICE_PROJECTS) return null;
  const folders = projects.map(folder);
  if (folders.includes(null)) return null;
  const list = /** @type {string[]} */ (folders);
  const workspace = list.includes(device.workspace) ? device.workspace : list[0];
  return { workspace, sharedWith: list.filter((item) => item !== workspace) };
}
