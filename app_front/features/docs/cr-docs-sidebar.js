import { LitElement, html, nothing } from 'lit';
import { repeat } from 'lit/directives/repeat.js';
import { t } from '../../i18n/index.js';
import { navigateSpa } from '../../app/appShell/spaNavigationBridge.js';
import { CrDropdownMenu } from '../../components/ui/cr-dropdown-menu.js';
import { createDocsApi } from '../../core/api/docs.js';
import {
  SIDEBAR_ONLY_ACTIVE_WORKSPACE_KEY,
  readSidebarOnlyActiveWorkspaceFlag,
} from '../sidebar/sidebarOnlyActiveFilter.js';
import {
  SIDEBAR_GROUP_BY_WORKSPACE_KEY,
  SIDEBAR_HIDDEN_WORKSPACES_KEY,
  readGroupByWorkspaceFlag,
  writeGroupByWorkspaceFlag,
} from '../sidebar/state/sidebarPersistence.js';
import { createWorkspaceMarkerElement } from '../sidebar/sidebarWorkspaceMarker.js';
import { directoryTree } from './docsLogic.js';
import { docsScope } from './docsScope.js';
import { refreshDocsPanel } from './docsPanel.js';
import { openDocsNote } from './docsNavigation.js';
import {
  buildDocsWorkspaceIndex,
  docsNoteParentDir,
  docsScopeForEntry,
  filterDocsByHiddenWorkspaces,
  groupDocsByWorkspace,
  isDocsAllWorkspacesScope,
  isDocsGroupedByWorkspace,
  readDocsCollapsedWorkspacesSet,
  resolveDocsWorkspaceMeta,
  writeDocsCollapsedWorkspacesSet,
} from './docsWorkspaceGroups.js';

const GROUP_BY_WORKSPACE_VALUE = 'groupByWorkspace';
const ACTION_REFRESH_VALUE = 'action:refresh';

class CrDocsSidebar extends LitElement {
  static properties = {
    active: { type: Boolean },
    ready: { state: true },
    loading: { state: true },
    error: { state: true },
    allItems: { state: true },
    allResults: { state: true },
    allQuery: { state: true },
  };
  createRenderRoot() { return this; }

  constructor() {
    super();
    this.active = false;
    this.ready = false;
    this.loading = false;
    this.error = '';
    this.allItems = [];
    this.allResults = [];
    this.allQuery = '';
    this.lastScopeMode = isDocsAllWorkspacesScope() ? 'all' : 'workspace';
    /** @type {{ close: () => void } | null} */
    this.sidebar = null;
    this.epoch = 0;
    this.searchVersion = 0;
    this.searchTimer = null;
    this.collapsedByScope = new Map();
    /** @type {CrDropdownMenu | null} */
    this.modeMenu = null;
    this.modeControlsBound = false;
    this.onState = () => { this.syncModeBarButtons(); this.requestUpdate(); };
    this.onContext = () => {
      if (isDocsAllWorkspacesScope()) { this.requestUpdate(); return; }
      this.epoch += 1;
      this.ready = false;
      this.error = '';
      if (this.active) void this.refresh();
    };
    this.onScopeChanged = () => {
      const nextMode = isDocsAllWorkspacesScope() ? 'all' : 'workspace';
      this.syncModeMenuItems();
      this.syncModeBarButtons();
      if (nextMode !== this.lastScopeMode) {
        this.lastScopeMode = nextMode;
        if (this.active) void this.refresh();
        else this.ready = false;
      } else {
        this.requestUpdate();
      }
    };
    this.onStorage = (event) => {
      if (event.key === SIDEBAR_ONLY_ACTIVE_WORKSPACE_KEY
        || event.key === SIDEBAR_GROUP_BY_WORKSPACE_KEY
        || event.key === SIDEBAR_HIDDEN_WORKSPACES_KEY) {
        this.onScopeChanged();
      }
    };
    this.onFocus = () => { if (this.active) void this.refresh(); };
    this.onFilterClick = (event) => {
      event.preventDefault();
      event.stopPropagation();
      const trigger = document.getElementById('sidebar-docs-filter-btn');
      if (!this.modeMenu || !trigger) return;
      if (this.modeMenu.isOpen()) {
        this.modeMenu.close();
        return;
      }
      this.syncModeMenuItems();
      void this.modeMenu.show(trigger);
    };
    this.onNewClick = () => { void this.create(); };
  }

