import { LitElement, css } from 'lit';
import { getCurrentLang, t } from '../../../../i18n/index.js';
import { acceptTodoScopeRequest, rejectTodoScopeRequest, deferTodo, getTodo, invalidateTodoListCache, patchTodo } from '../../../../core/api/index.js';
import { cretliApiFetch, onCretliApiWrite } from '../../../../lib/cretliApiRequest.js';
import { adoptGlobalMdiStyles } from '../../../../lib/adoptGlobalMdiStyles.js';
import { initDropdown } from '../../../../lib/dropdown.js';
import '../../../../components/ui/cr-bar-button.js';
import '../../../../components/ui/cr-todo-review-badge.js';
import { buildTodoWidgetCard, isTodoPlanEntryStale, mergeTodoWidgetItems, needsUnapprovedStartConfirm, todoWidgetStartSnapshot } from './todoWidgetModel.js';
import { crConfirm } from '../../../../lib/crDialogs.js';
import { resolveTodoWidgetActionText } from '../../history/services/historyApply.js';
import { approveAndRunTodo, approveTodoPlan, recordTodoWidgetAction } from './todoWidgetActions.js';
import { renderTodoWidgetBody } from './todoWidgetView.js';
import { needsIntegrationDecision, resolveIntegrationConfirm, sendIntegrationConfirm } from './todoWidgetIntegration.js';
import { formatDecisionSendError } from '../../../decisions/decisionLogic.js';
import { preloadMarkdown } from '../../../../lib/render-markdown.js';
import { readTodoRows, todoResolverUrl, widgetScope } from '../widgetRead.js';
import { createTodoWidgetRefreshCoordinator } from './todoWidgetRefresh.js';
import { onWidgetResync } from '../widgetResync.js';
import { WidgetReadError, widgetDataCache } from '../widgetDataCache.js';
import { aiSummaryStyles } from '../../../decisions/aiSummary.js';
import { CHAT_WIDGET_PREFS_EVENT } from '../../chatSettingsPrefs.js';
import { getTodoWorkspaceFolder, scopeTodoPayload } from '../../../todo/todoWorkspaceScope.js';

/** One coordinator for all widgets on the page: one invalidation and one shared re-read per burst. */
const refresh = createTodoWidgetRefreshCoordinator({
  subscribeWrites: (listener) => onCretliApiWrite(listener),
  subscribeChanges: (listener) => {
    window.addEventListener('cretli:todo-changed', listener);
    const stopResync = onWidgetResync(() => listener());
    return () => {
      window.removeEventListener('cretli:todo-changed', listener);
      stopResync();
    };
  },
  invalidate: invalidateTodoListCache,
});

/**
 * Live `todo` chat widget. Reads the lean Todo list (shared, short-lived cache) and re-reads it
 * through the page-wide refresh coordinator: on `cretli:todo-changed` (raised by the chat socket
 * for every `todosChanged` frame) and after this tab's own `/api/todos` writes (e.g. a status change
 * in the Todo panel). The server sends `todosChanged` only for review and takeover changes, so a
 * write from another device is picked up on the next of those events. There is no polling. Actions
 * call the same Todo REST endpoints as the Todo panel and are human-only: no MCP tool exists for them.
 */
export class CrTodoWidget extends LitElement {
  static properties = {
    todoIds: { attribute: false },
    mode: { type: String },
    chatId: { type: String, attribute: 'chat-id' },
    _entries: { state: true },
    _loadError: { state: true },
    _busyId: { state: true },
    _busyAction: { state: true },
    _errorById: { state: true },
    _planById: { state: true },
    _explainById: { state: true },
    _expanded: { state: true },
    _planSource: { state: true },
    _workflowById: { state: true },
    _feedbackById: { state: true },
    _integrationById: { state: true },
  };

