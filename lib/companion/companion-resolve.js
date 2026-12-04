/**
 * Map what is open on the phone (app package, page URL, screen name) to a
 * project of the registry and the workspace a report should go to.
 *
 * Ranking: an Android package match beats a URL match; among URL matches the
 * longer (more specific) pattern wins. Ties keep registry order. The screen
 * hint is the longest matching screen pattern of the chosen project.
 */

import { screenMatchesPattern, urlMatchesPattern } from '../projects/triggers.js';
import { listRegisteredWorkspacesForFolder } from '../workspace-registry-service.js';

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
    const score = URL_SCORE + pattern.length;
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
 * First workspace folder of the project that belongs to exactly one registered workspace.
 * @param {any} project
 * @param {Record<string, any>} settings
 */
function projectWorkspace(project, settings) {
  for (const folder of project?.workspaceFolders || []) {
    const matches = listRegisteredWorkspacesForFolder(settings, folder);
    if (matches.length === 1) return { workspaceId: matches[0].id, workspaceFolder: folder };
  }
  return { workspaceId: '', workspaceFolder: '' };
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
 * @param {{ projects: any[], settings: Record<string, any>, context: CompanionContextInput }} input
 * @returns {CompanionMatch[]}
 */
export function resolveCompanionContext({ projects, settings, context }) {
  /** @type {CompanionMatch[]} */
  const matches = [];
  for (const project of projects || []) {
    const scored = scoreProject(project, context || {});
    if (!scored) continue;
    matches.push({
      projectId: String(project.id || ''),
      projectName: String(project.name || ''),
      ...scored,
      ...projectWorkspace(project, settings || {}),
      ...screenHint(project, context || {}),
    });
  }
  // Stable sort keeps registry order for equal scores.
  return matches.sort((a, b) => b.score - a.score);
}
