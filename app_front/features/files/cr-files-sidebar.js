import { LitElement, html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import { navigateSpa } from '../../app/appShell/spaNavigationBridge.js';
import { ensurePanelReady } from '../../app/appShell/panelLoader.js';
import { getViewContextRuntimeScope, isViewContextScopedAccessAllowed } from '../../app/appShell/viewContextBridge.js';
import { createWorkspaceMarkerElement } from '../sidebar/sidebarWorkspaceMarker.js';
import { resolveTodoWorkspaceMeta } from '../todo/todoWorkspaceGroups.js';
import { filesState } from './state/filesState.js';
import { dirChildrenView, loadedFilesSearchView } from './views/treeView.js';
import { toggleFolder } from './components/filesTree.js';
import { refreshFilesPanel } from './index.js';

/** A second view of the Files tree, sharing its cache, expansion and preview. */
class CrFilesSidebar extends LitElement {
  static properties = { active: { type: Boolean }, ready: { state: true }, busy: { state: true }, query: { type: String }, error: { state: true } };
  createRenderRoot() { return this; }
  constructor() {
    super();
    this.active = false;
    this.ready = false;
    this.busy = false;
    this.query = '';
    this.error = '';
    this.epoch = 0;
    this.loadedScope = '';
    this.sidebar = null;
    this.onState = () => this.requestUpdate();
    this.onContext = () => {
      if (!isViewContextScopedAccessAllowed()) { this.epoch += 1; this.ready = false; this.busy = false; return; }
      if (this.scopeKey === this.loadedScope) { this.ready = true; return; }
      this.epoch += 1; this.ready = false; this.busy = false; this.query = '';
      if (this.active) void this.refresh();
    };
  }
  connectedCallback() {
    super.connectedCallback();
    document.addEventListener('cr-files-state-changed', this.onState);
    window.addEventListener('cretli-view-context-changed', this.onContext);
    window.addEventListener('cr-lang-changed', this.onState);
    window.addEventListener('cretli-workspace-updated', this.onState);
  }
  disconnectedCallback() {
    this.epoch += 1;
    document.removeEventListener('cr-files-state-changed', this.onState);
    window.removeEventListener('cretli-view-context-changed', this.onContext);
    window.removeEventListener('cr-lang-changed', this.onState);
    window.removeEventListener('cretli-workspace-updated', this.onState);
    super.disconnectedCallback();
  }
  updated(changed) {
    if (changed.has('active') && this.active && !this.ready) void this.refresh();
    this.dispatchEvent(new CustomEvent('cr-sidebar-resource-state-changed', { bubbles: true }));
  }
  get scopeKey() { const scope = getViewContextRuntimeScope(); return JSON.stringify([scope.workspaceFile, scope.workspaceFolder]); }
  async refresh() {
    if (this.busy || !isViewContextScopedAccessAllowed()) return;
    const scopeKey = this.scopeKey;
    const epoch = ++this.epoch;
    this.busy = true;
    this.error = '';
    try {
      const initialized = filesState.dirs.size > 0;
      await ensurePanelReady('files');
      if (epoch !== this.epoch) return;
      if (initialized) refreshFilesPanel();
      this.ready = true;
      this.loadedScope = scopeKey;
    } catch { if (epoch === this.epoch) this.error = t('files.error'); }
    finally { if (epoch === this.epoch) this.busy = false; }
  }
  async select(path) {
    await navigateSpa({ panel: 'files', query: { path } });
    if (window.matchMedia('(max-width: 768px)').matches) this.sidebar?.close();
  }
  render() {
    const scope = getViewContextRuntimeScope();
    const folder = scope.workspaceFolder || scope.workspaceFile || '';
    const wsMeta = resolveTodoWorkspaceMeta({ workspaceFolder: scope.workspaceFolder, workspaceFile: scope.workspaceFile });
    const label = wsMeta.name || folder.replaceAll('\\', '/').split('/').filter(Boolean).at(-1) || t('workspace.workspace');
    const handlers = { onToggle: toggleFolder, onOpen: (path) => void this.select(path) };
    return html`<div class="sidebar-workspace-header files-ws-header" title=${folder}>
      ${wsMeta.icon || wsMeta.color
        ? createWorkspaceMarkerElement(wsMeta)
        : html`<span class="mdi mdi-folder-outline files-ws-fallback-icon" aria-hidden="true"></span>`}
      <span class="sidebar-workspace-title">${label}</span>
      <button
        type="button"
        class="sidebar-workspace-new-btn"
        data-sidebar-files-settings
        title=${t('files.sectionSettings')}
        aria-label=${t('files.sectionSettings')}
        @click=${() => document.getElementById('files-settings-btn')?.click()}
      ><span class="mdi mdi-cog-outline" aria-hidden="true"></span></button>
    </div>
    ${this.error ? html`<p class="cr-status" role="status">${this.error}</p>` : nothing}
    <div class="sidebar-resource-tree files-tree" role="tree" aria-label=${t('files.treeAria')}>
      ${this.ready && isViewContextScopedAccessAllowed() ? (this.query ? loadedFilesSearchView(this.query, handlers) : dirChildrenView('', 0, handlers)) : html`<p class="sidebar-resource-empty">${t('files.loading')}</p>`}
    </div>`;
  }
}
if (!customElements.get('cr-files-sidebar')) customElements.define('cr-files-sidebar', CrFilesSidebar);

export function mountFilesSidebar(container, sidebar) {
  const view = /** @type {CrFilesSidebar} */ (document.createElement('cr-files-sidebar'));
  view.sidebar = sidebar;
  container.replaceChildren(view);
  return view;
}