  static styles = [aiSummaryStyles, css`
    :host { display: block; min-width: 0; font-size: var(--cr-font-size-md, 0.85rem); }
    .todo-list, .tree-children { display: flex; flex-direction: column; gap: var(--cr-space-2); }
    .tree-children { margin-top: var(--cr-space-2); padding-left: var(--cr-space-3); border-left: 1px solid var(--cr-border-strong); }
    .tree-node + .tree-node { margin-top: var(--cr-space-2); }
    .todo-card { display: flex; flex-direction: column; gap: var(--cr-space-2); min-width: 0; }
    .todo-list .todo-card, .tree-children .todo-card { padding: var(--cr-space-2); border: 1px solid var(--cr-border-strong); border-radius: var(--cr-radius-md); }
    .head { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--cr-space-2); min-width: 0; }
    .title { min-width: 0; overflow-wrap: anywhere; color: var(--cr-text); }
    .head .title { flex: 1 1 12rem; }
    .meta, .actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--cr-space-1) var(--cr-space-2); min-width: 0; }
    .chip { display: inline-block; padding: 0 var(--cr-space-2); border: 1px solid var(--cr-border-strong); border-radius: var(--cr-radius-lg); color: var(--cr-text-muted); white-space: nowrap; }
    .chip.status[data-status='done'] { color: var(--cr-success); border-color: var(--cr-success); }
    .chip.status[data-status='deferred'] { font-style: italic; }
    .chip.plan-state[data-plan='approved'] { color: var(--cr-success); }
    .chip.plan-state[data-plan='draft'] { color: var(--cr-accent); }
    .chip.workspace { color: var(--cr-accent); border-color: var(--cr-accent); }
    .muted { color: var(--cr-text-muted); }
    .error { color: var(--cr-error); }
    .notice { color: var(--cr-accent); }
    .feedback-box { display: flex; align-items: flex-start; gap: var(--cr-space-2); padding: var(--cr-space-2); border: 1px solid var(--cr-border-strong); border-left: 3px solid var(--cr-text-muted); border-radius: var(--cr-radius-sm); background: var(--cr-bg); min-width: 0; }
    .feedback-box[data-locked] { border-left-color: var(--cr-accent); }
    .feedback-dot { flex: 0 0 auto; width: 0.5rem; height: 0.5rem; margin-top: 0.4em; border-radius: 50%; background: var(--cr-text-muted); }
    .feedback-box[data-locked] .feedback-dot { background: var(--cr-accent); animation: cr-todo-pulse 1.6s ease-in-out infinite; }
    .feedback-body { display: flex; flex-direction: column; gap: 0.15rem; min-width: 0; }
    .feedback-title { color: var(--cr-text); font-weight: 600; }
    .feedback-chat { min-width: 0; font-size: var(--cr-font-size-sm, 0.8rem); overflow-wrap: anywhere; }
    .chat-link { display: inline; padding: 0; border: 0; background: none; color: var(--cr-accent); font: inherit; text-align: left; overflow-wrap: anywhere; cursor: pointer; }
    .chat-link:hover { text-decoration: underline; }
    .chat-link:focus-visible { outline: 1px solid var(--cr-accent); }
    .feedback-hint { font-size: var(--cr-font-size-sm, 0.8rem); }
    @keyframes cr-todo-pulse { 50% { opacity: 0.35; } }
    @media (prefers-reduced-motion: reduce) { .feedback-box[data-locked] .feedback-dot { animation: none; } }
    .stale-note { margin-bottom: var(--cr-space-2); font-size: var(--cr-font-size-sm, 0.8rem); }
    .compact .actions cr-bar-button { --cr-control-height: 1.5rem; }
    .plan { margin: 0; max-height: 16rem; overflow: auto; overscroll-behavior: contain; -webkit-overflow-scrolling: touch; padding: var(--cr-space-2); border-radius: var(--cr-radius-sm); background: var(--cr-bg); color: var(--cr-text); font-family: var(--cr-font-mono); white-space: pre-wrap; overflow-wrap: anywhere; }
    .plan-md { font-family: inherit; white-space: normal; line-height: 1.45; }
    .plan-md > :first-child { margin-top: 0; }
    .plan-md > :last-child { margin-bottom: 0; }
    .plan-md h1, .plan-md h2, .plan-md h3, .plan-md h4 { margin: var(--cr-space-3) 0 var(--cr-space-1); font-size: var(--cr-font-size-legacy-1em); font-weight: 600; }
    .plan-md h1 { font-size: 1.15em; }
    .plan-md h2 { font-size: 1.05em; }
    .plan-md p, .plan-md ul, .plan-md ol, .plan-md pre, .plan-md table, .plan-md blockquote { margin: var(--cr-space-1) 0; }
    .plan-md ul, .plan-md ol { padding-left: 1.25rem; }
    .plan-md code { font-family: var(--cr-font-mono); font-size: var(--cr-font-size-legacy-092em); padding: 0 0.2em; border-radius: var(--cr-radius-sm); background: var(--cr-surface); }
    .plan-md pre { padding: var(--cr-space-2); overflow-x: auto; border-radius: var(--cr-radius-sm); background: var(--cr-surface); white-space: pre; }
    .plan-md pre code { padding: 0; background: none; }
    .plan-md a { color: var(--cr-accent); }
    .plan-md blockquote { padding-left: var(--cr-space-2); border-left: 2px solid var(--cr-border-strong); color: var(--cr-text-muted); }
    .plan-md table { display: block; overflow-x: auto; border-collapse: collapse; }
    .plan-md th, .plan-md td { padding: 0.15rem var(--cr-space-2); border: 1px solid var(--cr-border-strong); text-align: left; }
    .plan-toolbar { display: flex; justify-content: flex-end; }
    .plan-toolbar .toggle { margin-top: 0; font-size: var(--cr-font-size-sm, 0.8rem); }
    .toggle { margin-top: var(--cr-space-1); padding: 0; border: 0; background: none; color: var(--cr-accent); font: inherit; cursor: pointer; }
    .toggle:focus-visible { outline: 1px solid var(--cr-accent); }
    .actions[data-actions-row] { align-items: center; }
    .actions[data-actions-row] > * { flex: 0 0 auto; }
    .more { position: relative; }
    .more-toggle { display: inline-flex; align-items: center; height: var(--cr-control-height, 1.75rem); padding: 0 var(--cr-space-2); border: 1px solid var(--cr-border-strong); border-radius: var(--cr-radius-sm); background: var(--cr-surface); color: var(--cr-text); font: inherit; cursor: pointer; user-select: none; white-space: nowrap; }
    .more-toggle::after { content: '▾'; margin-left: var(--cr-space-1); color: var(--cr-text-muted); }
    .more-toggle:focus-visible { outline: 1px solid var(--cr-accent); }
    .menu { position: fixed; inset: auto; z-index: 1000; display: flex; flex-direction: column; box-sizing: border-box; margin: 0; padding: var(--cr-space-1); min-width: 12rem; max-width: calc(100vw - 1rem); overflow-y: auto; overscroll-behavior: contain; border: 1px solid var(--cr-border-strong); border-radius: var(--cr-radius-sm); background: var(--cr-surface); color: var(--cr-text); box-shadow: var(--cr-shadow-elevated); }
    .menu[hidden] { display: none; }
    .menu-item { padding: var(--cr-space-1) var(--cr-space-2); border: 0; border-radius: var(--cr-radius-sm); background: none; color: var(--cr-text); font: inherit; text-align: left; cursor: pointer; }
    .menu-item:hover:not([disabled]), .menu-item:focus-visible { background: var(--cr-bg); outline: none; }
    .menu-item[disabled] { color: var(--cr-text-muted); cursor: default; }
    .stages { display: flex; flex-wrap: wrap; gap: var(--cr-space-1); margin: 0; padding: 0; list-style: none; font-size: var(--cr-font-size-sm, 0.8rem); }
    .stage { padding: 0 var(--cr-space-2); border: 1px solid var(--cr-border-strong); border-radius: var(--cr-radius-lg); color: var(--cr-text-muted); white-space: nowrap; }
    .stage[data-stage-status='done'] { color: var(--cr-success); border-color: var(--cr-success); }
    .stage[data-stage-status='current'] { color: var(--cr-accent); border-color: var(--cr-accent); font-weight: 600; }
    .stage[data-stage-status='skipped'] { border-style: dashed; text-decoration: line-through; opacity: 0.75; }
    .track { display: flex; flex-wrap: wrap; align-items: center; gap: var(--cr-space-1) var(--cr-space-2); font-size: var(--cr-font-size-sm, 0.8rem); }
    .track-label { display: inline-flex; align-items: center; gap: var(--cr-space-1); }
    .track-select { height: var(--cr-control-height, 1.75rem); padding: 0 var(--cr-space-1); border: 1px solid var(--cr-field-border, var(--cr-border-strong)); border-radius: var(--cr-radius-sm); background: var(--cr-field-bg, var(--cr-bg)); color: var(--cr-text); font: inherit; }
    .track-select:hover:not([disabled]) { border-color: var(--cr-field-border-hover, var(--cr-border-strong)); }
    .track-select:focus-visible { outline: none; border-color: var(--cr-field-focus-border, var(--cr-accent)); }
    .child .head { align-items: center; }
    .open-link { margin: 0 0 0 auto; }
    @media (max-width: 600px) {
      .track-select { font-size: var(--cr-font-size-legacy-16px); }
      .tree-children { padding-left: var(--cr-space-2); }
    }
    .btn-spinner { display: inline-block; width: 0.78em; height: 0.78em; border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: cr-todo-spin 0.65s linear infinite; flex-shrink: 0; }
    @keyframes cr-todo-spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .btn-spinner { animation: none; border-style: dotted; } }
  `];

