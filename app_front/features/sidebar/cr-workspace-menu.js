import { html, nothing } from 'lit';
import { CrDropdownMenu } from '../../components/ui/cr-dropdown-menu.js';
import { t } from '../../i18n/index.js';
import { createWorkspaceMarkerElement } from './sidebarWorkspaceMarker.js';

const orders = ['', 'recent', 'asc', 'desc'];
const sidebarOrders = [...orders, 'most', 'fewest'];
const preferencesKey = 'cretli-sidebar-project-menu';

/**
 * Workspace row passed via `items`: a menu option plus workspace-specific fields.
 * @typedef {import('../../components/ui/cr-dropdown-menu.js').CrDropdownMenuItem & {
 *   packageName?: string,
 *   lastActivity?: number,
 *   working?: boolean,
 *   chatCount?: number,
 *   visible?: boolean,
 *   isScopeAll?: boolean,
 * }} CrWorkspaceMenuItem
 */

/** Leading icon of the "all workspaces" scope row. */
function scopeAllIcon() {
  const icon = document.createElement('span');
  icon.className = 'mdi mdi-folder-multiple-outline';
  icon.setAttribute('aria-hidden', 'true');
  return icon;
}

/**
 * Workspace navigation menu built on the shared `cr-dropdown-menu` primitive.
 * Embedded in the sidebar for navigation, floating for the Play picker.
 */
class CrWorkspaceMenu extends CrDropdownMenu {
  constructor() {
    super();
    /** @type {'menu' | 'listbox'} */
    this.roleType = 'listbox';
    this.focusSelectedOnOpen = false;
    this.minWidthPx = 276;
    this.packageFilter = false;
    this.editVisibility = false;
    this.query = '';
    this.sort = '';
    this.favorites = new Set();
    this.filtered = false;
    this.addEventListener('cr-menu-open', () => {
      this.scrollTop = 0;
      if (!this.packageFilter) requestAnimationFrame(() => {
        if (!this.isOpen() || this.query) return;
        const selected = this.querySelector('[aria-selected="true"]');
        if (!selected) return;
        const row = selected.getBoundingClientRect();
        const bounds = this.getBoundingClientRect();
        const top = this.querySelector('.workspace-menu-tools').getBoundingClientRect().bottom;
        const bottom = bounds.top + this.clientTop + this.clientHeight;
        if (row.bottom > bottom || row.top < top) {
          this.scrollTop += (row.top + row.bottom - top - bottom) / 2;
        }
      });
      if (window.matchMedia('(pointer: fine)').matches) /** @type {HTMLElement | null} */ (this.querySelector('cr-bar-input'))?.focus();
      else if (this.embedded) /** @type {HTMLElement | null} */ (this.querySelector('.workspace-back'))?.focus({ preventScroll: true });
    });
    this.addEventListener('cr-menu-close', event => {
      this.editVisibility = false;
      this.query = '';
      if (this.packageFilter) this.filtered = false;
      this.requestUpdate();
      if (/** @type {CustomEvent} */ (event).detail.reason === 'select') this.trigger?.focus({ preventScroll: true });
    });
    this.triggerKeyboardNavigation = false;
    this.optionSelector = '[role="option"]';
    this.hapticOnSelect = true;
    this.addEventListener('cr-menu-select', (event) => {
      const value = /** @type {CustomEvent<{ value: string }>} */ (event).detail.value;
      if (value === this.value) return;
      this.dispatchEvent(new CustomEvent('cr-workspace-change', {
        detail: { value },
        bubbles: true,
        composed: true,
      }));
    });
    this.addEventListener('cr-menu-toggle', (event) => {
      const { value, checked } = /** @type {CustomEvent<{ value: string, checked: boolean }>} */ (event).detail;
      this.dispatchEvent(new CustomEvent('cr-workspace-visibility-change', {
        detail: { value, visible: checked === true },
        bubbles: true,
        composed: true,
      }));
    });
  }

