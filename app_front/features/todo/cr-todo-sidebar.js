import { ReactiveElement } from 'lit';
import { invalidateTodoListCache } from '../../core/api/index.js';
import { isViewContextScopedAccessAllowed } from '../../app/appShell/viewContextBridge.js';
import { S } from './state/todoPanelState.js';
import { refreshTodoList } from './services/todoListRefresh.js';

/** Hosts the full Todo feature without replacing its authored tree, tabs or event bindings. */
class CrTodoSidebar extends ReactiveElement {
  static properties = { active: { type: Boolean }, busy: { state: true } };
  createRenderRoot() { return this; }

  constructor() {
    super();
    this.active = false;
    this.busy = false;
    this.refreshEpoch = 0;
    this.notify = () => this.dispatchEvent(new CustomEvent('cr-sidebar-resource-state-changed', { bubbles: true }));
    this.onContext = () => { if (this.active) void this.refresh(false); };
    this.onScope = () => { if (this.active) void this.refresh(false); };
    this.onFocus = () => { if (this.active && !this.busy) void this.refresh(false); };
    this.onKeyDown = (event) => {
      if (event.key !== 'Escape' || !this.isSearchOpen() || !event.target?.closest?.('.todo-search')) return;
      event.preventDefault();
      event.stopPropagation();
      this.toggleSearch();
      document.getElementById('sidebar-search-btn')?.focus();
    };
  }

  connectedCallback() {
    super.connectedCallback();
    document.addEventListener('cr-todo-state-changed', this.notify);
    window.addEventListener('cretli-view-context-changed', this.onContext);
    window.addEventListener('cretli:sidebar-scope-changed', this.onScope);
    window.addEventListener('focus', this.onFocus);
    this.addEventListener('input', this.notify);
    this.addEventListener('keydown', this.onKeyDown);
  }

  disconnectedCallback() {
    this.refreshEpoch += 1;
    document.removeEventListener('cr-todo-state-changed', this.notify);
    window.removeEventListener('cretli-view-context-changed', this.onContext);
    window.removeEventListener('cretli:sidebar-scope-changed', this.onScope);
    window.removeEventListener('focus', this.onFocus);
    this.removeEventListener('input', this.notify);
    this.removeEventListener('keydown', this.onKeyDown);
    super.disconnectedCallback();
  }

  updated(changed) {
    this.querySelector('#todo-panel')?.classList.toggle('active', this.active);
    if (changed.has('active') && this.active) void this.refresh(false);
    this.notify();
  }

  get ready() { return !!S.listEl; }
  get query() { return S.todoSearchQuery; }
  isSearchOpen() { return /** @type {HTMLElement | null} */ (this.querySelector('.todo-search'))?.hidden === false; }
  toggleSearch() {
    /** @type {HTMLElement | null} */ (this.querySelector('.todo-search-btn'))?.click();
    this.notify();
  }

  async refresh(force = true) {
    if (!isViewContextScopedAccessAllowed()) return;
    const epoch = ++this.refreshEpoch;
    this.busy = true;
    try {
      if (force) invalidateTodoListCache();
      await refreshTodoList();
    } finally {
      if (epoch === this.refreshEpoch) this.busy = false;
    }
  }
}

if (!customElements.get('cr-todo-sidebar')) customElements.define('cr-todo-sidebar', CrTodoSidebar);

export function mountTodoSidebar(container) {
  return /** @type {CrTodoSidebar} */ (container.querySelector('cr-todo-sidebar'));
}