  constructor() {
    super();
    /** @type {string[]} */
    this.todoIds = [];
    /** @type {string} */
    this.mode = 'card';
    /** @type {string} */
    this.chatId = '';
    /** @type {Record<string, any>[] | null} */
    this._entries = null;
    /** @type {boolean} */
    this._loadError = false;
    /** @type {string} */
    this._busyId = '';
    /** @type {import('./todoWidgetView.js').TodoWidgetAction | ''} */
    this._busyAction = '';
    /** @type {Record<string, string>} */
    this._errorById = {};
    /** @type {Record<string, import('./todoWidgetModel.js').TodoWidgetPlanEntry>} */
    this._planById = {};
    /** @type {Record<string, import('../widgetExplainView.js').WidgetExplainEntry>} */
    this._explainById = {};
    /** @type {Set<string>} */
    this._expanded = new Set();
    /** Todo ids whose open plan shows the raw Markdown source instead of the formatted view. */
    /** @type {Set<string>} */
    this._planSource = new Set();
    /** Round-cap state of the refine/orchestrator loop per card with a draft plan. */
    /** @type {Record<string, import('./todoWidgetModel.js').TodoWidgetWorkflow>} */
    this._workflowById = {};
    /** Result of the last action per card ("approved", "started in chat X"). */
    /** @type {Record<string, import('./todoWidgetView.js').TodoWidgetFeedback>} */
    this._feedbackById = {};
    /** Confirm option of the pending `integration` decision card, per todo. */
    /** @type {Record<string, import('./todoWidgetIntegration.js').TodoWidgetIntegrationConfirm>} */
    this._integrationById = {};
    this._integrationSeq = 0;
    this._onDecisions = () => { void this._syncIntegration(); };
    /** Revision each workflow state was read at, so a card re-reads it only after a change. */
    /** @type {Record<string, string>} */
    this._workflowRev = {};
    /** Refs explicitly revealed by the user in `ask` cross-workspace mode. */
    /** @type {Set<string>} */
    this._revealed = new Set();
    this._resolverUrl = '';
    this._loadSeq = 0;
    /** @type {Map<HTMLElement, ReturnType<typeof initDropdown>>} */
    this._menus = new Map();
    /** Per-todo token of the newest plan read, so an older response never replaces a newer one. */
    /** @type {Record<string, number>} */
    this._planSeq = {};
    /** @type {(() => void) | null} */
    this._unsubscribeRefresh = null;
    this._onPrefs = () => { void this.load(); };
    this._onRefresh = (/** @type {Record<string, any>[] | undefined} */ updates) => {
      if (Array.isArray(updates) && updates.length && Array.isArray(this._entries)) {
        const updateIds = new Set(updates.map((row) => String(row?.id || '').trim()).filter(Boolean));
        let changed = false;
        const nextEntries = this._entries.map((entry) => {
          if (entry?.state !== 'found' || !Array.isArray(entry.items)) return entry;
          const touchesEntry = entry.items.some((row) => updateIds.has(String(row?.id || '').trim()));
          // A blocker can change through rows this card does not hold: read it again below.
          if (!touchesEntry || entry.startBlock) return entry;
          const merged = mergeTodoWidgetItems(entry.items, updates);
          if (merged !== entry.items) {
            changed = true;
            return { ...entry, items: merged };
          }
          return entry;
        });
        if (changed) {
          this._entries = nextEntries;
          this._loadError = false;
          this._syncOpenPlans();
          this._syncWorkflows();
          void this._syncIntegration();
          return;
        }
      }
      void this.load();
    };
  }

  createRenderRoot() {
    const root = super.createRenderRoot();
    // The review badge slots light-DOM `.mdi` icons; without the MDI rules here it renders empty.
    adoptGlobalMdiStyles(/** @type {ShadowRoot} */ (root));
    return root;
  }

