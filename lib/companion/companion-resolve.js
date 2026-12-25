/**
 * Map what is open on the phone (app package, page URL, screen name) to a
 * project of the registry and the workspace a report should go to.
 *
 * Ranking: an Android package match beats a URL match; among URL matches the
 * longer (more specific) pattern wins; exact hosts win equal-length ties. Ties across workspaces
 * are ambiguous. The screen
 * hint is the longest matching screen pattern of the chosen project.
 */

import { screenMatchesPattern, urlMatchesPattern } from '../projects/triggers.js';
import { isWorkspaceModelV2, resolveProjectWorkspace } from '../projects/workspace-model.js';

const PACKAGE_SCORE = 1000;
const URL_SCORE = 500;

/**
 * @typedef {{ packageName?: string, url?: string, screen?: string }} CompanionContextInput
 * @typedef {{
 *   projectId: string, projectName: string, match: 'package' | 'url', pattern: string, score: number,
 *   workspaceId: string, workspaceFolder: string, screenNote: string, screenPattern: string,
 * }} CompanionMatch
 */

/**
 * @param {any} project
 * @param {CompanionContextInput} context
 * @returns {{ match: 'package' | 'url', pattern: string, score: number } | null}
 */
function scoreProject(project, context) {
  const triggers = project?.triggers || {};
  const pkg = String(context.packageName || '');
  if (pkg && (triggers.packages || []).includes(pkg)) {
    return { match: 'package', pattern: pkg, score: PACKAGE_SCORE };
  }
  const url = String(context.url || '');
  if (!url) return null;
  let best = null;
  for (const pattern of triggers.urls || []) {
    if (!urlMatchesPattern(pattern, url)) continue;
    const hostPattern = pattern.replace(/^https?:\/\//, '');
    const score = URL_SCORE + hostPattern.length + (hostPattern.startsWith('*.') ? 0 : 0.5);
    if (!best || score > best.score) best = { match: /** @type {const} */ ('url'), pattern, score };
  }
  return best;
}

/**
 * @param {any} project
 * @param {CompanionContextInput} context
 */
function screenHint(project, context) {
  let best = null;
  for (const entry of project?.triggers?.screens || []) {
    if (!screenMatchesPattern(entry.pattern, { screen: context.screen, url: context.url })) continue;
    if (!best || entry.pattern.length > best.pattern.length) best = entry;
  }
  return best ? { screenNote: best.note || '', screenPattern: best.pattern } : { screenNote: '', screenPattern: '' };
}

/**
 * Workspace a project's report goes to (shared resolver, lib/projects/workspace-model.js).
 * Legacy: the first workspace folder of the project that belongs to exactly one
 * registered workspace. v2: the project's paired registry row and its first `repo` folder.
 * @param {any} project
 * @param {Record<string, any>} settings
 * @param {import('../projects/workspace-model.js').WorkspaceModelContext} workspaceModel
 */
function projectWorkspace(project, settings, workspaceModel) {
  return resolveProjectWorkspace(project, settings, workspaceModel);
}

/**
 * Pick the project a report may be routed to without asking the user: the best
 * match, only when it has a workspace and no other match with the same score
 * points at a different workspace (or has none). Otherwise `null` plus the reason.
 *
 * @param {CompanionMatch[]} matches best first
 * @returns {{ winner: CompanionMatch | null, reason: '' | 'no-match' | 'ambiguous' | 'no-workspace' }}
 */
export function pickCompanionWinner(matches) {
  const best = matches[0];
  if (!best) return { winner: null, reason: 'no-match' };
  const tied = matches.filter((m) => m.score === best.score);
  if (tied.some((m) => m.workspaceId !== best.workspaceId)) return { winner: null, reason: 'ambiguous' };
  if (!best.workspaceId) return { winner: null, reason: 'no-workspace' };
  return { winner: best, reason: '' };
}

/**
 * All matching projects, best first.
 *
 * `workspaceModel` defaults to the mode of the default data directory, with
 * `settings` as the workspace registry.
 *
 * @param {{ projects: any[], settings: Record<string, any>, context: CompanionContextInput, workspaceModel?: import('../projects/workspace-model.js').WorkspaceModelContext }} input
 * @returns {CompanionMatch[]}
 */
export function resolveCompanionContext({ projects, settings, context, workspaceModel }) {
  const model = workspaceModel || { v2: isWorkspaceModelV2(), settings: settings || {} };
  /** @type {CompanionMatch[]} */
  const matches = [];
  for (const project of projects || []) {
    const scored = scoreProject(project, context || {});
    if (!scored) continue;
    matches.push({
      projectId: String(project.id || ''),
      projectName: String(project.name || ''),
      ...scored,
      ...projectWorkspace(project, settings || {}, model),
      ...screenHint(project, context || {}),
    });
  }
  // Stable sort keeps registry order for equal scores.
  return matches.sort((a, b) => b.score - a.score);
}
