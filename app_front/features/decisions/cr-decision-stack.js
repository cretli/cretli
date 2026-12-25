import { disclosureStyles } from '../../components/ui/cr-disclosure.js';
import { LitElement, css, html } from 'lit';
import '../../components/ui/cr-bar-button.js';
import '../../components/ui/cr-bar-input.js';
import '../../components/ui/cr-bar-select.js';
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { navigateSpa } from '../../app/appShell/spaNavigationBridge.js';
import './cr-decision-review.js';
import './cr-decision-deck.js';
import { filterDecisionsBySearch, formatDuration, formatPercent, groupDecisions, groupKeyOfCard, readDecisionSortMode, saveDecisionSortMode } from './decisionLogic.js';
import { readDecisionViewMode, saveDecisionViewMode } from './decisionDeckModel.js';
import { DecisionCardHostMixin, LAST_ANSWERED_DECISION_KEY, decisionCardStyles } from './decisionCardHost.js';
import '../../components/ui/cr-checkbox.js';

/** How long a card answered here stays hidden when a refresh still lists it as pending. */
const SETTLED_HIDE_MS = 60_000;

/**
 * Decisions panel. The card itself (options, details, drafts, gestures and the resolve request)
 * comes from the shared decision card host, which the `decision` chat widget uses as well.
 */