  connectedCallback() {
    super.connectedCallback();
    this._unsubscribeRefresh = refresh.subscribe(this._onRefresh);
    window.addEventListener(CHAT_WIDGET_PREFS_EVENT, this._onPrefs);
    window.addEventListener('cr-decisions-changed', this._onDecisions);
    void this.load();
  }

  disconnectedCallback() {
    for (const menu of this._menus.values()) menu.destroy();
    this._menus.clear();
    this._unsubscribeRefresh?.();
    this._unsubscribeRefresh = null;
    window.removeEventListener(CHAT_WIDGET_PREFS_EVENT, this._onPrefs);
    window.removeEventListener('cr-decisions-changed', this._onDecisions);
    super.disconnectedCallback();
  }

  updated() {
    for (const [trigger, menu] of this._menus) {
      if (!trigger.isConnected) {
        menu.destroy();
        this._menus.delete(trigger);
      }
    }
  }

  /** Shared dropdown navigation and viewport positioning, with a top-layer panel to avoid clipping. */
  _toggleMenu(event) {
    const trigger = event.currentTarget;
    const panel = trigger?.parentElement?.querySelector('.menu');
    if (!(trigger instanceof HTMLElement) || !(panel instanceof HTMLElement)) return;
    const focusFirst = () => {
      const option = panel.querySelector('button:not([disabled])');
      if (option instanceof HTMLElement) option.focus({ preventScroll: true });
    };
    let menu = this._menus.get(trigger);
    if (!menu) {
      menu = initDropdown({
        triggerEl: trigger,
        floatingEl: panel,
        placement: 'bottom-end',
        minWidthPx: 220,
        maxHeightPx: 320,
        triggerKeyboardNavigation: false,
        onOpen: () => { panel.showPopover?.(); focusFirst(); },
        onClose: (reason) => {
          panel.hidePopover?.();
          if (reason === 'escape' || reason === 'select' || reason === 'tab') trigger.focus({ preventScroll: true });
        },
      });
      panel.onkeydown = (keyEvent) => {
        if (keyEvent.key === 'Tab') menu.close('tab');
        if (keyEvent.key === 'Escape') {
          keyEvent.stopPropagation();
          keyEvent.preventDefault();
          menu.close('escape');
        }
      };
      this._menus.set(trigger, menu);
    }
    if (event.type === 'keydown') {
      menu.open();
      focusFirst();
    } else menu.toggle();
  }

  /**
   * Manual refresh (the card's refresh button): bypass both caches and re-read
   * the todos and loop state of every card, even when their revision did not change.
   */
  async refresh() {
    this._workflowRev = {};
    await this.load({ force: true });
  }

  /**
   * Resolve referenced todos against the chat's own workspace first, then other registered
   * workspaces according to the user's cross-workspace chat widget setting.
   */
  async load({ force = false } = {}) {
    const ids = Array.isArray(this.todoIds) ? this.todoIds.map((v) => String(v || '').trim()).filter(Boolean) : [];
    const seq = ++this._loadSeq;
    if (!ids.length) {
      this._resolverUrl = '';
      this._entries = [];
      this._loadError = false;
      return;
    }
    const url = todoResolverUrl(widgetScope(this.chatId), ids, this._revealed);
    if (this._resolverUrl !== url) {
      this._resolverUrl = url;
      this._entries = null;
    }
    const key = `todo:${this.chatId}:${url}`;
    const cached = widgetDataCache.peek(key);
    if (cached && this._entries === null) {
      this._entries = cached;
      this._loadError = false;
      this._syncOpenPlans();
      this._syncWorkflows();
      void this._syncIntegration();
    }
    if (!force && widgetDataCache.isFresh(key)) return;
    try {
      const rows = await readTodoRows(url, force);
      if (seq !== this._loadSeq) return;
      if (this._entries === null) {
        this._entries = rows;
        this._loadError = false;
      }
      // An invalidation during resolution must not promote old rows into the new detail cache.
      const current = widgetDataCache.peek(url) === rows && widgetDataCache.isFresh(url);
      const entries = current
        ? await widgetDataCache.read(key, () => this._readEntries(rows), { force })
        : (await this._readEntries(rows)).value;
      if (seq !== this._loadSeq) return;
      this._entries = entries;
      this._loadError = false;
      this._syncOpenPlans();
      this._syncWorkflows();
      void this._syncIntegration();
    } catch {
      if (seq !== this._loadSeq) return;
      this._loadError = true;
    }
  }

  /**
   * Resolver rows plus the detail of each displayed target.
   *
   * @param {Record<string, any>[]} rows
   * @returns {Promise<{ value: Record<string, any>[], partial: boolean }>}
   */
  async _readEntries(rows) {
    // The resolver omits scope proposals and approval history. Read only the displayed targets,
    // never locked references or the entire descendant tree.
    let partial = false;
    const entries = await Promise.all(rows.map(async (entry) => {
      if (entry.state !== 'found' || !entry.id) return entry;
      try {
        const detail = entry.workspaceFolder
          ? await getTodo(entry.id, entry.workspaceFolder, { explicitWorkspace: true, workspaceId: entry.workspaceId || undefined })
          : await getTodo(entry.id);
        if (detail?.item) return { ...entry, items: mergeTodoWidgetItems(entry.items, [detail.item]) };
      } catch {
        // Handled like an empty detail below.
      }
      // One slow detail read must not fail the whole card: show the resolver row (plus the detail
      // already on screen, while the todo is unchanged) and read again next time.
      partial = true;
      const shown = (this._entries || []).find((old) => old?.id === entry.id)?.items || [];
      const unchanged = shown.filter((old) => entry.items?.some((row) => row.id === old.id && row.updatedAt === old.updatedAt));
      return unchanged.length ? { ...entry, items: mergeTodoWidgetItems(entry.items, unchanged) } : entry;
    }));
    return { value: entries, partial };
  }

