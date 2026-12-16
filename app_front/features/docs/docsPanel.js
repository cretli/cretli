import './cr-docs-panel.js';
import { docsScope } from './docsScope.js';

/**
 * Refresh the main Docs panel for either an explicit workspace scope (e.g. a
 * note opened from the all-workspaces sidebar) or the tab's active workspace.
 *
 * @param {{ workspaceFolder?: string, workspaceFile?: string } | null} [explicitScope]
 */
export async function refreshDocsPanel(explicitScope = null) {
  const panel = /** @type {any} */ (document.querySelector('cr-docs-panel'));
  if (!panel) return;
  const scope = explicitScope && (explicitScope.workspaceFolder || explicitScope.workspaceFile)
    ? explicitScope
    : await docsScope();
  panel.setScope(scope);
  await panel.reload();
}

const visible = () => document.getElementById('docs-panel')?.classList.contains('active');
window.addEventListener('cretli-view-context-changed', () => { if (visible()) void refreshDocsPanel(); });
window.addEventListener('focus', () => {
  if (!visible()) return;
  const panel = /** @type {any} */ (document.querySelector('cr-docs-panel'));
  // Preserve a cross-workspace note already open in the editor on window focus.
  if (panel?.scopeKey) void panel.reload();
  else void refreshDocsPanel();
});