  connectedCallback() {
    super.connectedCallback();
    this.ensureModeBarControls();
    document.addEventListener('cr-docs-state-changed', this.onState);
    window.addEventListener('cretli-view-context-changed', this.onContext);
    window.addEventListener('cretli:sidebar-scope-changed', this.onScopeChanged);
    window.addEventListener('storage', this.onStorage);
    window.addEventListener('cr-lang-changed', this.onState);
    window.addEventListener('cretli-workspace-updated', this.onState);
    window.addEventListener('focus', this.onFocus);
  }

  disconnectedCallback() {
    this.epoch += 1;
    clearTimeout(this.searchTimer);
    this.searchTimer = null;
    document.removeEventListener('cr-docs-state-changed', this.onState);
    window.removeEventListener('cretli-view-context-changed', this.onContext);
    window.removeEventListener('cretli:sidebar-scope-changed', this.onScopeChanged);
    window.removeEventListener('storage', this.onStorage);
    window.removeEventListener('cr-lang-changed', this.onState);
    window.removeEventListener('cretli-workspace-updated', this.onState);
    window.removeEventListener('focus', this.onFocus);
    this.teardownModeBarControls();
    super.disconnectedCallback();
  }

  ensureModeBarControls() {
    if (this.modeControlsBound) return;
    const filterBtn = document.getElementById('sidebar-docs-filter-btn');
    const newBtn = document.getElementById('sidebar-docs-new-btn');
    if (!filterBtn) return;
    const menu = new CrDropdownMenu();
    menu.className = 'sidebar-filter-panel docs-mode-menu';
    menu.placement = 'bottom-end';
    menu.minWidthPx = 220;
    menu.maxHeightPx = 320;
    menu.closeOnSelect = false;
    document.body.appendChild(menu);
    this.modeMenu = menu;
    menu.addEventListener('cr-menu-toggle', (event) => {
      const detail = /** @type {CustomEvent<{ value: string, checked: boolean }>} */ (event).detail;
      if (detail?.value !== GROUP_BY_WORKSPACE_VALUE) return;
      writeGroupByWorkspaceFlag(detail.checked === true);
      this.syncModeMenuItems();
      this.requestUpdate();
      window.dispatchEvent(new CustomEvent('cretli:sidebar-scope-changed', { detail: { source: 'docs' } }));
    });
    menu.addEventListener('cr-menu-select', (event) => {
      const value = String(/** @type {CustomEvent<{ value: string }>} */ (event).detail?.value || '');
      menu.close();
      if (value === ACTION_REFRESH_VALUE) void this.refresh();
    });
    filterBtn.addEventListener('click', this.onFilterClick);
    newBtn?.addEventListener('click', this.onNewClick);
    this.modeControlsBound = true;
    this.syncModeBarButtons();
  }

  teardownModeBarControls() {
    if (!this.modeControlsBound) return;
    document.getElementById('sidebar-docs-filter-btn')?.removeEventListener('click', this.onFilterClick);
    document.getElementById('sidebar-docs-new-btn')?.removeEventListener('click', this.onNewClick);
    this.modeMenu?.remove();
    this.modeMenu = null;
    this.modeControlsBound = false;
  }

  syncModeMenuItems() {
    if (!this.modeMenu) return;
    const scoped = readSidebarOnlyActiveWorkspaceFlag();
    this.modeMenu.items = [
      {
        kind: 'checkbox',
        value: GROUP_BY_WORKSPACE_VALUE,
        label: t('sidebar.groupByWorkspace'),
        title: t(scoped ? 'sidebar.groupByWorkspaceScopedHint' : 'sidebar.groupByWorkspaceHint'),
        checked: readGroupByWorkspaceFlag(),
        disabled: scoped,
      },
      { kind: 'divider' },
      { kind: 'option', value: ACTION_REFRESH_VALUE, icon: 'mdi-refresh', label: t('git.refreshTitle') },
    ];
  }