  /**
   * Find the resolved entry (and its workspace scope) that contains `id`.
   *
   * @param {string} id
   * @returns {Record<string, any> | null}
   */
  _findEntryForTodo(id) {
    if (!Array.isArray(this._entries) || !id) return null;
    for (const entry of this._entries) {
      if (entry?.state !== 'found' || !Array.isArray(entry.items)) continue;
      if (entry.id === id || entry.items.some((row) => String(row?.id || '') === id)) return entry;
    }
    return null;
  }

  /**
   * @param {import('./todoWidgetView.js').TodoWidgetAction} action
   * @param {string} id
   */
  async _onAction(action, id) {
    for (const menu of this._menus.values()) menu.close('select');
    if (action === 'reveal') {
      const ref = String(id || '').trim();
      if (ref) {
        const next = new Set(this._revealed);
        next.add(ref);
        this._revealed = next;
        void this.load();
      }
      return;
    }
    const entry = this._findEntryForTodo(id);
    if (action === 'open') {
      const targetFolder = String(entry?.workspaceFolder || '').trim();
      const targetFile = String(entry?.workspaceFile || entry?.workspaceId || '').trim();
      const targetId = String(entry?.workspaceId || '').trim();
      const targetName = String(entry?.workspaceName || '').trim();
      void import('../../../todo/cr-todo-preview-sheet.js').then((mod) => mod.openTodoPreviewSheet({
        todoId: id,
        items: Array.isArray(entry?.items) ? entry.items : [],
        workspaceFolder: targetFolder,
        workspaceId: targetId,
        workspaceFile: targetFile,
        workspaceName: targetName,
      }));
      return;
    }
    if (action === 'plan') {
      await this._togglePlan(id);
      return;
    }
    if (action === 'explain') {
      await this._toggleExplain(id);
      return;
    }
    if (action === 'planFormat') {
      const next = new Set(this._planSource);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      this._planSource = next;
      return;
    }
    if (action === 'smartMerge' || action === 'verifyIntegration') {
      const item = this._findEntryForTodo(id)?.items.find((row) => String(row?.id || '') === id);
      if (!item) return;
      try {
        const menu = await import('../../../todo/views/todoRowMenu.js');
        if (action === 'smartMerge') menu.openSmartMergePicker(item, []);
        else menu.openVerifyIntegrationPicker(item);
      } catch {
        this._errorById = { ...this._errorById, [id]: t('chatWidgets.todo.actionError') };
      }
      return;
    }
    if (action === 'openChat') {
      const activeItem = (entry?.items || []).find((row) => String(row?.id || '') === id);
      const chatId = String(this._feedbackById[id]?.chatId || activeItem?.activeStart?.chatId || '').trim();
      if (chatId) void this._openChat(chatId);
      return;
    }
    const card = buildTodoWidgetCard(entry?.items, id);
    if (!card.found || this._busyId) return;
    if (action === 'confirmIntegration') {
      await this._confirmIntegration(card);
      return;
    }
    if (action === 'continue') {
      const chatId = card.runChatId || String(this._workflowById[id]?.parentChatId || '').trim();
      if (chatId) void this._openChat(chatId);
      else void this._onAction('open', id);
      return;
    }
    if (action === 'buildPlan' || action === 'buildPlanHere' || action === 'reviewPlan' || action === 'moreRound' || action === 'run' || action === 'startHere') {
      if (needsUnapprovedStartConfirm(card, action)) {
        const confirmed = await crConfirm(t('chatWidgets.todo.startUnapprovedMessage'), {
          heading: t('chatWidgets.todo.startUnapprovedHeading'),
          confirmLabel: t('chatWidgets.todo.startUnapprovedConfirm'),
        });
        if (!confirmed) return;
      }
      await this._startWork(action, card);
      return;
    }
    if (action !== 'acceptScope' && action !== 'rejectScope' && action !== 'approve' && action !== 'approveAnyway' && action !== 'approveAndRun' && action !== 'ready' && action !== 'defer') return;
    const planEntry = this._planById[id];
    this._busyId = id;
    this._busyAction = action;
    this._errorById = { ...this._errorById, [id]: '' };
    const wsFolder = String(entry?.workspaceFolder || '').trim();
    const wsId = String(entry?.workspaceId || '').trim();
    const explicitWorkspace = Boolean(wsFolder);
    const scopeFields = explicitWorkspace
      ? { workspaceFolder: wsFolder, ...(wsId ? { workspaceId: wsId } : {}) }
      : {};
    /** @type {import('./todoWidgetActions.js').TodoPatch} */
    const patch = (todoId, payload) => patchTodo(todoId, { ...payload, ...scopeFields }, { itemOnly: true, explicitWorkspace });
    try {
      if (action === 'acceptScope' || action === 'rejectScope') {
        if (!card.scopeActions.includes(action)) return;
        const folder = wsFolder || getTodoWorkspaceFolder();
        const result = action === 'acceptScope'
          ? await acceptTodoScopeRequest(id, folder, { files: card.scopeRequest.files, expectedUpdatedAt: card.updatedAt })
          : await rejectTodoScopeRequest(id, folder, { expectedUpdatedAt: card.updatedAt });
        if (!result?.ok) {
          this._errorById = { ...this._errorById, [id]: String(result?.error || t('chatWidgets.todo.actionError')) };
        }
        await this.load();
        return;
      }
      if (action === 'approve' || action === 'approveAnyway' || action === 'approveAndRun') {
        // Same request as the Todo panel's approval banner (onPlanApprove); a human clicks it. The
        // revision is the one of the plan text on screen, so a newer plan fails the CAS check.
        const outcome = action === 'approveAndRun'
          ? await approveAndRunTodo({ card, entry: planEntry, patch, start: (approvedCard) => this._startWork('run', approvedCard) })
          : await approveTodoPlan({ card, entry: planEntry, patch });
        if (!outcome.ok || !('result' in outcome) || 'reason' in outcome) {
          // The displayed plan is not the current one: re-read it instead of approving unseen text.
          const reason = 'reason' in outcome ? outcome.reason : '';
          if (reason === 'changed') void this._loadPlan(id, true);
          else if (outcome.result) this._errorById = { ...this._errorById, [id]: String(outcome.result.error || t('chatWidgets.todo.actionError')) };
          return;
        }
        this._applyResult(outcome.result);
        this._setFeedback(id, { kind: 'approved' });
        this._record({ todoId: id, action: action === 'approveAnyway' ? 'approveAnyway' : 'approve', revision: card.updatedAt });
        return;
      }
      let result;
      if (action === 'ready') {
        result = await patchTodo(id, { status: 'ready', ...scopeFields }, { itemOnly: true, explicitWorkspace });
      } else {
        result = await deferTodo(id, { itemOnly: true, ...scopeFields, explicitWorkspace });
      }
      if (!result?.ok) {
        this._errorById = { ...this._errorById, [id]: String(result?.error || t('chatWidgets.todo.actionError')) };
      } else {
        this._applyResult(result);
      }
    } catch {
      this._errorById = { ...this._errorById, [id]: t('chatWidgets.todo.actionError') };
    } finally {
      this._busyId = '';
      this._busyAction = '';
    }
  }