  restoreSidebarPreferences() {
    try {
      const prefs = JSON.parse(localStorage.getItem(preferencesKey) || '{}');
      this.sort = sidebarOrders.includes(prefs?.sort) ? prefs.sort : '';
      if (Array.isArray(prefs?.favorites)) this.favorites = new Set(prefs.favorites.filter(key => typeof key === 'string'));
      this.filtered = prefs?.filtered === true;
    } catch { /* Keep defaults if storage is unavailable or malformed. */ }
  }

  saveSidebarPreferences() {
    if (this.packageFilter) return;
    try {
      localStorage.setItem(preferencesKey, JSON.stringify({ sort: this.sort, filtered: this.filtered, favorites: [...this.favorites] }));
    } catch { /* The current session still keeps the selection. */ }
  }

  getListAriaLabel() {
    return this.ariaLabel || t('workspace.quickSwitchAria');
  }

  getEmptyText() {
    return this.query || this.filtered ? t('workspace.noMatches') : t('workspace.none');
  }

  render() {
    const play = this.packageFilter;
    const placeholder = t(play ? 'devices.play.projectSearch' : 'workspace.findProject');
    const choices = play ? orders : sidebarOrders;
    const order = this.sort === 'most' ? t('workspace.mostChats')
      : this.sort === 'fewest' ? t('workspace.fewestChats')
      : this.sort === 'recent' ? t('workspace.recentOrder')
      : this.sort === 'asc' ? 'A–Z' : this.sort === 'desc' ? 'Z–A' : t('workspace.defaultOrder');
    const refresh = () => { this.scrollTop = 0; this.requestUpdate(); };
    return html`<div class="workspace-menu-tools" @keydown=${event => {
      if (event.key === 'Tab' && !(event.shiftKey && event.target.matches('cr-bar-input'))) {
        event.stopPropagation();
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        /** @type {HTMLElement | null} */ (this.querySelector('[role=option]'))?.focus();
      }
    }}>
      ${this.embedded ? html`<header class="workspace-panel-heading">
        <button type="button" class="workspace-back" aria-label=${t('common.back')} title=${t('common.back')}
          @click=${() => this.close('back')}>
          <span class="mdi mdi-arrow-left" aria-hidden="true"></span>
        </button>
        <h2>${t('projects.title')}</h2>
      </header>` : nothing}
      <cr-bar-input type="search" autocomplete="off" .value=${this.query} placeholder=${placeholder}
        aria-label=${placeholder} @input=${event => { this.query = event.target.value; refresh(); }}
        @keydown=${event => {
          if (['Home', 'End', ' '].includes(event.key)) event.stopPropagation();
          if (event.key === 'Enter' && !event.isComposing && this.query.trim()) {
            event.preventDefault();
            /** @type {HTMLElement | null} */ (this.querySelector('[role=option]'))?.click();
          }
        }}></cr-bar-input>
      <div>
        <button type="button" ?disabled=${this.editVisibility} aria-pressed=${String(this.filtered && !this.editVisibility)}
          @click=${() => { this.filtered = !this.filtered; this.saveSidebarPreferences(); refresh(); }}>
          <span class="mdi mdi-filter-outline" aria-hidden="true"></span>
          ${t(play ? 'workspace.withPackage' : 'workspace.visibleOnly')}
        </button>
        <button type="button" aria-label=${t('workspace.sortProjects') + ' ' + order}
          @click=${() => { this.sort = choices[(choices.indexOf(this.sort) + 1) % choices.length]; this.saveSidebarPreferences(); refresh(); }}>
          <span class="mdi mdi-sort" aria-hidden="true"></span>${order}
        </button>
        ${play ? nothing : html`<button type="button" aria-pressed=${String(this.editVisibility)}
          title=${t('workspace.editVisibility')} aria-label=${t('workspace.editVisibility')}
          @click=${() => { this.editVisibility = !this.editVisibility; refresh(); }}>
          <span class="mdi mdi-eye-outline" aria-hidden="true"></span>
        </button>`}
      </div>
    </div>${super.render()}`;
  }