class CrDecisionStack extends DecisionCardHostMixin(LitElement) {
  /** @type {import('lit').PropertyDeclarations} */
  static properties = { loaded: { state: true }, reviewActive: { state: true }, review: { state: true }, reviewCount: { state: true }, cards: { state: true }, expanded: { state: true }, metrics: { state: true }, history: { state: true }, explainSettings: { state: true }, viewMode: { state: true }, searchQuery: { state: true }, sortMode: { state: true }, newAbove: { state: true } };
  static styles = [decisionCardStyles, disclosureStyles, css`
    :host { display:block; height:100%; overflow:auto; overflow-anchor:none; color:var(--cr-text); font-family:var(--cr-font-ui); }
    .wrap { max-width:45rem; margin:auto; padding:var(--cr-space-4); }
    .panel-head { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:var(--cr-space-2); margin:0 0 var(--cr-space-3); }
    h2 { font-size:var(--cr-font-size-xl); margin:0; }
    .view-toggle { display:inline-flex; align-items:center; padding:2px; background:var(--cr-surface); border:1px solid var(--cr-border-strong); border-radius:var(--cr-radius-md); gap:2px; }
    .view-toggle-btn { min-height:var(--cr-control-height); border:0; border-radius:var(--cr-radius-sm); background:transparent; color:var(--cr-text-muted); padding:0 var(--cr-space-3); font-size:var(--cr-font-size-sm); font-weight:600; cursor:pointer; transition:background var(--cr-transition), color var(--cr-transition); }
    .view-toggle-btn:hover { color:var(--cr-text); }
    .view-toggle-btn[aria-pressed="true"] { background:var(--cr-primary); color:var(--cr-text-strong); }
    .search-bar { margin:0 0 var(--cr-space-3); }
    .search-field { position:relative; display:flex; align-items:center; width:100%; }
    .search-icon { position:absolute; inset-inline-start:0.75rem; display:inline-flex; align-items:center; justify-content:center; color:var(--cr-text-muted); pointer-events:none; transition:color var(--cr-transition); }
    .search-field:focus-within .search-icon { color:var(--cr-accent); }
    .search-field cr-bar-input { flex:1 1 auto; min-width:0; }
    .search-field cr-bar-input::part(control) { height:2.35rem; padding:0 0.75rem 0 2.25rem; border-radius:var(--cr-radius-md); }
    .search-field[data-has-query] cr-bar-input::part(control) { padding-inline-end:7.25rem; }
    .search-trailing { position:absolute; inset-inline-end:0.35rem; display:inline-flex; align-items:center; gap:var(--cr-space-1); }
    .search-count { font-size:var(--cr-font-size-xs); color:var(--cr-text-muted); background:var(--cr-surface); border:1px solid var(--cr-border-strong); border-radius:999px; padding:0.1rem 0.5rem; line-height:1.35; white-space:nowrap; }
    .search-clear { display:inline-flex; align-items:center; justify-content:center; width:1.75rem; height:1.75rem; min-height:0; padding:0; border:0; border-radius:var(--cr-radius-sm); background:transparent; color:var(--cr-text-muted); cursor:pointer; transition:background var(--cr-transition), color var(--cr-transition); }
    .search-clear:hover { background:var(--cr-surface); color:var(--cr-text); }
    .search-empty { display:flex; flex-direction:column; align-items:center; gap:var(--cr-space-3); text-align:center; padding:var(--cr-space-5) var(--cr-space-4); margin-bottom:var(--cr-space-3); background:var(--cr-surface); border:1px dashed var(--cr-border-strong); border-radius:var(--cr-radius-lg); color:var(--cr-text-muted); }
    .search-empty p { margin:0; font-size:var(--cr-font-size-sm); }
    /* Notices float over the bottom of the panel instead of sitting above the cards, so they never push them down. */
    .notice-banner { position:sticky; bottom:var(--cr-space-3); z-index:3; display:flex; align-items:center; gap:var(--cr-space-2); padding:var(--cr-space-2) var(--cr-space-3); margin:var(--cr-space-3) 0 0; box-shadow:0 4px 16px rgb(0 0 0 / 0.25); background:var(--cr-surface); border:1px solid var(--cr-border-strong); border-radius:var(--cr-radius-md); font-size:var(--cr-font-size-sm); color:var(--cr-text); }
    .notice-icon { flex:0 0 auto; display:inline-flex; align-items:center; color:var(--cr-accent); }
    .notice-banner[data-tone="success"] .notice-icon { color:var(--cr-success); }
    .notice-banner[data-tone="error"] .notice-icon { color:var(--cr-error); }
    .notice-text { flex:1 1 auto; min-width:0; }
    .notice-dismiss { flex:0 0 auto; display:inline-flex; align-items:center; justify-content:center; width:1.6rem; height:1.6rem; min-height:0; padding:0; border:0; border-radius:var(--cr-radius-sm); background:transparent; color:var(--cr-text-muted); cursor:pointer; }
    .notice-dismiss:hover { background:var(--cr-bg); color:var(--cr-text); }
    .empty, .error { color:var(--cr-text-muted); padding:var(--cr-space-3); }
    .error { color:var(--cr-error); }
    .controls-row { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:var(--cr-space-2); margin:0 0 var(--cr-space-3); }
    .explain-toggle { display:flex; flex-wrap:wrap; gap:var(--cr-space-2); align-items:center; }
    .sort-control { margin-inline-start:auto; display:inline-flex; align-items:center; gap:var(--cr-space-2); }
    .group { background:var(--cr-surface); border:1px solid var(--cr-border-strong); border-radius:var(--cr-radius-lg); padding:var(--cr-space-4); margin-bottom:var(--cr-space-3); }
    .new-above { position:sticky; top:var(--cr-space-2); z-index:3; display:flex; justify-content:center; height:0; overflow:visible; }
    .new-above cr-bar-button { box-shadow:0 4px 16px rgb(0 0 0 / 0.25); }
    .deck-footer-drawer { margin-top:var(--cr-space-4); border-top:1px solid var(--cr-border); padding-top:var(--cr-space-2); }
    .deck-footer-drawer > summary { cursor:pointer; font-size:var(--cr-font-size-sm); color:var(--cr-text-muted); list-style:none; display:flex; align-items:center; gap:var(--cr-space-2); }
    .deck-footer-drawer > summary::-webkit-details-marker { display:none; }
    .deck-footer-drawer[open] > summary { margin-bottom:var(--cr-space-3); color:var(--cr-text); }
    @media (max-width: 600px) {
      .wrap { padding:var(--cr-space-3); }
      .search-field cr-bar-input::part(control) { height:2.6rem; }
      .search-clear { width:2rem; height:2rem; }
    }
  `];
  constructor() {
    super();
    this.cards = [];
    /** False until the first server list arrives (or a scope change), so the empty state never shows before data. */
    this.loaded = false;
    this.reviewActive = false;
    this.review = null;
    this.reviewCount = 0;
    this.expanded = new Set();
    /** Pending cards that arrived above the card being read and were kept out of view. */
    this.newAbove = 0;
    /** @type {Set<string> | null} ids of the pending cards known before the latest refresh */
    this.knownIds = null;
    /** @type {Set<string>} ids that arrived in the latest refresh */
    this.arrivedIds = new Set();
    /** @type {{ id: string, top: number } | null} */
    this.scrollAnchor = null;
    this.onScroll = () => { if (this.newAbove && this.scrollTop < 8) this.newAbove = 0; };
    this.lastAnsweredId = '';
    this.searchQuery = '';
    /** @type {'priority' | 'newest' | 'oldest'} */
    this.sortMode = readDecisionSortMode();
    /** @type {'list' | 'deck'} */
    this.viewMode = readDecisionViewMode();
    /** @type {{ enabled: boolean, explicit: boolean | null, providerAvailable: boolean, provider?: string, reason?: string } | null} */
    this.explainSettings = null;
    this._onExplainSettingsChanged = () => { void this.loadExplainSettings(); };
  }
  /** @param {'list' | 'deck'} mode */
  setViewMode(mode) {
    const next = mode === 'deck' ? 'deck' : 'list';
    if (this.viewMode === next) return;
    this.viewMode = next;
    saveDecisionViewMode(next);
  }
  /** @param {'priority' | 'newest' | 'oldest'} mode */
  setSortMode(mode) {
    const next = mode === 'newest' || mode === 'oldest' ? mode : 'priority';
    if (this.sortMode === next) return;
    this.sortMode = next;
    saveDecisionSortMode(next);
  }
  renderSortSelect() {
    const options = [
      { value: 'priority', label: t('decisions.sort.priority') },
      { value: 'newest', label: t('decisions.sort.newest') },
      { value: 'oldest', label: t('decisions.sort.oldest') },
    ];
    return html`<div class="sort-control">
      <cr-bar-select
        size="md"
        data-decision-sort
        aria-label=${t('decisions.sort.label')}
        .value=${this.sortMode}
        .options=${options}
        @cr-change=${(event) => this.setSortMode(event.detail?.value)}
      ></cr-bar-select>
    </div>`;
  }
  renderViewToggle() {
    return html`<div class="view-toggle" role="group" aria-label=${t('decisions.viewMode.label')} data-decision-view-toggle>
      <button type="button" class="view-toggle-btn" data-decision-view="list" aria-pressed=${this.viewMode === 'list' ? 'true' : 'false'}
        @click=${() => this.setViewMode('list')}>${t('decisions.viewMode.list')}</button>
      <button type="button" class="view-toggle-btn" data-decision-view="deck" aria-pressed=${this.viewMode === 'deck' ? 'true' : 'false'}
        @click=${() => this.setViewMode('deck')}>${t('decisions.viewMode.deck')}</button>
    </div>`;
  }
  connectedCallback() {
    super.connectedCallback();
    void this.loadExplainSettings();
    window.addEventListener('cr-title-provider-settings-changed', this._onExplainSettingsChanged);
    window.addEventListener('cr-decision-explain-settings-changed', this._onExplainSettingsChanged);
    this.addEventListener('scroll', this.onScroll, { passive: true });
    try { this.lastAnsweredId = localStorage.getItem(LAST_ANSWERED_DECISION_KEY) || ''; } catch {}
    if (this.lastAnsweredId) void this.loadAnsweredDecision(this.lastAnsweredId);
  }
  disconnectedCallback() {
    window.removeEventListener('cr-title-provider-settings-changed', this._onExplainSettingsChanged);
    window.removeEventListener('cr-decision-explain-settings-changed', this._onExplainSettingsChanged);
    this.removeEventListener('scroll', this.onScroll);
    super.disconnectedCallback();
  }
  async loadExplainSettings() {
    try {
      const response = await cretliApiFetch('/api/decisions/explain/settings', { cache: 'no-store' });
      if (response.ok) this.explainSettings = (await response.json()).settings || null;
    } catch { /* The toggle stays hidden; Explain still shows the freshness check. */ }
  }
  /** Separate switch for AI explanations; off leaves only the deterministic freshness check. */
  async setExplainEnabled(enabled) {
    try {
      const response = await cretliApiFetch('/api/decisions/explain/settings', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      this.explainSettings = (await response.json()).settings || null;
      this.explanations = {};
      window.dispatchEvent(new Event('cr-decision-explain-settings-changed'));
    } catch { this.notice = t('decisions.explain.settingsError'); }
  }
  openExplainSettings() {
    void navigateSpa({ panel: 'settings', settingsTab: 'chat-aux-ai' }, { explicit: true });
  }
  renderExplainToggle() {
    const settings = this.explainSettings;
    if (!settings) return '';
    const unavailableText = settings.reason === 'http_only'
      ? t('decisions.explain.reasonHttpOnly')
      : settings.reason === 'harness_disabled'
        ? t('decisions.explain.reasonHarnessDisabled')
        : t('decisions.explain.noProvider');
    return html`<div class="explain-toggle">
      <cr-checkbox data-decision-explain-setting ?checked=${settings.enabled} @cr-change=${(event) => this.setExplainEnabled(Boolean(event.detail?.checked))}>${t('decisions.explain.toggle')}</cr-checkbox>
      ${!settings.providerAvailable ? html`<span class="meta">${unavailableText}</span>
        <cr-bar-button data-decision-explain-configure @click=${() => this.openExplainSettings()}>${t('decisions.explain.configure')}</cr-bar-button>` : ''}
    </div>`;
  }
  /**
   * Applies a server list. A card answered here is dropped while the list still reports it pending
   * (a refresh that started before the answer landed), so it does not flash back.
   *
   * @param {any[]} cards
   */
  setCards(cards) {
    this.badgeRows = null;
    const list = Array.isArray(cards) ? cards : [];
    const now = Date.now();
    for (const [id, at] of this.settledIds) {
      const incoming = list.find((card) => card?.id === id);
      if (!incoming || incoming.status !== 'pending' || now - at > SETTLED_HIDE_MS) this.settledIds.delete(id);
    }
    const next = list.filter((card) => !(card?.status === 'pending' && this.settledIds.has(card.id)));
    const pendingIds = new Set(next.filter((card) => card?.status === 'pending').map((card) => card.id));
    this.arrivedIds = this.knownIds ? new Set([...pendingIds].filter((id) => !this.knownIds.has(id))) : new Set();
    this.knownIds = pendingIds;
    this.cards = next;
    this.loaded = true;
  }
  /** Shows the loading state until the next `setCards` (first load or workspace scope change). */
  markLoading() { this.loaded = false; }
  /** Ends the loading state after a failed fetch; the error notice explains the empty panel. */
  markLoadFailed() { this.loaded = true; }
  /** List view only: the first card still visible at the top of the panel, as a scroll anchor. */
  captureScrollAnchor() {
    if (this.reviewActive || this.viewMode !== 'list') return null;
    const top = this.getBoundingClientRect().top;
    const rows = /** @type {NodeListOf<HTMLElement>} */ (this.renderRoot.querySelectorAll('[data-decision-list] [data-card-id]'));
    for (const row of rows) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom > top + 1) return { id: row.dataset.cardId || '', top: rect.top };
    }
    return null;
  }
  /** @param {Map<string, unknown>} changed */
  willUpdate(changed) {
    super.willUpdate?.(changed);
    this.scrollAnchor = this.isConnected ? this.captureScrollAnchor() : null;
  }
  /**
   * Keeps the card being read in place when cards are added or removed above it (refreshes, other
   * devices). Done by hand because Safari has no CSS scroll anchoring. New cards that end up above the
   * view are counted for the "new decisions above" button.
   *
   * @param {Map<string, unknown>} changed
   */
  updated(changed) {
    super.updated?.(changed);
    this.syncHeaderBadge();
    const anchor = this.scrollAnchor;
    this.scrollAnchor = null;
    if (!anchor?.id) { this.arrivedIds = new Set(); return; }
    const el = /** @type {HTMLElement | null} */ (this.renderRoot.querySelector(`[data-decision-list] [data-card-id="${CSS.escape(anchor.id)}"]`));
    if (!el) { this.arrivedIds = new Set(); return; }
    const anchorTop = el.getBoundingClientRect().top;
    const delta = anchorTop - anchor.top;
    if (Math.abs(delta) > 0.5) this.scrollTop += delta;
    if (this.arrivedIds.size) {
      let above = 0;
      for (const id of this.arrivedIds) {
        const row = this.renderRoot.querySelector(`[data-decision-list] [data-card-id="${CSS.escape(id)}"]`);
        if (row && row.getBoundingClientRect().top < anchorTop) above += 1;
      }
      this.arrivedIds = new Set();
      if (above && this.scrollTop > 8) this.newAbove += above;
    }
  }
  /**
   * Pending cards still waiting for an answer: the same set the list and the deck show, so the
   * header badge never counts cards answered here (undo window, request in flight, settled).
   */
  get openCardCount() {
    return (Array.isArray(this.cards) ? this.cards : [])
      .filter((card) => card?.status === 'pending' && !this.isAnswerInProgress(card.id)).length;
  }
  /** @type {Array<{id: string, status: string}> | null} */
  badgeRows = null;

  /** Keep background counts separate from actionable cards. */
  setBadgeRows(rows) {
    this.badgeRows = rows;
    this.syncHeaderBadge();
  }

  /** Mirrors `openCardCount` into the header Decisions badge; runs after every render. */
  syncHeaderBadge() {
    if (!this.loaded && !this.badgeRows) return;
    const badge = document.getElementById('header-decisions-badge');
    if (!badge) return;
    const count = this.badgeRows?.filter((row) => row.status === 'pending' && !this.isAnswerInProgress(row.id)
      && Date.now() - (this.settledIds.get(row.id) || 0) > SETTLED_HIDE_MS).length ?? this.openCardCount;
    const label = count > 99 ? '99+' : String(count);
    if (badge.textContent !== label) badge.textContent = label;
    badge.hidden = count === 0;
  }
  showNewAbove() {
    this.newAbove = 0;
    this.scrollTo?.({ top: 0, behavior: 'smooth' });
  }
  onAnswerSettled(id, decision) { if (decision) this.onDecisionResolved({ id }, decision); }
  onDecisionStale(card) { this.cards = this.cards.filter((item) => item.id !== card.id); }
  onDecisionResolved(card, decision) { this.cards = this.cards.map((item) => item.id === card.id ? { ...item, ...decision } : item); }
  async loadAnsweredDecision(id) {
    try {
      const response = await cretliApiFetch(`/api/decisions/${encodeURIComponent(id)}`, { cache: 'no-store' });
      if (!response.ok) {
        try { localStorage.removeItem(LAST_ANSWERED_DECISION_KEY); } catch {}
        this.lastAnsweredId = '';
        return;
      }
      const body = await response.json();
      this.lastAnswered = body.decision;
      this.requestUpdate();
    } catch { /* The pending decisions view remains usable if this read fails. */ }
  }
  /**
   * Opens the details of one card, expanding its group first, and scrolls to it.
   *
   * @param {string} id
   * @returns {Promise<boolean>} true once the card element is rendered and focused
   */
  async focusCard(id) {
    const card = this.cards.find((item) => item.id === id);
    const groupKey = groupKeyOfCard(this.cards, id);
    if (!card || !groupKey) return false;
    if (this.searchQuery && !filterDecisionsBySearch([card], this.searchQuery).length) this.searchQuery = '';
    if (this.viewMode !== 'list') this.setViewMode('list');
    // A card inside a collapsed integration group has no element until the group is open.
    if (!this.expanded.has(groupKey)) this.expanded = new Set([...this.expanded, groupKey]);
    this.openDetails(card);
    await this.updateComplete;
    const el = /** @type {HTMLElement|null} */ (this.renderRoot.querySelector(`[data-card-id="${CSS.escape(id)}"]`));
    if (!el) return false;
    el.scrollIntoView?.({ block: 'center' });
    el.focus?.();
    return true;
  }
  /**
   * Backlog review state from the panel: `null` shows the list, otherwise the one-at-a-time review card.
   *
   * @param {{ card: any, pending: number, dailyLimit: number|null, loading?: boolean } | null} review
   */
  setReview(review) { this.reviewActive = Boolean(review); this.review = review; }
  /** @param {number} count pending backlog-review cards (the "Backlog review (N)" shortcut). */
  setReviewCount(count) { this.reviewCount = Math.max(0, Number(count) || 0); }
  /** Status line of the review card (for example after a failed answer). */
  setReviewMessage(message, tone = '') {
    /** @type {any} */ (this.renderRoot?.querySelector?.('cr-decision-review'))?.setMessage(message, tone);
  }
  openReview() {
    this.dispatchEvent(new CustomEvent('cr-decisions-review-toggle', { bubbles: true, composed: true, detail: { active: true } }));
  }
  setAutonomy(autonomy) { this.autonomy = autonomy || null; }
  /** @param {{ metrics?: any, history?: any }} [insights] */
  setInsights({ metrics, history } = {}) { this.metrics = metrics || null; this.history = Array.isArray(history) ? history : []; }
  async undoAuto(item) {
    const body = item?.workspaceFolder ? { workspaceFolder: String(item.workspaceFolder) } : {};
    const response = await cretliApiFetch(`/api/decisions/${encodeURIComponent(item.id)}/undo`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    this.showNotice(response.ok ? t('decisions.autoUndone') : t('decisions.undoClosed'), response.ok ? 'success' : 'error', response.ok ? 4000 : 0);
    this.requestDecisionsRefresh();
  }
  renderMetrics() {
    const m = this.metrics;
    if (!m) return '';
    return html`<section class="metrics"><h4>${t('decisions.metrics')}</h4>
      <p class="meta">${t('decisions.medianTime')}: ${formatDuration(m.medianTimeToDecisionMs)} · ${t('decisions.agreement')}: ${formatPercent(m.recommendationAgreement)}</p>
      <p class="meta">${t('decisions.perDay')}: ${(m.cardsPerDay || []).map((d) => `${d.date.slice(5)}: ${d.count}`).join(', ')}</p></section>`;
  }
  clearSearch() {
    this.searchQuery = '';
    /** @type {any} */ (this.renderRoot?.querySelector('[data-decision-search-input]'))?.focus?.();
  }
  renderSearchBar(filteredCount, totalCount) {
    const hasQuery = Boolean(this.searchQuery.trim());
    return html`<div class="search-bar" data-decision-search>
      <div class="search-field" ?data-has-query=${hasQuery}>
        <span class="search-icon" aria-hidden="true">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="11" cy="11" r="7"></circle>
            <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
          </svg>
        </span>
        <cr-bar-input
          type="text"
          data-decision-search-input
          .value=${this.searchQuery}
          .placeholder=${t('decisions.searchPlaceholder')}
          aria-label=${t('decisions.searchLabel')}
          @input=${(event) => { this.searchQuery = event.target?.value ?? ''; }}
          @keydown=${(event) => { if (event.key === 'Escape' && this.searchQuery) { event.preventDefault(); this.clearSearch(); } }}
        ></cr-bar-input>
        ${hasQuery ? html`<div class="search-trailing">
          <span class="search-count" data-decision-search-count>${t('decisions.searchCount', { shown: filteredCount, total: totalCount })}</span>
          <button type="button" class="search-clear" data-decision-search-clear aria-label=${t('decisions.searchClear')} title=${t('decisions.searchClear')}
            @click=${() => this.clearSearch()}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </div>` : ''}
      </div>
    </div>`;
  }
  renderSearchEmpty() {
    return html`<div class="search-empty" data-decision-search-empty>
      <p>${t('decisions.searchEmpty')}</p>
      <cr-bar-button @click=${() => this.clearSearch()}>${t('decisions.searchClear')}</cr-bar-button>
    </div>`;
  }
  renderHistory() {
    const items = filterDecisionsBySearch(this.history || [], this.searchQuery);
    if (!items.length) return '';
    return html`<section class="history"><h4>${t('decisions.history')}</h4>${items.slice(0, 20).map((item) => html`
      <div class="row"><span>${item.title} — ${item.optionId || ''}${item.decidedBy?.kind === 'auto' ? ` (${t('decisions.auto')})` : ''}</span>
      ${item.decidedBy?.kind === 'auto' && item.status === 'decided' && Date.parse(item.undoUntil || '') > Date.now()
    ? html`<button @click=${() => this.undoAuto(item)}>${t('decisions.undo')}</button>` : ''}</div>`)}</section>`;
  }
  formatLastAnsweredOption(decision) {
    const opt = decision?.response?.option;
    if (typeof opt === 'string' && opt.trim()) return opt.trim();
    if (opt && typeof opt === 'object') return String(opt.label || opt.id || '');
    return String(decision?.response?.optionId || decision?.optionId || '');
  }
  renderFooterSections() {
    const answeredLabel = this.lastAnswered ? this.formatLastAnsweredOption(this.lastAnswered) : '';
    return html`
      ${this.lastAnswered ? html`<p class="meta" role="status">${t('decisions.answerRecorded')}: ${answeredLabel}${this.lastAnswered.response?.text ? ` · ${this.lastAnswered.response.text}` : ''} · ${t('decisions.continuation')}: ${this.lastAnswered.continuationState?.status ? t(`decisions.continuationStatus.${this.lastAnswered.continuationState.status}`) : t('decisions.taskNotCompleted')}</p>${this.renderCard(this.lastAnswered)}` : ''}
      ${this.relatedDecision ? this.renderCard(this.relatedDecision) : ''}
      ${this.renderMetrics()}${this.renderHistory()}
    `;
  }
  render() {
    if (this.reviewActive) {
      /** @type {any} */
      const review = this.review || {};
      return html`<div class="wrap"><cr-decision-review .card=${review.card || null} .pending=${review.pending || 0}
        .dailyLimit=${Number.isFinite(review.dailyLimit) ? review.dailyLimit : null} ?loading=${review.loading === true}></cr-decision-review></div>`;
    }
    const pendingCards = this.cards.filter((card) => card.status === 'pending');
    const hasSearch = Boolean(this.searchQuery.trim());
    const filteredPending = filterDecisionsBySearch(pendingCards, this.searchQuery);
    const groups = groupDecisions(filteredPending, Date.now(), this.sortMode);
    return html`<div class="wrap"><div class="panel-head"><h2>${t('decisions.title')}</h2>${this.renderViewToggle()}</div>
      ${this.renderSearchBar(filteredPending.length, pendingCards.length)}
      <div class="controls-row">${this.renderExplainToggle()}${this.reviewCount > 0 ? html`<cr-bar-button variant="primary" data-testid="decisions-review-open"
        title=${t('decisions.review.shortcutHint')}
        @click=${() => this.openReview()}>${t('decisions.review.shortcut', { count: this.reviewCount })}</cr-bar-button>` : ''}${this.renderSortSelect()}</div>
      ${this.newAbove > 0 && this.viewMode === 'list' ? html`<div class="new-above" data-decision-new-above>
        <cr-bar-button variant="primary" @click=${() => this.showNewAbove()}>${t('decisions.newAbove', { count: this.newAbove })}</cr-bar-button>
      </div>` : ''}
      ${!this.loaded
        ? html`<p class="empty" role="status" data-decision-loading>${t('decisions.loading')}</p>`
        : this.viewMode === 'deck'
        ? (hasSearch && !filteredPending.length
          ? this.renderSearchEmpty()
          : html`<cr-decision-deck .cards=${filteredPending} .host=${this} .pending=${this.pending} .sending=${this.sending} .explanations=${this.explanations} .sortMode=${this.sortMode}></cr-decision-deck>`)
        : html`<div data-decision-list>${groups.length ? groups.map((group) => group.cards.length > 1 ? html`
        <section class="group"><button @click=${() => { const next = new Set(this.expanded); next.has(group.key) ? next.delete(group.key) : next.add(group.key); this.expanded = next; }}
          aria-expanded=${this.expanded.has(group.key)}>${t('decisions.integrationGroup', { count: group.cards.length, tree: group.treeId })}</button>
          ${this.expanded.has(group.key) ? group.cards.map((card) => this.renderCard(card)) : this.renderCard(group.cards[0])}</section>` : this.renderCard(group.cards[0]))
        : (hasSearch ? this.renderSearchEmpty() : html`<p class="empty">${t('decisions.empty')}</p>`)}</div>`}
      ${this.autonomy?.nextIsControl ? html`<p class="meta">${t('decisions.controlCard')}</p>` : ''}
      ${this.autonomy && this.autonomy.gesturesLeft <= 0 ? html`<p class="meta">${t('decisions.gestureLimit')}</p>` : ''}
      ${this.viewMode === 'deck'
        ? html`<details class="deck-footer-drawer cr-disclosure" data-deck-footer-drawer>
            <summary>${t('decisions.deck.historyDrawer')}</summary>
            ${this.renderFooterSections()}
          </details>`
        : this.renderFooterSections()}
      ${this.notice ? html`<div class="notice-banner" role="status" data-tone=${this.noticeTone || 'info'} data-decision-notice>
        <span class="notice-icon" aria-hidden="true">${this.noticeTone === 'error'
          ? html`<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>`
          : html`<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`}</span>
        <span class="notice-text">${this.notice}</span>
        ${this.noticeTone === 'error' && this.lastFailedCard ? html`<cr-bar-button data-decision-notice-dismiss-card @click=${() => this.dismissDecision(this.cards.find((item) => item.id === this.lastFailedCard?.id) || this.lastFailedCard)}>${t('decisions.dismiss')}</cr-bar-button>` : ''}
        <button type="button" class="notice-dismiss" aria-label=${t('decisions.close')} @click=${() => this.clearNotice()}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
        </button>
      </div>` : ''}
    </div>`;
  }
}

if (!customElements.get('cr-decision-stack')) customElements.define('cr-decision-stack', CrDecisionStack);
export { CrDecisionStack };