  /**
   * Read the pending decision cards of every workspace that has a card waiting for integration.
   * A failed read leaves the card with its regular actions.
   */
  async _syncIntegration() {
    const seq = ++this._integrationSeq;
    /** @type {Map<string, string[]>} workspace folder to todo ids */
    const wanted = new Map();
    for (const entry of this._entries || []) {
      if (entry?.state !== 'found') continue;
      const card = buildTodoWidgetCard(entry.items, String(entry.id || ''));
      if (!needsIntegrationDecision(card)) continue;
      const folder = String(entry.workspaceFolder || '').trim() || getTodoWorkspaceFolder();
      wanted.set(folder, [...(wanted.get(folder) || []), String(entry.id)]);
    }
    /** @type {Record<string, import('./todoWidgetIntegration.js').TodoWidgetIntegrationConfirm>} */
    const next = {};
    await Promise.all([...wanted].map(async ([folder, ids]) => {
      try {
        const query = folder ? `?${new URLSearchParams({ workspaceFolder: folder })}` : '';
        const items = await widgetDataCache.read(`todo-integration:${folder}`, async () => {
          const response = await cretliApiFetch(`/api/decisions${query}`, { cache: 'no-store' });
          if (!response.ok) throw new WidgetReadError(`HTTP ${response.status}`, { status: response.status });
          return { value: (await response.json()).items || [] };
        });
        for (const id of ids) {
          const confirm = resolveIntegrationConfirm(items, id);
          if (confirm) next[id] = confirm;
        }
      } catch {
        // The Decisions panel still offers the card.
      }
    }));
    if (seq === this._integrationSeq) this._integrationById = next;
  }

  /** @param {import('./todoWidgetModel.js').TodoWidgetCard} card */
  async _confirmIntegration(card) {
    const id = card.id;
    const confirm = this._integrationById[id];
    if (!confirm) return;
    this._busyId = id;
    this._busyAction = 'confirmIntegration';
    this._errorById = { ...this._errorById, [id]: '' };
    try {
      const result = await sendIntegrationConfirm(confirm, cretliApiFetch);
      if (result.ok) {
        this._record({ todoId: id, action: 'confirmIntegration', revision: card.updatedAt });
      } else {
        const message = result.body?.code === 'DETAILS_REQUIRED'
          ? t('chatWidgets.todo.confirmNeedsDetails')
          : formatDecisionSendError(result.status, result.body, t);
        this._errorById = { ...this._errorById, [id]: message };
      }
      // A refused answer advances the card revision too: drop the cached card either way.
      widgetDataCache.delete(`todo-integration:${confirm.decision.workspaceFolder}`);
      // The shared coordinator drops the todo caches and re-reads every card on the page.
      window.dispatchEvent(new CustomEvent('cretli:todo-changed'));
    } catch {
      this._errorById = { ...this._errorById, [id]: t('chatWidgets.todo.actionError') };
    } finally {
      this._busyId = '';
      this._busyAction = '';
    }
  }

  /** @param {Record<string, any> | null | undefined} result */
  _applyResult(result) {
    const updates = Array.isArray(result?.affectedItems) && result.affectedItems.length
      ? result.affectedItems
      : (result?.item ? [result.item] : null);
    if (updates) refresh.applyItems(updates);
  }

  /**
   * @param {string} id
   * @param {import('./todoWidgetView.js').TodoWidgetFeedback} feedback
   */
  _setFeedback(id, feedback) {
    this._feedbackById = { ...this._feedbackById, [id]: feedback };
  }

