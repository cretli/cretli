import { LitElement, html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import {
  buildContentSearchQuery,
  describeIndexStatus,
  normalizeContentQuery,
  resultHits,
  workspaceLabel,
} from './sidebarContentSearchModel.js';

const SEARCH_DEBOUNCE_MS = 300;
const STATUS_POLL_MS = 5000;
const ROLE_KEYS = /** @type {Record<string, string>} */ ({
  title: 'sidebar.contentSearch.roleTitle',
  user: 'sidebar.contentSearch.roleUser',
  assistant: 'sidebar.contentSearch.roleAssistant',
  thinking: 'sidebar.contentSearch.roleThinking',
  tool: 'sidebar.contentSearch.roleTool',
});

/**
 * @typedef {{
 *   search: (queryString: string) => Promise<any>,
 *   status: () => Promise<any>,
 *   rebuild: () => Promise<any>,
 *   open: (chatId: string, seq: number | null) => Promise<{ opened: boolean, revealed: boolean }>,
 *   getWorkspace: () => { workspaceFolder?: string, workspaceFile?: string },
 * }} ContentSearchDeps
 */

/**
 * Results panel of the sidebar "in content" chat search: archive / all-workspaces filters, index status
 * with the rebuild action, and ranked chats with their snippets. Light DOM so the sidebar stylesheet and
 * MDI icons apply (same as the other sidebar components). The rebuild button only calls the server route;
 * the index owns the rebuild itself (lib/routes/chat-search-index-routes.js).
 */
class CrSidebarContentSearch extends LitElement {
  static properties = {
    query: { state: true },
    includeArchived: { state: true },
    allWorkspaces: { state: true },
    items: { state: true },
    total: { state: true },
    indexStatus: { state: true },
    loading: { state: true },
    errorCode: { state: true },
    rebuildState: { state: true },
    openState: { state: true },
  };

  constructor() {
    super();
    /** @type {ContentSearchDeps | null} */
    this.deps = null;
    this.query = '';
    this.includeArchived = true;
    this.allWorkspaces = false;
    /** @type {any[]} */
    this.items = [];
    this.total = 0;
    /** @type {any} */
    this.indexStatus = null;
    this.loading = false;
    this.errorCode = '';
    /** @type {'' | 'running' | 'done' | 'failed'} */
    this.rebuildState = '';
    /** @type {'' | 'opening' | 'open_failed' | 'reveal_failed'} */
    this.openState = '';
    this._openId = 0;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._debounce = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._poll = null;
    this._requestId = 0;
    this._onLang = () => this.requestUpdate();
  }

  createRenderRoot() {
    return this;
  }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('cr-lang-changed', this._onLang);
  }

  disconnectedCallback() {
    window.removeEventListener('cr-lang-changed', this._onLang);
    this._clearTimers();
    super.disconnectedCallback();
  }

  _clearTimers() {
    if (this._debounce) clearTimeout(this._debounce);
    if (this._poll) clearTimeout(this._poll);
    this._debounce = null;
    this._poll = null;
  }

  /** Panel became visible: refresh the index status and rerun the current query. */
  activate() {
    void this.refreshStatus();
    this.runSearch();
  }

  /** Panel hidden: stop polling and drop pending searches. */
  deactivate() {
    this._clearTimers();
    this._requestId += 1;
  }

  /** @param {string} value */
  setQuery(value) {
    const next = normalizeContentQuery(value);
    if (next === this.query) return;
    this.query = next;
    if (this._debounce) clearTimeout(this._debounce);
    this._debounce = setTimeout(() => { this._debounce = null; this.runSearch(); }, SEARCH_DEBOUNCE_MS);
  }

  runSearch() {
    const deps = this.deps;
    const requestId = ++this._requestId;
    const queryString = deps ? buildContentSearchQuery({
      query: this.query,
      includeArchived: this.includeArchived,
      allWorkspaces: this.allWorkspaces,
      ...(deps.getWorkspace?.() || {}),
    }) : null;
    if (!deps || !queryString) {
      this.items = [];
      this.total = 0;
      this.loading = false;
      this.errorCode = '';
      return;
    }
    this.loading = true;
    this.errorCode = '';
    deps.search(queryString).then((body) => {
      if (requestId !== this._requestId) return;
      if (body?.index_status) this._applyStatus(body.index_status);
      if (body?.ok === true) {
        this.items = Array.isArray(body.items) ? body.items : [];
        this.total = Number(body.total) || this.items.length;
      } else {
        this.items = [];
        this.total = 0;
        this.errorCode = String(body?.code || 'error');
        if (this.errorCode === 'index_unavailable' && !body?.index_status) this._applyStatus({ state: 'unavailable' });
      }
    }).catch(() => {
      if (requestId !== this._requestId) return;
      this.items = [];
      this.total = 0;
      this.errorCode = 'error';
    }).finally(() => {
      if (requestId === this._requestId) this.loading = false;
    });
  }

  async refreshStatus() {
    if (!this.deps) return;
    try {
      const body = await this.deps.status();
      this._applyStatus(body?.ok === true ? body.status : { state: 'unavailable' });
    } catch {
      this._applyStatus({ state: 'unavailable' });
    }
  }

  /** @param {any} status */
  _applyStatus(status) {
    this.indexStatus = status;
    if (this._poll) clearTimeout(this._poll);
    this._poll = null;
    // Keep the progress fresh while the backfill runs and the panel is shown.
    if (describeIndexStatus(status).kind === 'building' && this.isConnected && !this.hidden) {
      this._poll = setTimeout(() => { this._poll = null; void this.refreshStatus(); }, STATUS_POLL_MS);
    }
  }

  async _rebuild() {
    if (!this.deps || this.rebuildState === 'running') return;
    this.rebuildState = 'running';
    try {
      const body = await this.deps.rebuild();
      this.rebuildState = body?.ok === true ? 'done' : 'failed';
    } catch {
      this.rebuildState = 'failed';
    }
    await this.refreshStatus();
  }

  /** @param {Event} event */
  _onArchiveChange(event) {
    this.includeArchived = /** @type {HTMLInputElement} */ (event.target).checked;
    this.runSearch();
  }

  /** @param {Event} event */
  _onScopeChange(event) {
    this.allWorkspaces = /** @type {HTMLInputElement} */ (event.target).checked;
    this.runSearch();
  }

  /** @param {string} chatId @param {number | null} seq */
  async _open(chatId, seq) {
    if (!chatId || !this.deps) return;
    const openId = ++this._openId;
    this.openState = 'opening';
    let result = { opened: false, revealed: false };
    try {
      result = await this.deps.open(chatId, seq);
    } catch {
      result = { opened: false, revealed: false };
    }
    if (openId !== this._openId) return;
    this.openState = !result?.opened ? 'open_failed' : result.revealed ? '' : 'reveal_failed';
  }

  _renderStatus() {
    const { kind, pct } = describeIndexStatus(this.indexStatus);
    /** @type {string} */
    let text = '';
    if (kind === 'building') text = t('sidebar.contentSearch.statusBuilding', { pct: String(pct) });
    else if (kind === 'stale') text = t('sidebar.contentSearch.statusStale');
    else if (kind === 'degraded') text = t('sidebar.contentSearch.statusDegraded');
    else if (kind === 'unavailable') text = t('sidebar.contentSearch.statusUnavailable');
    else if (kind === 'ready') text = t('sidebar.contentSearch.statusReady');
    let rebuildText = '';
    if (this.rebuildState === 'running') rebuildText = t('sidebar.contentSearch.rebuildRunning');
    else if (this.rebuildState === 'done') rebuildText = t('sidebar.contentSearch.rebuildStarted');
    else if (this.rebuildState === 'failed') rebuildText = t('sidebar.contentSearch.rebuildFailed');
    // A ready index needs no line of its own; the status stays in the rebuild button tooltip.
    const quiet = kind === 'ready' && !rebuildText;
    return html`<div class="sidebar-content-search-status" data-index-state=${kind} ?hidden=${quiet}>
      <span class="sidebar-content-search-status-text" role="status" aria-live="polite">${text}${rebuildText ? html` · ${rebuildText}` : nothing}</span>
    </div>`;
  }

  _renderRebuild() {
    const { kind } = describeIndexStatus(this.indexStatus);
    const title = kind === 'ready'
      ? `${t('sidebar.contentSearch.rebuildTitle')} · ${t('sidebar.contentSearch.statusReady')}`
      : t('sidebar.contentSearch.rebuildTitle');
    return html`<button type="button" class="sidebar-content-search-rebuild" title=${title}
      aria-label=${t('sidebar.contentSearch.rebuild')}
      ?disabled=${this.rebuildState === 'running'} @click=${() => void this._rebuild()}>
      <span class="mdi mdi-database-refresh" aria-hidden="true"></span>
    </button>`;
  }

  /** @param {any} item */
  _renderItem(item) {
    const chatId = String(item?.chat_id || '');
    const hits = resultHits(item);
    const firstSeq = hits.find((hit) => hit.chatId === chatId && hit.seq != null)?.seq ?? null;
    const ws = workspaceLabel(item?.workspace);
    return html`<li class="sidebar-content-search-item" data-chat-id=${chatId}>
      <button type="button" class="sidebar-content-search-chat" @click=${() => this._open(chatId, firstSeq)}>
        <span class="sidebar-content-search-title">${String(item?.title || '') || t('sidebar.contentSearch.untitled')}</span>
        ${item?.archived === true
          ? html`<span class="sidebar-content-search-archived"><span class="mdi mdi-archive-outline" aria-hidden="true"></span>${t('sidebar.contentSearch.archived')}</span>`
          : nothing}
      </button>
      ${ws ? html`<div class="sidebar-content-search-workspace" title=${String(item?.workspace || '')}>
        <span class="mdi mdi-folder-outline" aria-hidden="true"></span>${ws}</div>` : nothing}
      ${hits.length ? html`<ul class="sidebar-content-search-hits">
        ${hits.map((hit) => html`<li>
          <button type="button" class="sidebar-content-search-hit" data-chat-id=${hit.chatId} data-seq=${hit.seq ?? ''}
            @click=${() => this._open(hit.chatId, hit.seq)}>
            <span class="sidebar-content-search-role">${t(ROLE_KEYS[hit.role] || 'sidebar.contentSearch.roleOther')}</span>
            <span class="sidebar-content-search-snippet">${hit.snippet}</span>
          </button>
        </li>`)}
      </ul>` : nothing}
    </li>`;
  }

  _renderBody() {
    if (normalizeContentQuery(this.query).length < 2) {
      return html`<p class="sidebar-content-search-note">${t('sidebar.contentSearch.hint')}</p>`;
    }
    if (this.loading && !this.items.length) {
      return html`<p class="sidebar-content-search-note">${t('sidebar.contentSearch.loading')}</p>`;
    }
    if (this.errorCode) {
      const key = this.errorCode === 'index_unavailable' ? 'sidebar.contentSearch.statusUnavailable'
        : this.errorCode === 'VALIDATION_ERROR' ? 'sidebar.contentSearch.invalidQuery' : 'sidebar.contentSearch.error';
      return html`<p class="sidebar-content-search-note is-error">${t(key)}</p>`;
    }
    if (!this.items.length) {
      return html`<p class="sidebar-content-search-note">${t('sidebar.contentSearch.empty')}</p>`;
    }
    return html`<ul class="sidebar-content-search-results" aria-label=${t('sidebar.contentSearch.resultsAria')}>
      ${this.items.map((item) => this._renderItem(item))}
    </ul>`;
  }

  render() {
    return html`<div class="sidebar-content-search">
      <div class="sidebar-content-search-toolbar">
        <div class="sidebar-content-search-filters">
          <label class="cr-check"><input type="checkbox" .checked=${this.includeArchived} @change=${this._onArchiveChange}>
            <span>${t('sidebar.contentSearch.includeArchive')}</span></label>
          <label class="cr-check"><input type="checkbox" .checked=${this.allWorkspaces} @change=${this._onScopeChange}>
            <span>${t('sidebar.contentSearch.allWorkspaces')}</span></label>
        </div>
        ${this._renderRebuild()}
      </div>
      ${this._renderStatus()}
      ${this.openState === 'open_failed' || this.openState === 'reveal_failed'
        ? html`<p class="sidebar-content-search-note is-error" role="alert">${t(this.openState === 'open_failed'
          ? 'sidebar.contentSearch.openFailed' : 'sidebar.contentSearch.revealFailed')}</p>`
        : nothing}
      <div class="sidebar-content-search-body">${this._renderBody()}</div>
    </div>`;
  }
}

if (!customElements.get('cr-sidebar-content-search')) customElements.define('cr-sidebar-content-search', CrSidebarContentSearch);
export { CrSidebarContentSearch };
