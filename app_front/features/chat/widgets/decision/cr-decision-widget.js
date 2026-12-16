import { LitElement, css, html, nothing } from 'lit';
import { t } from '../../../../i18n/index.js';
import { cretliApiFetch } from '../../../../lib/cretliApiRequest.js';
import '../../../../components/ui/cr-bar-button.js';
import { getTodoWorkspaceFolder, todoWorkspaceMatches } from '../../../todo/todoWorkspaceScope.js';
import { CHAT_WIDGET_PREFS_EVENT } from '../../chatSettingsPrefs.js';
import { DecisionCardHostMixin, decisionCardStyles } from '../../../decisions/decisionCardHost.js';
import { decisionWidgetState } from '../../../../../lib/chat-widgets/types/decision.js';
import { resolveDecisionWidgetView } from './decisionWidgetModel.js';
import { decisionOutcomeView } from '../../../decisions/decisionOptionsModel.js';
import { decisionResolverUrl, widgetScope } from '../widgetRead.js';
import { onWidgetResync } from '../widgetResync.js';
import { WidgetReadError, isTransientWidgetError, retryWidgetRead, widgetDataCache } from '../widgetDataCache.js';

/** `decisionsChanged` frames come in bursts (claim, decide, continuation); one re-read per burst. */
const CHANGE_DEBOUNCE_MS = 150;

/**
 * Live `decision` chat widget: one decision card inline in the chat. The card, its options, details
 * and the resolve request are the shared decision card host used by the Decisions panel, so an
 * answer here is the same human `POST /api/decisions/:id` (with the same undo window). It re-reads
 * the card on `cr-decisions-changed` (the `decisionsChanged` frame); there is no polling. Once the
 * card is settled it asks the host to reload the instance, which the server then moves to `done`.
 */
export class CrDecisionWidget extends DecisionCardHostMixin(LitElement) {
  /** @type {import('lit').PropertyDeclarations} */
  static properties = {
    decisionId: { type: String, attribute: 'decision-id' },
    widgetId: { type: String, attribute: 'widget-id' },
    chatId: { type: String, attribute: 'chat-id' },
    instanceState: { type: String, attribute: 'instance-state' },
    decision: { state: true },
    loadError: { state: true },
    _workspaceMeta: { state: true },
    _revealed: { state: true },
  };

  static styles = [decisionCardStyles, css`
    :host { display: block; min-width: 0; color: var(--cr-text); font-size: var(--cr-font-size-md, 0.85rem); }
    /* The chat widget host already draws the frame; a second border/background here reads as a double box. */
    .card { margin-bottom: 0; padding: 0; border: 0; border-radius: 0; background: transparent; }
    h3 { margin: 0 0 var(--cr-space-2); font-size: var(--cr-font-size-md, 0.95rem); overflow-wrap: anywhere; }
    .notice { color: var(--cr-text-muted); margin-top: var(--cr-space-2); }
    .error { color: var(--cr-error); }
    .done { color: var(--cr-success); margin-top: var(--cr-space-2); }
    .muted { color: var(--cr-text-muted); }
    .ws-bar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--cr-space-2); margin-bottom: var(--cr-space-2); }
    .chip { display: inline-block; padding: 0 var(--cr-space-2); border: 1px solid var(--cr-border-strong); border-radius: var(--cr-radius-lg); color: var(--cr-text-muted); white-space: nowrap; }
    .chip.workspace { color: var(--cr-accent); border-color: var(--cr-accent); }
    .locked { display: flex; flex-direction: column; gap: var(--cr-space-2); }
    .locked .head { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--cr-space-2); }
  `];

