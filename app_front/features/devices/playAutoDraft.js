/**
 * Pure rules of the Google Play auto-approval card (no DOM, no Lit), kept apart so they can be tested
 * in Node: which modes need an extra confirmation, when the "enable" click may send its PUT, how the
 * draft resets when the target changes, and how a request is scoped to the chat.
 */
import { PLAY_AUTO_BROAD_MODES, PLAY_AUTO_WIDGET_MODES } from '../../../lib/chat-widgets/types/settings.js';

export const BASE = '/api/devices/android/play/auto-approve';
export const SAFE_MODE = 'prepare5s';

/**
 * A mode that also approves publishing needs the extra confirmation; the 5 s preparation does not.
 * @param {string} mode
 */
export function isBroadAutoMode(mode) {
  return PLAY_AUTO_BROAD_MODES.includes(mode);
}

/**
 * Whether the "enable" click may send its PUT.
 * @param {{ packageName: string, mode: string, confirmed: boolean }} draft
 */
export function canApplyAutoMode(draft) {
  if (!draft.packageName || !PLAY_AUTO_WIDGET_MODES.includes(draft.mode)) return false;
  return !isBroadAutoMode(draft.mode) || draft.confirmed === true;
}

/**
 * Draft after the package or folder changed: a broader mode never travels to another project, so the
 * mode returns to the 5 s preparation and the worktree option and the confirmation are cleared.
 * @param {{ packageName: string, mode: string, confirmed: boolean, worktrees: boolean }} draft
 */
export function resetDraftForTarget(draft) {
  return { ...draft, mode: SAFE_MODE, confirmed: false, worktrees: false };
}

/**
 * Draft of a freshly mounted card. The agent's mode is only preselected; `confirmed` always starts
 * false, so a broad proposal needs the checkbox ticked by the human before the PUT is allowed.
 * @param {{ packageName?: string, mode?: string }} [proposal]
 */
export function initialDraft(proposal = {}) {
  const mode = PLAY_AUTO_WIDGET_MODES.includes(proposal.mode || '') ? /** @type {string} */ (proposal.mode) : SAFE_MODE;
  return { packageName: proposal.packageName || '', mode, confirmed: false, worktrees: false };
}

/**
 * Draft after the human edited the package field; unchanged value keeps the draft as is.
 * @param {{ packageName: string, mode: string, confirmed: boolean, worktrees: boolean }} draft
 * @param {string} packageName
 */
export function draftAfterPackageChange(draft, packageName) {
  return packageName === draft.packageName ? draft : resetDraftForTarget({ ...draft, packageName });
}

/**
 * Draft after the human edited the build folder field; a changed folder resets like a package change.
 * @param {{ packageName: string, mode: string, confirmed: boolean, worktrees: boolean }} draft
 * @param {string} previousFolder
 * @param {string} folder
 */
export function draftAfterFolderChange(draft, previousFolder, folder) {
  return folder === previousFolder ? draft : resetDraftForTarget(draft);
}

/**
 * @param {string} path route suffix after `/auto-approve`
 * @param {string} chatId
 * @param {Record<string, string>} [query]
 */
export function autoRoute(path, chatId, query = {}) {
  const params = new URLSearchParams({ ...query, chatId });
  return `${BASE}${path}?${params}`;
}
