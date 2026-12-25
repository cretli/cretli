/**
 * Shared panel policy for shell modules.
 *
 * The runtime owns the DOM wiring; the immutable lists and the last-main-panel
 * tracker below are the single registry surface routers and header chrome use.
 * MAIN_PANELS includes every full-stage panel, including views triggered from
 * header/sidebar chrome or the More menu rather than the fixed `.tabs` bar.
 */
export const MAIN_PANELS = Object.freeze([
  'chat', 'terminal', 'tasks', 'apps', 'devices', 'desktop', 'decisions', 'scheduled', 'plans', 'docs', 'browser', 'files',
  'git', 'logs', 'instances', 'fleet', 'projects', 'tests',
]);

export const RESTORABLE_PANELS = Object.freeze([...MAIN_PANELS, 'settings', 'todo']);


let lastMainPanelId = 'chat';
let lastNonPlansMainPanelId = 'chat';

/** Remembers the last main-stage panel so Settings can return to it. */
export function setLastMainPanel(panelId) {
  if (!MAIN_PANELS.includes(panelId)) return;
  lastMainPanelId = panelId;
  if (panelId !== 'plans') {
    lastNonPlansMainPanelId = panelId;
  }
}

export function getLastMainPanel() {
  return MAIN_PANELS.includes(lastMainPanelId) ? lastMainPanelId : 'chat';
}

/** Remembers the last main-stage panel other than Plans so returning to Todo leaves Plans. */
export function getLastNonPlansMainPanel() {
  return MAIN_PANELS.includes(lastNonPlansMainPanelId) && lastNonPlansMainPanelId !== 'plans'
    ? lastNonPlansMainPanelId
    : 'chat';
}
