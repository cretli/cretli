import { navigateSpa } from '../../app/appShell/spaNavigationBridge.js';
import { docsScope } from './docsScope.js';
import { isDocPath } from '../../../lib/docs/doc-ref.js';

/**
 * Selection stays local to the panel; note paths never become route selectors.
 * Pass `options.explicitScope = true` when opening a note from another
 * workspace in the all-workspaces sidebar view.
 *
 * @param {string} path
 * @param {{ workspaceFolder?: string, workspaceFile?: string }} scope
 * @param {{ explicitScope?: boolean }} [options]
 */
export async function openDocsNote(path, scope, options = {}) {
  if (!isDocPath(path)) return;
  const explicit = options?.explicitScope === true;
  if (!explicit && JSON.stringify(await docsScope()) !== JSON.stringify(scope)) return;
  await navigateSpa({ panel: 'docs' });
  const { refreshDocsPanel } = await import('./docsPanel.js');
  await refreshDocsPanel(explicit ? scope : null);
  if (!explicit && JSON.stringify(await docsScope()) !== JSON.stringify(scope)) return;
  /** @type {any} */ (document.querySelector('cr-docs-panel'))?.open(path);
}