  constructor() {
    super();
    this.decisionId = '';
    this.widgetId = '';
    this.chatId = '';
    this.instanceState = 'live';
    /** @type {Record<string, any> | null} */
    this.decision = null;
    this.loadError = '';
    /** @type {{ workspaceName: string, workspaceFolder: string, crossWorkspace: boolean } | null} */
    this._workspaceMeta = null;
    this._revealed = false;
    this._loadSeq = 0;
    this._settledNotified = false;
    /** @type {any} */
    this._changeTimer = null;
    this._onChanged = () => {
      if (this._changeTimer) clearTimeout(this._changeTimer);
      this._changeTimer = setTimeout(() => { this._changeTimer = null; void this.load(); }, CHANGE_DEBOUNCE_MS);
    };
    this._onPrefs = () => { void this.load(); };
  }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('cr-decisions-changed', this._onChanged);
    this._stopResync = onWidgetResync(this._onChanged);
    window.addEventListener(CHAT_WIDGET_PREFS_EVENT, this._onPrefs);
    void this.load();
  }

  disconnectedCallback() {
    window.removeEventListener('cr-decisions-changed', this._onChanged);
    this._stopResync?.();
    this._stopResync = null;
    window.removeEventListener(CHAT_WIDGET_PREFS_EVENT, this._onPrefs);
    if (this._changeTimer) clearTimeout(this._changeTimer);
    this._changeTimer = null;
    super.disconnectedCallback();
  }

  /**
   * Resolve the decision card against the chat's own workspace first, falling back to other
   * registered workspaces according to the user's cross-workspace chat widget setting.
   */
  /** A settled chat widget shows the card for reference: no answer, swipe or undo from here. */
  get readonly() {
    return Boolean(this.instanceState) && this.instanceState !== 'live';
  }

  /** Manual refresh (the card's refresh button). */
  refresh() {
    return this.load({ force: true });
  }

  async load({ force = false } = {}) {
    if (!this.decisionId) { this.loadError = 'not_found'; return; }
    const seq = ++this._loadSeq;
    const url = decisionResolverUrl(widgetScope(this.chatId), this.decisionId, this._revealed);
    const cached = widgetDataCache.peek(url);
    if (cached && !this.decision) this._applyResolved(cached);
    if (!force && widgetDataCache.isFresh(url)) return;
    try {
      const body = await widgetDataCache.read(url, () => retryWidgetRead(async (signal) => {
        const response = await cretliApiFetch(url, { cache: 'no-store', signal });
        if (response.status === 404) return { value: { state: 'not_found' } };
        if (!response.ok) throw new WidgetReadError(`HTTP ${response.status}`, { status: response.status });
        return { value: await response.json() };
      }), { force });
      if (seq !== this._loadSeq) return;
      this._applyResolved(body);
    } catch (error) {
      if (seq !== this._loadSeq) return;
      // A slow or unreachable server must not replace a painted card with an error.
      if (this.decision && isTransientWidgetError(error)) return;
      widgetDataCache.delete(url);
      this.decision = null;
      this.loadError = 'load_failed';
    }
  }

  /** @param {Record<string, any>} body resolver answer */
  _applyResolved(body) {
    if (body?.state === 'cross_workspace_locked') {
      this.decision = null;
      this._workspaceMeta = {
        workspaceName: String(body.workspaceName || ''),
        workspaceFolder: String(body.workspaceFolder || ''),
        crossWorkspace: true,
      };
      this.loadError = 'cross_workspace_locked';
      return;
    }
    if (body?.state !== 'found' || !body.decision) {
      this.decision = null;
      this._workspaceMeta = null;
      this.loadError = 'not_found';
      return;
    }
    this.decision = body.decision;
    this.autonomy = body.autonomy || null;
    this._workspaceMeta = {
      workspaceName: String(body.workspaceName || ''),
      workspaceFolder: String(body.workspaceFolder || ''),
      crossWorkspace: body.crossWorkspace === true,
    };
    this.loadError = '';
    this._notifyIfSettled();
  }

  _reveal() {
    this._revealed = true;
    void this.load();
  }

  onDecisionResolved(card, decision) {
    this.decision = { ...card, ...(decision || {}) };
    this._notifyIfSettled();
  }

  onDecisionStale() {
    void this.load();
  }

  /** A settled card while the instance is still live: the host re-reads it and the server settles it. */
  _notifyIfSettled() {
    if (this._settledNotified || this.instanceState !== 'live' || decisionWidgetState(this.decision) === 'live') return;
    if (!this.widgetId || !this.chatId) return;
    this._settledNotified = true;
    window.dispatchEvent(new CustomEvent('cr-chat-widget-changed', { detail: { widgetId: this.widgetId, chatId: this.chatId } }));
  }

  render() {
    const view = resolveDecisionWidgetView(this.decision, this.loadError, this._workspaceMeta || undefined);
    if (!('state' in view)) {
      if (view.kind === 'locked') {
        const ws = view.workspaceName;
        return html`<div class="locked" data-decision-state="cross-workspace-locked" data-workspace-name=${ws}>
          <div class="head">
            <strong>${t('chatWidgets.crossWorkspace.lockedTitle', { workspace: ws })}</strong>
            <span class="chip workspace" data-workspace-badge=${ws}>${t('chatWidgets.workspaceBadge', { workspace: ws })}</span>
          </div>
          <div class="muted">${t('chatWidgets.crossWorkspace.decisionLockedHint', { id: this.decisionId, workspace: ws })}</div>
          <div><cr-bar-button data-action="reveal" variant="primary" @click=${() => this._reveal()}>${t('chatWidgets.crossWorkspace.showFromWorkspace', { workspace: ws })}</cr-bar-button></div>
        </div>`;
      }
      if (view.kind === 'missing') {
        return html`<div data-decision-state="missing"><strong>${t('chatWidgets.decision.notFound')}</strong><div class="muted">${t('chatWidgets.decision.notFoundHint', { id: this.decisionId })}</div></div>`;
      }
      if (view.kind === 'error') return html`<div class="error" role="alert">${t('chatWidgets.decision.loadError')}</div>`;
      return html`<div class="muted">${t('chatWidgets.loading')}</div>`;
    }
    const meta = this._workspaceMeta;
    const showWorkspace = Boolean(
      meta?.workspaceName
      && (meta.crossWorkspace || (meta.workspaceFolder && getTodoWorkspaceFolder() && !todoWorkspaceMatches(meta.workspaceFolder))),
    );
    // A decided card draws its own done line (chosen answer and who resolved it) through the shared
    // options component; the widget adds a line only for a card that closed without an answer.
    const hasOutcome = Boolean(decisionOutcomeView(this.decision));
    return html`<div data-decision-state=${view.state} ?data-cross-workspace=${Boolean(meta?.crossWorkspace)}>
      ${showWorkspace ? html`<div class="ws-bar"><span class="chip workspace" data-workspace-badge=${meta.workspaceName}>${t('chatWidgets.workspaceBadge', { workspace: meta.workspaceName })}</span></div>` : nothing}
      ${this.renderCard(/** @type {Record<string, any>} */ (this.decision))}
      ${view.state !== 'live' && !hasOutcome ? html`<div class="done" role="status" data-decision-done>${t(view.labelKey, { answer: view.answer })}</div>` : nothing}
      ${this.notice && !(hasOutcome && this.noticeTone === 'success') ? html`<div class="notice" role="status">${this.notice}</div>` : nothing}
    </div>`;
  }
}

if (!customElements.get('cr-decision-widget')) customElements.define('cr-decision-widget', CrDecisionWidget);
