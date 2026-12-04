import { LitElement, html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import { navigateSpa } from '../../app/appShell/spaNavigationBridge.js';
import { docsScope } from './docsScope.js';
import { refreshDocsPanel } from './docsPanel.js';
import { openDocsNote } from './docsNavigation.js';

class CrDocsSidebar extends LitElement {
  static properties = { active: { type: Boolean }, ready: { state: true }, error: { state: true } };
  createRenderRoot() { return this; }
  constructor() {
    super();
    this.active = false;
    this.ready = false;
    this.error = '';
    /** @type {{ close: () => void } | null} */
    this.sidebar = null;
    this.epoch = 0;
    this.collapsedByScope = new Map();
    this.onState = () => this.requestUpdate();
    this.onContext = () => { this.epoch += 1; this.ready = false; this.error = ''; if (this.active) void this.refresh(); };
    this.onFocus = () => { if (this.active) void this.refresh(); };
  }
  connectedCallback() {
    super.connectedCallback();
    document.addEventListener('cr-docs-state-changed', this.onState);
    window.addEventListener('cretli-view-context-changed', this.onContext);
    window.addEventListener('cr-lang-changed', this.onState);
    window.addEventListener('focus', this.onFocus);
  }
  disconnectedCallback() {
    this.epoch += 1;
    document.removeEventListener('cr-docs-state-changed', this.onState);
    window.removeEventListener('cretli-view-context-changed', this.onContext);
    window.removeEventListener('cr-lang-changed', this.onState);
    window.removeEventListener('focus', this.onFocus);
    super.disconnectedCallback();
  }
  updated(changed) {
    if (changed.has('active') && this.active) void this.refresh();
    this.dispatchEvent(new CustomEvent('cr-docs-sidebar-state-changed', { bubbles: true }));
  }
  get panel() { return /** @type {import('./cr-docs-panel.js').CrDocsPanel | null} */ (document.querySelector('cr-docs-panel')); }
  async refresh() {
    const epoch = ++this.epoch;
    this.error = '';
    try {
      await refreshDocsPanel();
      if (epoch === this.epoch) this.ready = true;
    } catch { if (epoch === this.epoch) { this.ready = false; this.error = t('docs.error'); } }
  }
  closeOnMobile() { if (window.matchMedia('(max-width: 768px)').matches) this.sidebar?.close(); }
  async select(path) {
    const panel = this.panel;
    if (!panel?.scopeKey || panel.busy) return;
    const scope = JSON.parse(panel.scopeKey);
    try {
      await openDocsNote(path, scope);
      if (JSON.stringify(await docsScope()) === JSON.stringify(scope)) this.closeOnMobile();
    } catch (error) { panel.showError(error); }
  }
  async create() {
    const scopeKey = this.panel?.scopeKey;
    try {
      await navigateSpa({ panel: 'docs' });
      if (this.panel?.scopeKey !== scopeKey || JSON.stringify(await docsScope()) !== scopeKey) return;
      this.panel.showDialog('create');
      this.closeOnMobile();
    } catch (error) { this.panel?.showError(error); }
  }
  render() {
    const panel = this.panel;
    if (!panel) return nothing;
    if (!this.collapsedByScope.has(panel.scopeKey)) this.collapsedByScope.set(panel.scopeKey, new Set());
    const scope = panel.scopeKey ? JSON.parse(panel.scopeKey) : {};
    const location = this.ready ? scope.workspaceFolder || scope.workspaceFile || '' : '';
    const label = location.replaceAll('\\', '/').split('/').filter(Boolean).at(-1)?.replace(/\.code-workspace$/, '') || t('workspace.workspace');
    return html`<div class="docs-sidebar-tools">
      <div class="docs-sidebar-context" title=${location}>
        <span class="mdi mdi-folder-outline" aria-hidden="true"></span><span class="docs-sidebar-context-label">${label}</span>
        <cr-icon-button data-docs-create title=${t('docs.create')} aria-label=${t('docs.create')} ?disabled=${!this.ready || panel.busy || panel.dirty || !panel.config?.root || (panel.config.root.external && !panel.config.root.consented)} @click=${() => void this.create()}><span class="mdi mdi-plus" aria-hidden="true"></span></cr-icon-button>
      </div>
      <p class="cr-status" role="status" aria-live="polite">${this.error || (this.ready ? panel.message : '')} ${!this.error && (panel.loading || !this.ready) ? t('docs.loading') : ''}</p>
    </div>
    ${this.ready ? panel.renderNavigation((path) => void this.select(path), this.collapsedByScope.get(panel.scopeKey)) : nothing}`;
  }
}

if (!customElements.get('cr-docs-sidebar')) customElements.define('cr-docs-sidebar', CrDocsSidebar);

export function mountDocsSidebar(container, sidebar) {
  const view = /** @type {CrDocsSidebar} */ (document.createElement('cr-docs-sidebar'));
  view.sidebar = sidebar;
  container.replaceChildren(view);
  return view;
}