  /**
   * One chat message per action, so the agent of this chat sees and answers the click.
   *
   * @param {{ todoId: string, action: string, targetChatId?: string, track?: string, revision?: string }} input
   */
  _record(input) {
    if (!this.chatId) return;
    const displayText = resolveTodoWidgetActionText(JSON.stringify(input));
    void recordTodoWidgetAction({ chatId: this.chatId, ...input, displayText }, {
      post: async (body) => {
        const response = await cretliApiFetch('/api/chat-widgets/todo-action', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        return response.json().catch(() => null);
      },
    });
  }

  /** @param {string} chatId */
  async _openChat(chatId) {
    try {
      const { openChatById } = await import('../../services/chatSelection.js');
      await openChatById(chatId);
    } catch {
      // Opening the chat is a convenience; the link text still names it.
    }
  }

  /**
   * Change the track of a root (or of a child that sets its own). A human UI may lower it; the
   * server refuses a lowering only for agent callers.
   *
   * @param {string} id
   * @param {string} track
   */
  async _onTrack(id, track) {
    const entry = this._findEntryForTodo(id);
    const card = buildTodoWidgetCard(entry?.items, id);
    if (!card.found || this._busyId || !track || track === card.track) return;
    const wsFolder = String(entry?.workspaceFolder || '').trim();
    const wsId = String(entry?.workspaceId || '').trim();
    const explicitWorkspace = Boolean(wsFolder);
    const scopeFields = explicitWorkspace ? { workspaceFolder: wsFolder, ...(wsId ? { workspaceId: wsId } : {}) } : {};
    this._busyId = id;
    this._busyAction = '';
    this._errorById = { ...this._errorById, [id]: '' };
    try {
      const result = await patchTodo(id, { preset: track, expectedUpdatedAt: card.updatedAt, ...scopeFields }, { itemOnly: true, explicitWorkspace });
      if (!result?.ok) {
        this._errorById = { ...this._errorById, [id]: String(result?.error || t('chatWidgets.todo.actionError')) };
        // The select already shows the new value: re-render it from the unchanged data.
        this.requestUpdate();
        return;
      }
      this._applyResult(result);
      this._setFeedback(id, { kind: 'track', track });
      this._record({ todoId: id, action: 'track', track, revision: card.updatedAt });
    } catch {
      this._errorById = { ...this._errorById, [id]: t('chatWidgets.todo.actionError') };
    } finally {
      this._busyId = '';
    }
  }

  /**
   * Hand the todo to an agent through the Todo panel's own start paths: a plan draft, the plan
   * review-and-refine chat (optionally lifting a round cap first), the orchestrator in a new chat,
   * or this chat (a `cretli-ref todo=` message, for execution or for the plan draft). The started chat is shown on the card and noted
   * in this chat.
   *
   * @param {'buildPlan' | 'buildPlanHere' | 'reviewPlan' | 'moreRound' | 'run' | 'startHere'} action
   * @param {import('./todoWidgetModel.js').TodoWidgetCard} card
   */
  async _startWork(action, card) {
    const id = card.id;
    this._errorById = { ...this._errorById, [id]: '' };
    const recordAction = action === 'startHere' ? 'run' : action === 'buildPlanHere' ? 'buildPlan' : action;
    const onStarted = (/** @type {{ chatId?: string, chatTitle?: string }} */ result) => {
      const chatId = String(result?.chatId || '');
      this._setFeedback(id, {
        kind: action === 'moreRound' ? 'roundResumed' : 'started',
        action,
        chatId,
        chatTitle: String(result?.chatTitle || ''),
        // Holds the start buttons back until the server moves the todo past this step.
        started: { chatId, ...todoWidgetStartSnapshot(card) },
      });
      this._record({ todoId: id, action: recordAction, targetChatId: chatId, revision: card.updatedAt });
      if (action === 'moreRound') {
        delete this._workflowRev[id];
        this._syncWorkflows();
      }
    };
    try {
      if (action === 'startHere' || action === 'buildPlanHere') {
        const [{ chats }, composer] = await Promise.all([
          import('../../state/chatRuntimeState.js'),
          import('../../services/chatComposer.js'),
        ]);
        const chat = chats.find((row) => row?.id === this.chatId);
        if (!chat) {
          this._errorById = { ...this._errorById, [id]: t('chatWidgets.todo.startHereNoChat') };
          return;
        }
        const blocked = composer.readTodoContinueBlock(chat, card.item);
        if (blocked) {
          this._errorById = { ...this._errorById, [id]: t('chatWidgets.todo.startHereBlocked', { title: blocked.title || blocked.chatId }) };
          return;
        }
        composer.continueTodoInActiveChat(chat, card.item, action === 'buildPlanHere' ? t('sendBar.todoPlanPrompt') : undefined);
        onStarted({ chatId: this.chatId });
        return;
      }
      const starts = await import('../../../todo/services/todoAgentStart.js');
      const entry = this._findEntryForTodo(id);
      const reviewOptions = {
        onStarting: () => {
          this._setFeedback(id, { kind: 'starting', action: /** @type {any} */ (recordAction) });
        },
        onStarted,
        onFailed: () => {
          // Drop the optimistic "starting" box; the status/dialog of the start path already said why.
          const { [id]: pending, ...rest } = this._feedbackById;
          if (pending?.kind === 'starting') this._feedbackById = rest;
          this._errorById = { ...this._errorById, [id]: t('chatWidgets.todo.actionError') };
        },
        sourceWorkspaceFolder: String(entry?.workspaceFolder || '').trim(),
        sourceWorkspaceFile: String(entry?.workspaceFile || entry?.workspaceId || '').trim(),
      };
      if (action === 'buildPlan') await starts.openTodoPlanPicker(card.item, { ...reviewOptions });
      else if (action === 'reviewPlan') starts.openTodoRefinePicker(card.item, reviewOptions);
      else if (action === 'moreRound') starts.openTodoRefinePicker(card.item, { ...reviewOptions, resumeRounds: true });
      else await starts.openTodoFullPicker(card.item, { ...reviewOptions });
    } catch {
      this._errorById = { ...this._errorById, [id]: t('chatWidgets.todo.actionError') };
    }
  }

  /**
   * Read the loop state (round cap) of every referenced card with an own draft plan; a card is
   * re-read only after its revision changed.
   */
  _syncWorkflows() {
    if (!Array.isArray(this._entries)) return;
    for (const entry of this._entries) {
      if (entry?.state !== 'found') continue;
      const card = buildTodoWidgetCard(entry.items, String(entry.id || ''));
      if (!card.found || card.plan !== 'draft') continue;
      if (this._workflowRev[card.id] === card.updatedAt) continue;
      this._workflowRev[card.id] = card.updatedAt;
      void this._loadWorkflow(card.id, entry);
    }
  }

  /**
   * @param {string} id
   * @param {Record<string, any>} entry
   */
  async _loadWorkflow(id, entry) {
    const params = new URLSearchParams();
    const folder = String(entry?.workspaceFolder || '').trim() || getTodoWorkspaceFolder();
    if (folder) params.set('workspaceFolder', folder);
    try {
      const response = await cretliApiFetch(`/api/todos/${encodeURIComponent(id)}/workflow-state?${params.toString()}`, { cache: 'no-store' });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data?.ok) return;
      this._workflowById = { ...this._workflowById, [id]: data.workflow || null };
    } catch {
      // Without the loop state the card shows the regular next step.
    }
  }