  /** @param {CrWorkspaceMenuItem[]} raw */
  matchingItems(raw) {
    const fold = text => text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replaceAll('ł', 'l');
    const terms = fold(this.query).split(/\s+/).filter(Boolean);
    const rows = raw.filter(item => {
      if (item.isScopeAll) return !terms.length;
      if (this.filtered && !this.editVisibility && !(this.packageFilter ? item.packageName : item.visible)) return false;
      const text = fold([item.label, item.description, item.value].join(' '));
      return terms.every(term => text.includes(term));
    });
    if (this.sort || this.favorites.size) {
      const collator = new Intl.Collator(document.documentElement.lang || undefined, { numeric: true, sensitivity: 'base' });
      rows.sort((a, b) => Number(!!b.isScopeAll) - Number(!!a.isScopeAll)
        || Number(this.favorites.has(b.value)) - Number(this.favorites.has(a.value))
        || (this.sort === 'most' ? (b.chatCount || 0) - (a.chatCount || 0) : 0)
        || (this.sort === 'fewest' ? (a.chatCount || 0) - (b.chatCount || 0) : 0)
        || (this.sort === 'recent' ? (b.lastActivity || 0) - (a.lastActivity || 0) : 0)
        || (this.sort ? collator.compare(a.label, b.label) : 0) * (this.sort === 'desc' ? -1 : 1));
    }
    return rows;
  }

  /** @param {CrWorkspaceMenuItem} item */
  _renderItem(item) {
    const option = super._renderItem(item);
    if (this.packageFilter || this.editVisibility) return option;
    const favorite = this.favorites.has(item.value);
    const label = t(favorite ? 'workspace.removeFavorite' : 'workspace.addFavorite', { name: item.label });
    return html`<div class="workspace-choice">
      ${option}
      ${item.isScopeAll ? nothing : html`<button type="button" class="workspace-star"
        title=${label} aria-label=${label} aria-pressed=${String(favorite)}
        @click=${() => {
          if (favorite) this.favorites.delete(item.value);
          else this.favorites.add(item.value);
          this.saveSidebarPreferences();
          this.requestUpdate();
        }}>
        <span aria-hidden="true" class=${favorite ? 'mdi mdi-star' : 'mdi mdi-star-outline'}></span>
      </button>`}
    </div>`;
  }

  /** @returns {import('../../components/ui/cr-dropdown-menu.js').CrDropdownMenuItem[]} */
  getRenderItems() {
    /** @type {CrWorkspaceMenuItem[]} */
    const raw = Array.isArray(this.items) ? this.items : [];
    return this.matchingItems(raw).map((item) => ({
      ...item,
      kind: /** @type {const} */ ('option'),
      ariaLabel: item.working ? `${item.label} · ${t('status.agentWorking')}` : item.ariaLabel,
      leading: () => item.isScopeAll ? scopeAllIcon() : html`
        ${createWorkspaceMarkerElement(item)}
        ${item.working ? html`<span class="workspace-working" title=${t('status.agentWorking')} aria-hidden="true"></span>` : nothing}`,
      count: typeof item.chatCount === 'number' ? item.chatCount : item.count,
      trailingCheckbox: this.editVisibility && typeof item.visible === 'boolean'
        ? {
          checked: item.visible,
          ariaLabel: t('workspace.toggleSidebarVisibilityAria', { name: item.label || '' }),
          title: t(item.visible ? 'workspace.hideInSidebarTitle' : 'workspace.showInSidebarTitle'),
        }
        : item.trailingCheckbox,
    }));
  }
}

if (!customElements.get('cr-workspace-menu')) customElements.define('cr-workspace-menu', CrWorkspaceMenu);
export { CrWorkspaceMenu };