  syncModeBarButtons() {
    const newBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById('sidebar-docs-new-btn'));
    if (!newBtn) return;
    const panel = this.panel;
    const allMode = isDocsAllWorkspacesScope();
    const singleBlocked = !allMode && (!panel?.config?.root || (panel.config.root.external && !panel.config.root.consented));
    newBtn.disabled = !this.ready || !!panel?.busy || !!panel?.dirty || singleBlocked;
  }

  updated(changed) {
    if (changed.has('active') && this.active) void this.refresh();
    this.syncModeBarButtons();
    this.dispatchEvent(new CustomEvent('cr-docs-sidebar-state-changed', { bubbles: true }));
  }

  get panel() { return /** @type {import('./cr-docs-panel.js').CrDocsPanel | null} */ (document.querySelector('cr-docs-panel')); }
  get query() { return isDocsAllWorkspacesScope() ? this.allQuery : (this.panel?.query || ''); }

  scheduleSearch(query, immediate = false) {
    if (!isDocsAllWorkspacesScope()) {
      this.panel?.scheduleSearch(query, immediate);
      return;
    }
    clearTimeout(this.searchTimer);
    this.searchTimer = null;
    this.allQuery = String(query || '');
    this.searchVersion += 1;
    if (!this.allQuery.trim()) {
      this.allResults = [];
      return;
    }
    if (immediate) return void this.runAllSearch(this.allQuery);
    this.searchTimer = setTimeout(() => { void this.runAllSearch(this.allQuery); }, 250);
  }

  async runAllSearch(query) {
    const epoch = this.epoch;
    const version = ++this.searchVersion;
    try {
      const data = await createDocsApi().allSearch(query);
      if (epoch === this.epoch && version === this.searchVersion) {
        this.allResults = Array.isArray(data?.items) ? data.items : [];
      }
    } catch {
      if (epoch === this.epoch && version === this.searchVersion) this.error = t('docs.error');
    }
  }

  async refresh() {
    const epoch = ++this.epoch;
    this.error = '';
    this.loading = true;
    this.lastScopeMode = isDocsAllWorkspacesScope() ? 'all' : 'workspace';
    try {
      if (isDocsAllWorkspacesScope()) {
        const data = await createDocsApi().allTree();
        if (epoch !== this.epoch) return;
        this.allItems = Array.isArray(data?.items) ? data.items : [];
        this.ready = true;
        if (this.allQuery.trim()) await this.runAllSearch(this.allQuery);
      } else {
        await refreshDocsPanel();
        if (epoch === this.epoch) this.ready = true;
      }
    } catch {
      if (epoch === this.epoch) {
        this.ready = false;
        this.error = t('docs.error');
      }
    } finally {
      if (epoch === this.epoch) this.loading = false;
    }
  }

  closeOnMobile() { if (window.matchMedia('(max-width: 768px)').matches) this.sidebar?.close(); }

  async select(path, item = null) {
    const panel = this.panel;
    if (panel?.busy) return;
    if (isDocsAllWorkspacesScope() && item) {
      const scope = docsScopeForEntry(item);
      try {
        await openDocsNote(path, scope, { explicitScope: true });
        this.closeOnMobile();
      } catch (error) { panel?.showError?.(error); }
      return;
    }
    if (!panel?.scopeKey) return;
    const scope = JSON.parse(panel.scopeKey);
    try {
      await openDocsNote(path, scope);
      if (JSON.stringify(await docsScope()) === JSON.stringify(scope)) this.closeOnMobile();
    } catch (error) { panel.showError(error); }
  }

  async create(targetGroup = null) {
    const explicitScope = targetGroup ? docsScopeForEntry(targetGroup) : null;
    try {
      await navigateSpa({ panel: 'docs' });
      if (explicitScope) {
        await refreshDocsPanel(explicitScope);
        this.panel?.showDialog('create');
        this.closeOnMobile();
        return;
      }
      const currentScope = await docsScope();
      await refreshDocsPanel(currentScope);
      if (!this.panel?.config?.root || (this.panel.config.root.external && !this.panel.config.root.consented)) return;
      this.panel.showDialog('create', document.getElementById('sidebar-docs-new-btn'));
      this.closeOnMobile();
    } catch (error) { this.panel?.showError?.(error); }
  }

  isNoteActive(item) {
    const panel = this.panel;
    if (!panel?.note || panel.note.path !== item.path) return false;
    if (!isDocsAllWorkspacesScope()) return true;
    const activeScope = panel.scopeKey ? JSON.parse(panel.scopeKey) : {};
    const folder = String(item.workspaceFolder || '').trim();
    return !folder || String(activeScope.workspaceFolder || '').trim() === folder;
  }

  rememberFolder(event, path, collapsed) {
    if (!event.currentTarget.isConnected) return;
    if (event.currentTarget.open) collapsed.delete(path);
    else collapsed.add(path);
  }

  toggleWorkspaceGroup(key) {
    const next = readDocsCollapsedWorkspacesSet();
    if (next.has(key)) next.delete(key);
    else next.add(key);
    writeDocsCollapsedWorkspacesSet(next);
    this.requestUpdate();
  }

  renderNoteRow(item, opts = {}) {
    const active = this.isNoteActive(item);
    const parentDir = opts.showDir ? docsNoteParentDir(item.path) : '';
    const wsMeta = opts.wsMeta || null;
    const hasMeta = Boolean(wsMeta || parentDir);
    return html`<button
      type="button"
      aria-current=${active ? 'page' : nothing}
      class="docs-note-button docs-tree-row${hasMeta ? ' has-meta' : ''}"
      ?disabled=${Boolean(this.panel?.busy)}
      title=${`${item.title || item.path}\n${item.path}`}
      @click=${() => void this.select(item.path, item)}
    >
      <span class="docs-tree-icon mdi mdi-file-document-outline" aria-hidden="true"></span>
      <span class="docs-tree-text">
        <span class="docs-tree-label">${item.title || item.path}</span>
        ${hasMeta ? html`<span class="docs-tree-meta">
          ${wsMeta ? html`<span class="docs-row-workspace">
            ${wsMeta.icon || wsMeta.color ? createWorkspaceMarkerElement(wsMeta) : nothing}
            <span class="docs-row-workspace-name">${wsMeta.name}</span>
          </span>` : nothing}
          ${parentDir ? html`<span class="docs-tree-meta-dir">${parentDir}</span>` : nothing}
        </span>` : nothing}
      </span>
    </button>`;
  }

  renderTreeNodes(node, collapsed, parent = '') {
    return html`${repeat([...node.folders].sort(([a], [b]) => a.localeCompare(b)), ([name]) => name, ([name, folder]) => {
      const folderPath = `${parent}${name}/`;
      return html`<details class="docs-tree-folder cr-disclosure" ?open=${!collapsed.has(folderPath)} @toggle=${(event) => this.rememberFolder(event, folderPath, collapsed)}>
        <summary class="docs-tree-row" title=${name}>
          <span class="docs-tree-icon mdi mdi-folder-outline" aria-hidden="true"></span>
          <span class="docs-tree-label">${name}</span>
          <span class="docs-tree-count">${folder.noteCount}</span>
        </summary>
        <div class="docs-tree-children">${this.renderTreeNodes(folder, collapsed, folderPath)}</div>
      </details>`;
    })}
    ${repeat(node.notes, (item) => `${item.workspaceFolder || ''}:${item.path}`, (item) => this.renderNoteRow(item))}`;
  }

  renderAllWorkspacesContent() {
    const searching = Boolean(this.allQuery.trim());
    const rawItems = searching ? this.allResults : this.allItems;
    const visibleItems = filterDocsByHiddenWorkspaces(rawItems, { searching });
    if (!visibleItems.length) {
      return html`<p class="docs-tree-empty">${searching ? t('sidebar.noSearchResults') : t('docs.empty')}</p>`;
    }
    if (isDocsGroupedByWorkspace()) {
      const groups = groupDocsByWorkspace(visibleItems);
      const collapsedWs = readDocsCollapsedWorkspacesSet();
      return html`<div class="docs-ws-groups">
        ${repeat(groups, (group) => group.key, (group) => {
          const collapsed = !searching && collapsedWs.has(group.key);
          const folderKey = `ws:${group.key}`;
          if (!this.collapsedByScope.has(folderKey)) this.collapsedByScope.set(folderKey, new Set());
          const folderCollapsed = this.collapsedByScope.get(folderKey);
          return html`<section class="docs-ws-group${group.isActive ? ' is-active' : ''}${collapsed ? ' is-collapsed' : ''}" data-workspace-key=${group.key}>
            <div
              class="sidebar-workspace-header docs-ws-header"
              role="button"
              tabindex="0"
              aria-expanded=${collapsed ? 'false' : 'true'}
              @click=${() => this.toggleWorkspaceGroup(group.key)}
              @keydown=${(event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                this.toggleWorkspaceGroup(group.key);
              }}
            >
              <span class="sidebar-workspace-chevron mdi mdi-chevron-${collapsed ? 'right' : 'down'}" aria-hidden="true"></span>
              ${group.color || group.icon ? createWorkspaceMarkerElement(group) : nothing}
              <span class="sidebar-workspace-title">${group.name}</span>
              <span class="sidebar-workspace-count">${group.items.length}</span>
              <button
                type="button"
                class="sidebar-workspace-new-btn"
                title=${t('docs.create')}
                aria-label=${t('docs.create')}
                @click=${(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  void this.create(group);
                }}
              >
                <span class="mdi mdi-plus" aria-hidden="true"></span>
              </button>
            </div>
            ${collapsed ? nothing : html`<div class="docs-ws-body">
              ${searching
                ? repeat(group.items, (item) => item.path, (item) => this.renderNoteRow(item, { showDir: true }))
                : this.renderTreeNodes(directoryTree(group.items), folderCollapsed)}
            </div>`}
          </section>`;
        })}
      </div>`;
    }
    const index = buildDocsWorkspaceIndex();
    const sorted = searching
      ? visibleItems
      : [...visibleItems].sort((a, b) => String(a.title || a.path).localeCompare(String(b.title || b.path)));
    return html`<div class="docs-flat-list">
      ${repeat(sorted, (item) => `${item.workspaceFolder || ''}:${item.path}`, (item) => this.renderNoteRow(item, {
        showDir: true,
        wsMeta: resolveDocsWorkspaceMeta(item, index),
      }))}
    </div>`;
  }

  renderSingleWorkspaceContent() {
    const panel = this.panel;
    if (!panel) return nothing;
    if (!this.collapsedByScope.has(panel.scopeKey)) this.collapsedByScope.set(panel.scopeKey, new Set());
    const collapsed = this.collapsedByScope.get(panel.scopeKey);
    const searching = Boolean(panel.query);
    const list = searching ? panel.results : panel.items;
    if (!list.length) {
      return html`<p class="docs-tree-empty">${panel.message || (searching ? t('sidebar.noSearchResults') : t('docs.empty'))}</p>`;
    }
    return searching
      ? repeat(list, (item) => item.path, (item) => this.renderNoteRow(item, { showDir: true }))
      : this.renderTreeNodes(directoryTree(list), collapsed);
  }

  render() {
    const allMode = isDocsAllWorkspacesScope();
    const statusText = this.error || (!this.ready || this.loading || (!allMode && this.panel?.loading) ? t('docs.loading') : '');
    return html`
      ${statusText ? html`<p class="cr-status docs-sidebar-status" role="status" aria-live="polite">${statusText}</p>` : nothing}
      ${this.ready ? html`<nav class="docs-tree" aria-label=${t('docs.tree')}>
        ${allMode ? this.renderAllWorkspacesContent() : this.renderSingleWorkspaceContent()}
      </nav>` : nothing}
    `;
  }
}

if (!customElements.get('cr-docs-sidebar')) customElements.define('cr-docs-sidebar', CrDocsSidebar);

export function mountDocsSidebar(container, sidebar) {
  const view = /** @type {CrDocsSidebar} */ (document.createElement('cr-docs-sidebar'));
  view.sidebar = sidebar;
  container.replaceChildren(view);
  return view;
}