  /** @param {string} id */
  async _toggleExplain(id) {
    const existing = this._explainById[id];
    if (existing?.open && !existing.error && existing.ai?.status !== 'error') {
      this._explainById = { ...this._explainById, [id]: { ...existing, open: false } };
      return;
    }
    this._explainById = { ...this._explainById, [id]: { open: true, loading: true, error: false, ai: null } };
    const entry = this._findEntryForTodo(id);
    const wsFolder = String(entry?.workspaceFolder || '').trim();
    const wsId = String(entry?.workspaceId || '').trim();
    const body = wsFolder
      ? { lang: getCurrentLang(), workspaceFolder: wsFolder, ...(wsId ? { workspaceId: wsId } : {}) }
      : scopeTodoPayload({ lang: getCurrentLang() });
    try {
      const response = await cretliApiFetch(
        `/api/todos/${encodeURIComponent(id)}/explain`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
      );
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.ok) {
        this._explainById = { ...this._explainById, [id]: { open: true, loading: false, error: true, ai: null } };
        return;
      }
      this._explainById = { ...this._explainById, [id]: { open: true, loading: false, error: false, ai: payload.ai || null } };
    } catch {
      this._explainById = { ...this._explainById, [id]: { open: true, loading: false, error: true, ai: null } };
    }
  }

  /** @param {string} id */
  async _togglePlan(id) {
    if (this._planById[id]) {
      const { [id]: _closed, ...rest } = this._planById;
      this._planById = rest;
      this._planSeq[id] = (this._planSeq[id] || 0) + 1;
      return;
    }
    await this._loadPlan(id, false);
  }

  /**
   * Read the full plan text and remember both revisions: the detail's `updatedAt` (sent as the
   * approval CAS) and the list revision the card showed when the read started.
   *
   * @param {string} id
   * @param {boolean} changed the plan was already open and changed underneath
   */
  async _loadPlan(id, changed) {
    const entry = this._findEntryForTodo(id);
    const card = buildTodoWidgetCard(entry?.items, id);
    const listUpdatedAt = card.found ? card.updatedAt : '';
    const token = (this._planSeq[id] || 0) + 1;
    this._planSeq[id] = token;
    this._planById = { ...this._planById, [id]: { loading: true, listUpdatedAt, changed } };
    const wsFolder = String(entry?.workspaceFolder || '').trim();
    const wsId = String(entry?.workspaceId || '').trim();
    try {
      // The lean list only carries a plan preview; the full plan comes from the detail read.
      const data = wsFolder
        ? await getTodo(id, wsFolder, { explicitWorkspace: true, workspaceId: wsId || undefined })
        : await getTodo(id);
      if (this._planSeq[id] !== token || !this._planById[id]) return;
      if (!data?.item) throw new Error('todo_detail_unavailable');
      const markdown = typeof data.item.plan?.markdown === 'string' ? data.item.plan.markdown : '';
      const updatedAt = typeof data.item.updatedAt === 'string' ? data.item.updatedAt : '';
      this._planById = { ...this._planById, [id]: { markdown, updatedAt, listUpdatedAt, changed } };
      // markdown-it loads lazily; until it arrives the view shows escaped text, so render again once it is ready.
      void preloadMarkdown().then(() => this.requestUpdate()).catch(() => {});
    } catch {
      if (this._planSeq[id] === token && this._planById[id]) this._planById = { ...this._planById, [id]: { error: true, listUpdatedAt, changed } };
    }
  }

  /** After a list refresh: re-read open plans whose todo changed, close plans that disappeared. */
  _syncOpenPlans() {
    for (const id of Object.keys(this._planById)) {
      const entry = this._findEntryForTodo(id);
      const card = buildTodoWidgetCard(entry?.items, id);
      if (!card.found || !card.hasOwnPlan) {
        const { [id]: _gone, ...rest } = this._planById;
        this._planById = rest;
        this._planSeq[id] = (this._planSeq[id] || 0) + 1;
        continue;
      }
      if (isTodoPlanEntryStale(card, this._planById[id])) void this._loadPlan(id, true);
    }
  }

  /** @param {string} key */
  _toggleNode(key) {
    const next = new Set(this._expanded);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    this._expanded = next;
  }

  render() {
    return renderTodoWidgetBody({
      entries: this._entries,
      loadError: this._loadError,
      todoIds: Array.isArray(this.todoIds) ? this.todoIds : [],
      mode: this.mode,
      ctx: {
        busyId: this._busyId,
        busyAction: this._busyAction,
        errorById: this._errorById,
        planById: this._planById,
        explainById: this._explainById,
        planSource: this._planSource,
        workflowById: this._workflowById,
        feedbackById: this._feedbackById,
        integrationById: this._integrationById,
        onTrack: (/** @type {string} */ id, /** @type {string} */ track) => { void this._onTrack(id, track); },
        activeWorkspaceFolder: getTodoWorkspaceFolder(),
        onAction: (/** @type {any} */ action, /** @type {string} */ id) => { void this._onAction(action, id); },
        onMore: (event) => this._toggleMenu(event),
        expanded: this._expanded,
        onToggle: (/** @type {string} */ key) => this._toggleNode(key),
      },
    });
  }
}

if (!customElements.get('cr-todo-widget')) customElements.define('cr-todo-widget', CrTodoWidget);
