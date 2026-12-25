/**
 * Shared decision card: rendering, details/journey, drafts, gestures and the one resolve path
 * (`POST /api/decisions/:id` through the undo queue). Used by the Decisions panel
 * (cr-decision-stack) and the `decision` chat widget, so both show the same options and resolve a
 * card the same way. A host element mixes it in and keeps only its own list handling, through the
 * `onDecisionResolved` / `onDecisionStale` hooks.
 */
import { projectTodoPicker } from './projectTodoPicker.js';
import { css, html } from 'lit';
import '../../components/ui/cr-bar-button.js';
import '../../components/ui/cr-bar-textarea.js';
import '../../components/ui/cr-countdown-bar.js';
import { getCurrentLang, t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { DISMISS_OPTION_ID, bindDecisionFlush, canAbandonQuestion, canSwipe, createDecisionQueue, decisionOriginChatId, decisionProjectLabel, directionForPointer, formatDecisionSendError, formatDecisionTimestamp, swipeOption } from './decisionLogic.js';
import { decisionEvidenceStyles, renderEvidence } from './decisionEvidence.js';
import { extractDeckMedia, summarySections } from './decisionDeckModel.js';
import { decisionOptionStyles, renderDecisionOptions, renderDecisionOutcome } from './decisionOptions.js';
import { MULTI_OPTION_ID, multiOptionLabels } from './decisionOptionsModel.js';
import { decisionExplainStyles, renderDecisionExplanation, renderExplainButton } from './decisionExplain.js';
import { decisionProjectStyles, renderDecisionProject } from './decisionProject.js';
import { setDecisionAnswered } from './pendingDecisionChats.js';
import { deliverDecisionAnswer, deliveringDecisionIds, isDecisionAnswerDeferred, onDecisionAnswerDelivery } from './decisionAnswerDelivery.js';
import { addQueuedAnswer, answerQueueOf, onQueuedAnswersChange, queuedAnswerEntries, removeQueuedAnswer } from './decisionQueuedAnswers.js';
import { showDecisionToast } from './decisionToast.js';
import { decisionContextStyles, isInDecisionContext, renderDecisionContext } from '../chat/widgets/decision/decisionContextView.js';

export const LAST_ANSWERED_DECISION_KEY = 'cretli-last-answered-decision';

/** Styles of one card, its options and details; hosts add their own layout around it. */
export const decisionCardStyles = [decisionOptionStyles, decisionEvidenceStyles, ...decisionExplainStyles, decisionProjectStyles, decisionContextStyles, css`
  /* One type scale for the whole card: body md, title lg, secondary lines sm, chips xs. */
  .card { font-size:var(--cr-font-size-md); line-height:1.45; }
  .card h3 { margin:0 0 var(--cr-space-2); font-size:var(--cr-font-size-lg); font-weight:600; line-height:1.3; color:var(--cr-text-strong, var(--cr-text)); overflow-wrap:anywhere; }
  .card h4 { margin:var(--cr-space-3) 0 var(--cr-space-2); font-size:var(--cr-font-size-sm); font-weight:600; }
  .card p { margin:0 0 var(--cr-space-2); }
  .card, .details { background:var(--cr-surface); border:1px solid var(--cr-border-strong); border-radius:var(--cr-radius-lg); padding:var(--cr-space-4); margin-bottom:var(--cr-space-3); }
  .card { touch-action:pan-y; cursor:pointer; }
  .gesture-handle { touch-action:none; user-select:none; border:1px dashed var(--cr-border-strong); border-radius:var(--cr-radius-sm); padding:var(--cr-space-2); margin-bottom:var(--cr-space-3); color:var(--cr-text-muted); text-align:center; font-size:var(--cr-font-size-sm); }
  .card:focus-visible, button:focus-visible { outline:2px solid var(--cr-accent); outline-offset:2px; }
  .summary { color:var(--cr-text-muted); white-space:pre-wrap; overflow-wrap:anywhere; }
  .summary-sections { display:flex; flex-direction:column; gap:var(--cr-space-2); margin:0 0 var(--cr-space-2); }
  .summary-section-label { display:block; margin-bottom:0.1rem; font-size:var(--cr-font-size-xs); font-weight:600; text-transform:uppercase; letter-spacing:0.04em; color:var(--cr-text-muted); }
  .summary-section.risk .summary-section-label { color:var(--cr-warn); }
  .summary-section p { margin:0; color:var(--cr-text); white-space:pre-wrap; overflow-wrap:anywhere; }
  .question { color:var(--cr-text); }
  .recommendation { display:flex; flex-direction:column; gap:var(--cr-space-1); margin:var(--cr-space-2) 0; padding:var(--cr-space-2) var(--cr-space-3); border-radius:var(--cr-radius-sm); background:var(--cr-bg); font-size:var(--cr-font-size-sm); color:var(--cr-text); }
  .recommendation-label { align-self: flex-start; }
  .actions { margin-top:var(--cr-space-3); }
  .actions, .row { display:flex; flex-wrap:wrap; gap:var(--cr-space-2); align-items:center; }
  button { font-size:var(--cr-font-size-sm); min-height:var(--cr-control-height); border:1px solid var(--cr-border-strong); border-radius:var(--cr-radius-sm); color:var(--cr-text); background:var(--cr-bg); padding:var(--cr-space-2) var(--cr-space-3); cursor:pointer; font:inherit; }
  button.primary { background:var(--cr-primary); color:var(--cr-text); }
  .meta { font-size:var(--cr-font-size-sm); color:var(--cr-text-muted); }
  .card-meta-bar { display:flex; flex-wrap:wrap; align-items:center; gap:var(--cr-space-2); margin:0 0 var(--cr-space-2); font-size:var(--cr-font-size-xs); color:var(--cr-text-muted); }
  .card-kind { display:inline-flex; align-items:center; padding:0.1rem 0.45rem; border-radius:999px; background:var(--cr-bg); border:1px solid var(--cr-border-strong); color:var(--cr-text); font-weight:600; line-height:1.35; }
  .card-time { color:var(--cr-text-muted); white-space:nowrap; }
  .card-project { display:inline-flex; align-items:center; gap:var(--cr-space-1); max-width:100%; color:var(--cr-text-muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .card-todos { font-size:var(--cr-font-size-sm); color:var(--cr-text-muted); overflow-wrap:anywhere; }
  .card-chat-link { margin-inline-start:auto; color:var(--cr-accent); text-decoration:none; white-space:nowrap; }
  .card-chat-link:hover { text-decoration:underline; }
  .card-id { margin-inline-start:auto; font-family:var(--cr-font-mono); font-size:var(--cr-font-size-xs); color:var(--cr-text-muted); user-select:all; }
  .details { margin-top:var(--cr-space-3); background:var(--cr-bg); }
  .card a { color:var(--cr-accent); text-decoration:none; }
  .card a:hover { text-decoration:underline; }
  .details-head { display:flex; align-items:center; justify-content:space-between; gap:var(--cr-space-2); margin:0 0 var(--cr-space-2); }
  .details-head h4 { margin:0; }
  .details .section-title, .card h4.section-title { margin:var(--cr-space-3) 0 var(--cr-space-2); font-size:var(--cr-font-size-xs); font-weight:600; text-transform:uppercase; letter-spacing:0.04em; color:var(--cr-text-muted); }
  .details-source { font-size:var(--cr-font-size-sm); color:var(--cr-text-muted); }
  .details-source code { font-family:var(--cr-font-mono); font-size:var(--cr-font-size-xs); color:var(--cr-text); }
  .ref-list { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:var(--cr-space-1); }
  .ref-row { display:flex; align-items:baseline; gap:var(--cr-space-2); min-width:0; font-size:var(--cr-font-size-sm); }
  .ref-kind { flex:0 0 auto; padding:0 0.4rem; border:1px solid var(--cr-border-strong); border-radius:999px; font-size:var(--cr-font-size-xs); color:var(--cr-text-muted); line-height:1.5; }
  .ref-value { min-width:0; overflow-wrap:anywhere; }
  .ref-value.mono { font-family:var(--cr-font-mono); font-size:var(--cr-font-size-xs); }
  .journey-actions { display:flex; flex-wrap:wrap; gap:var(--cr-space-2); align-items:center; }
  .card-screenshots { display:grid; grid-template-columns:repeat(auto-fit, minmax(min(100%, 11rem), 1fr)); gap:var(--cr-space-2); margin:var(--cr-space-2) 0; }
  .card-screenshot { display:flex; flex-direction:column; gap:var(--cr-space-1); padding:var(--cr-space-1); border:1px solid var(--cr-border-strong); border-radius:var(--cr-radius-sm); background:var(--cr-bg); text-decoration:none; color:var(--cr-text); }
  .card-screenshot:hover { border-color:var(--cr-accent); }
  .card-screenshot img { width:100%; max-height:11rem; object-fit:contain; border-radius:var(--cr-radius-sm); background:var(--cr-surface-inset); }
  .card-screenshot-meta { font-size:var(--cr-font-size-xs); color:var(--cr-text-muted); overflow-wrap:anywhere; }
  .journey-event { font-size:var(--cr-font-size-sm); border-inline-start:2px solid var(--cr-border-strong); padding-inline-start:var(--cr-space-3); margin:var(--cr-space-2) 0; overflow-wrap:anywhere; }
  cr-bar-textarea { display:block; }
`];

/**
 * @template {new (...args: any[]) => import('lit').LitElement} T
 * @param {T} Base
 */
export function DecisionCardHostMixin(Base) {
  class DecisionCardHost extends Base {
    /** @type {import('lit').PropertyDeclarations} */
    static properties = { detailId: { state: true }, notice: { state: true }, noticeTone: { state: true }, pending: { state: true }, sending: { state: true }, autonomy: { state: true } };

    /** @param {any[]} args */
    constructor(...args) {
      super(...args);
      /** @type {string} id of the card whose details are open */
      this.detailId = '';
      /** @type {string} */
      this.notice = '';
      /** @type {'info' | 'success' | 'error'} */
      this.noticeTone = 'info';
      /** @type {Record<string, any> | null} */
      this.lastFailedCard = null;
      /** @type {any} */
      this._noticeTimer = null;
      /** @type {Map<string, any>} answers waiting in the undo window, also those picked in another view */
      this.pending = new Map();
      /**
       * Answers whose undo window closed and whose POST is in flight. The card shows a "sending" line
       * instead of its options, so it never offers the choice again between the countdown and the reply.
       * @type {Set<string>}
       */
      this.sending = new Set();
      /**
       * Cards the server accepted an answer for, by id → accept time. A list refresh that started before
       * the answer landed can still return them as pending; hosts hide such stale copies for a while.
       * @type {Map<string, number>}
       */
      this.settledIds = new Map();
      /** @type {any} */
      this.autonomy = null;
      /** @type {Record<string, any> | null | undefined} */
      this.relatedDecision = undefined;
      /** @type {Record<string, any> | null | undefined} */
      this.lastAnswered = undefined;
      /** @type {string} */
      this.lastAnsweredId = '';
      /** @type {Record<string, any> | undefined} */
      this.journey = undefined;
      /** @type {Set<string> | undefined} */
      this.retrying = undefined;
      /** @type {Set<string> | undefined} card ids with an effects retry request in flight */
      this.retryingEffects = undefined;
      /** @type {Map<string, string[]>} ticked options of multiple-choice cards, by card id */
      this.multiPicks = new Map();
      /** @type {Record<string, { loading?: boolean, error?: boolean, data?: any }>} "Explain" results per card id */
      this.explanations = {};
      /** @type {any} */
      this.pointerStart = null;
      this.queue = createDecisionQueue((entry, keepalive) => this.sendDecision(entry, keepalive));
      /** @type {(() => void) | undefined} */
      this.unbindFlush = undefined;
      /** @type {(() => void) | undefined} */
      this.unbindDelivery = undefined;
      /** @type {(() => void) | undefined} */
      this.unbindQueued = undefined;
      /** Set by a host that hides its card right after the answer; results are then shown as toasts. */
      this.answersInBackground = false;
      this.onLanguage = () => this.requestUpdate();
    }

    connectedCallback() {
      super.connectedCallback();
      /** @type {any} */
      const self = this;
      self.unbindFlush = bindDecisionFlush(self.queue, window, document);
      // The answer of a card can still be on its way from another view or from before a reload.
      self.sending = new Set([...self.sending, ...deliveringDecisionIds()]);
      self.unbindDelivery = onDecisionAnswerDelivery(({ id, phase, ok, decision }) => {
        if (phase === 'started') self.sending = new Set([...self.sending, id]);
        else if (phase === 'settled') {
          if (ok) self.settledIds.set(id, Date.now());
          const next = new Set(self.sending);
          next.delete(id);
          self.sending = next;
          self.onAnswerSettled(id, decision);
        }
        self.requestUpdate();
      });
      self.pending = queuedAnswerEntries();
      self.unbindQueued = onQueuedAnswersChange(() => { self.pending = queuedAnswerEntries(); });
      window.addEventListener('cr-lang-changed', self.onLanguage);
    }

    disconnectedCallback() {
      /** @type {any} */
      const self = this;
      if (self._noticeTimer) { clearTimeout(self._noticeTimer); self._noticeTimer = null; }
      self.queue.flush();
      self.unbindFlush?.();
      self.unbindDelivery?.();
      self.unbindQueued?.();
      window.removeEventListener('cr-lang-changed', self.onLanguage);
      super.disconnectedCallback();
    }

    /**
     * Shows a status banner with an optional auto-hide timeout (used for transient confirmations).
     *
     * @param {string} message
     * @param {'info' | 'success' | 'error'} [tone]
     * @param {number} [autoHideMs]
     */
    showNotice(message, tone = 'info', autoHideMs = 0) {
      /** @type {any} */
      const self = this;
      if (self._noticeTimer) { clearTimeout(self._noticeTimer); self._noticeTimer = null; }
      self.notice = message;
      self.noticeTone = tone;
      if (message && autoHideMs > 0) {
        self._noticeTimer = setTimeout(() => {
          self._noticeTimer = null;
          if (self.notice === message) self.notice = '';
        }, autoHideMs);
      }
    }

    /** True when this card is no longer on the screen, so its messages have to appear elsewhere. */
    isOffScreen() {
      /** @type {any} */
      const self = this;
      return self.answersInBackground === true || self.isConnected === false;
    }

    /** Result of an answer: in the card, or as a toast when the card is gone. */
    showAnswerNotice(message, tone, autoHideMs = 0) {
      if (!this.isOffScreen()) { this.showNotice(message, tone, autoHideMs); return; }
      showDecisionToast(message, tone);
      // The refresh request of a removed card reaches no panel.
      window.dispatchEvent(new CustomEvent('cr-decisions-changed'));
    }

    clearNotice() {
      this.lastFailedCard = null;
      this.showNotice('', 'info', 0);
    }

    /** Archives a pending card at once (no undo window): it is obsolete or its answer cannot be applied. */
    dismissDecision(card) {
      return card?.id ? this.sendDecision({ card, optionId: DISMISS_OPTION_ID }, false) : Promise.resolve();
    }

    /** Host hook: an answer was picked and its undo window opened. */
    onAnswerQueued(_card, _entry) {}
    /**
     * Host hook: an answer from any view of this page got its definite reply. Without `decision` the
     * answer was refused, or the reply did not carry the card.
     */
    onAnswerSettled(_id, _decision) {}
    /** Host hook: the server accepted the answer; `decision` is the updated card. */
    onDecisionResolved(_card, _decision) {}
    /** Host hook: the card changed meanwhile (409) and was not resolved. */
    onDecisionStale(_card) {}

    requestDecisionsRefresh() {
      this.dispatchEvent(new CustomEvent('cr-decisions-refresh', { bubbles: true, composed: true }));
    }

    draftKey(card) { return `cretli-decision-draft:${card.id}`; }
    readDraft(card) { try { return localStorage.getItem(this.draftKey(card)) || ''; } catch { return ''; } }
    saveDraft(card, value) {
      try { value ? localStorage.setItem(this.draftKey(card), value) : localStorage.removeItem(this.draftKey(card)); } catch { /* Storage may be unavailable in private browsing. */ }
    }
    async loadJourney(card) {
      /** @type {any} */
      const self = this;
      self.journeyLoading = self.journeyLoading || new Set();
      if (self.journeyLoading.has(card.id)) return;
      self.journeyLoading.add(card.id);
      const prior = self.journey?.[card.id] || { events: [], cursor: '' };
      self.journey = { ...(self.journey || {}), [card.id]: { ...prior, loading: true, error: false } };
      self.requestUpdate();
      try {
        const query = new URLSearchParams({ limit: '50' });
        if (prior.cursor) query.set('cursor', prior.cursor);
        if (card.workspaceFolder) query.set('workspaceFolder', String(card.workspaceFolder));
        const response = await cretliApiFetch(`/api/decisions/${encodeURIComponent(card.id)}/events?${query}`, { cache: 'no-store' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body = await response.json();
        self.journey = { ...self.journey, [card.id]: { loading: false, error: false, events: [...prior.events, ...(body.items || [])], cursor: body.nextCursor || '' } };
      } catch { self.journey = { ...self.journey, [card.id]: { ...prior, loading: false, error: true } }; }
      finally { self.journeyLoading.delete(card.id); self.requestUpdate(); }
    }
    async retryContinuation(card) {
      /** @type {any} */
      const self = this;
      self.retrying = new Set([...(self.retrying || []), card.id]);
      try {
        const body = card.workspaceFolder ? { workspaceFolder: String(card.workspaceFolder) } : {};
        const response = await cretliApiFetch(`/api/decisions/${encodeURIComponent(card.id)}/continuation/retry`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        self.showNotice(t('decisions.retrySent'), 'success', 4000);
        self.requestDecisionsRefresh();
      } catch { self.showNotice(t('decisions.retryError'), 'error'); }
      finally { const next = new Set(self.retrying); next.delete(card.id); self.retrying = next; self.requestUpdate(); }
    }
    /** Human re-arm of post-response effects that stopped after their retry limit (terminal `failed`). */
    async retryEffects(card) {
      /** @type {any} */
      const self = this;
      self.retryingEffects = new Set([...(self.retryingEffects || []), card.id]);
      self.requestUpdate();
      try {
        const body = card.workspaceFolder ? { workspaceFolder: String(card.workspaceFolder) } : {};
        const response = await cretliApiFetch(`/api/decisions/${encodeURIComponent(card.id)}/effects/retry`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) {
          self.showNotice(formatDecisionSendError(response.status, result, t) || t('decisions.retryEffectsError'), 'error');
          return;
        }
        self.showNotice(t('decisions.retryEffectsSent'), 'success', 4000);
        self.requestDecisionsRefresh();
      } catch { self.showNotice(t('decisions.retryEffectsError'), 'error'); }
      finally { const next = new Set(self.retryingEffects); next.delete(card.id); self.retryingEffects = next; self.requestUpdate(); }
    }
    async openRelatedDecision(id) {
      /** @type {any} */
      const self = this;
      try {
        const response = await cretliApiFetch(`/api/decisions/${encodeURIComponent(id)}`, { cache: 'no-store' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body = await response.json();
        self.relatedDecision = body.decision;
        self.detailId = body.decision.id;
      } catch { self.notice = t('decisions.relatedUnavailable'); }
    }
    openDetails(card) {
      /** @type {any} */
      const self = this;
      self.detailId = card.id;
      if (card.kind === 'needs_human') void self.loadJourney(card);
      self.opened = self.opened || new Map();
      if (!self.opened.has(card.id)) self.opened.set(card.id, Date.now());
    }
    /** Ticks or unticks one option of a multiple-choice card. */
    toggleMultiPick(card, optionId) {
      /** @type {any} */
      const self = this;
      const picks = new Set(self.multiPicks.get(card.id) || []);
      if (picks.has(optionId)) picks.delete(optionId); else picks.add(optionId);
      self.multiPicks = new Map(self.multiPicks).set(card.id, [...picks]);
      self.requestUpdate();
    }
    /** Sends the ticked set; a single tick is an ordinary answer, so it reads like one everywhere. */
    selectMany(card, optionIds) {
      /** @type {any} */
      const self = this;
      const ids = [...new Set(optionIds)];
      if (!ids.length) return;
      if (ids.length === 1) { self.select(card, ids[0]); return; }
      self.select(card, MULTI_OPTION_ID, '', false, undefined, ids);
    }
    select(card, optionId, reason = '', gesture = false, selectedTodoId = undefined, optionIds = undefined) {
      /** @type {any} */
      const self = this;
      if (optionId === '__other__' && !reason.trim()) { self.detailId = card.id; return; }
      if (self.pending.has(card.id) || self.sending.has(card.id)) return;
      // Dropping a question decides nothing, so the control-card check does not apply.
      if (optionId !== DISMISS_OPTION_ID && self.autonomy?.nextIsControl && !self.opened?.has(card.id)) {
        self.openDetails(card);
        self.showNotice(t('decisions.controlCard'));
        return;
      }
      self.showNotice('');
      const openedAt = self.opened?.get(card.id);
      self.queue.enqueue(card, optionId, reason, { selectedTodoId: optionId === 'start' ? selectedTodoId : undefined, ...(optionId === MULTI_OPTION_ID ? { optionIds } : {}), gesture, detailsOpened: openedAt !== undefined, openedMs: openedAt !== undefined ? Date.now() - openedAt : undefined });
      addQueuedAnswer(self.queue.pending.get(card.id), self.queue);
      self.pending = queuedAnswerEntries();
      setDecisionAnswered(card.id);
      self.detailId = '';
      self.requestUpdate();
      self.onAnswerQueued(card, self.pending.get(card.id));
    }
    undo(id) {
      /** @type {any} */
      const self = this;
      if (!(answerQueueOf(id) || self.queue).undo(id)) return false;
      removeQueuedAnswer(id, 'undone');
      setDecisionAnswered(id, false);
      self.pending = queuedAnswerEntries();
      self.showNotice(t('decisions.undone'), 'info', 3500);
      return true;
    }
    sendNow(id) {
      /** @type {any} */
      const self = this;
      (answerQueueOf(id) || self.queue).sendNow(id);
    }
    /** The single resolve (or dismiss) request for every decision card view (human session + CSRF on the server). */
    async sendDecision(entry, keepalive) {
      /** @type {any} */
      const self = this;
      const { card } = entry;
      removeQueuedAnswer(card.id, 'sending');
      self.pending = queuedAnswerEntries();
      const dismissing = entry.optionId === DISMISS_OPTION_ID;
      self.sending = new Set([...self.sending, card.id]);
      try {
        const response = await deliverDecisionAnswer(entry, keepalive, () => {
          if (self.isOffScreen()) showDecisionToast(t('decisions.sendingDeferred'), 'info', { durationMs: 6000 });
        });
        const body = response.body || {};
        if (response.status === 409 || response.status === 404) {
          self.lastFailedCard = null;
          self.onDecisionStale(card);
          self.showAnswerNotice(formatDecisionSendError(response.status, body, t), 'error');
          self.requestDecisionsRefresh();
          return;
        }
        if (!response.ok) {
          if (body?.code === 'DETAILS_REQUIRED') {
            self.lastFailedCard = null;
            self.openDetails(card);
          } else {
            self.lastFailedCard = card;
          }
          self.showAnswerNotice(formatDecisionSendError(response.status, body, t), 'error');
          // A refused effect still advanced the card revision; answering the old one would call it stale.
          self.requestDecisionsRefresh();
          return;
        }
        self.lastFailedCard = null;
        self.settledIds.set(card.id, Date.now());
        if (dismissing) {
          if (self.detailId === card.id) self.detailId = '';
        } else {
          self.lastAnsweredId = card.id;
          self.lastAnswered = body.decision;
          try { localStorage.setItem(LAST_ANSWERED_DECISION_KEY, card.id); } catch {}
        }
        self.saveDraft(card, '');
        self.onDecisionResolved(card, body.decision);
        const doneKey = !dismissing ? 'decisions.sent' : canAbandonQuestion(card) ? 'decisions.abandoned' : 'decisions.dismissed';
        self.showAnswerNotice(t(doneKey), 'success', 4000);
        self.requestDecisionsRefresh();
      } catch {
        self.lastFailedCard = card;
        self.showAnswerNotice(t(dismissing ? 'decisions.dismissError' : 'decisions.sendError'), 'error');
      } finally {
        if (!self.settledIds.has(card.id)) setDecisionAnswered(card.id, false);
        if (self.sending.has(card.id)) {
          const next = new Set(self.sending);
          next.delete(card.id);
          self.sending = next;
        }
      }
    }
    /** True while the card's answer waits in the undo window or its request is in flight. */
    isAnswerInProgress(id) {
      /** @type {any} */
      const self = this;
      return Boolean(self.pending?.has(id) || self.sending?.has(id));
    }
    onGesture(card, direction) {
      /** @type {any} */
      const self = this;
      if (self.readonly === true) return;
      const option = swipeOption(card, direction, self.autonomy);
      if (option) self.select(card, option.id, '', true);
    }
    onKey(event, card) {
      if (event.target !== event.currentTarget) return;
      const direction = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up' }[event.key];
      if (direction) { event.preventDefault(); this.onGesture(card, direction); }
      if (event.key === 'Enter') { event.preventDefault(); this.openDetails(card); }
    }
    onPointerDown(event, card) {
      /** @type {any} */
      const self = this;
      if (event.target.closest('button, a, summary, textarea, cr-bar-textarea, cr-bar-button, cr-collapsible, cr-countdown-bar, .card-id')) return;
      const onHandle = Boolean(canSwipe(card, self.autonomy) && event.target.closest('.gesture-handle'));
      self.pointerStart = { id: card.id, pointerId: event.pointerId, x: event.clientX, y: event.clientY, onHandle };
      if (onHandle) event.currentTarget.setPointerCapture?.(event.pointerId);
    }
    onPointerUp(event, card) {
      /** @type {any} */
      const self = this;
      const start = self.pointerStart;
      self.pointerStart = null;
      if (!start || start.id !== card.id || start.pointerId !== event.pointerId || event.target.closest('button, a, summary, textarea, cr-bar-textarea, cr-bar-button, cr-collapsible, cr-countdown-bar, .card-id')) return;
      const direction = directionForPointer(start, { x: event.clientX, y: event.clientY });
      if (direction === 'tap') { self.detailId = card.id; return; }
      if (!canSwipe(card, self.autonomy)) return;
      if (direction) self.onGesture(card, direction);
    }
    evidence(item) {
      return renderDecisionEvidence(item);
    }
    renderCard(card) {
      return renderDecisionCard(this, card);
    }
  }
  return DecisionCardHost;
}

/**
 * Card summary: headed sections (shared context headings or markdown `##` lines) as labelled blocks,
 * otherwise the plain muted paragraph. Never shows raw `##` markers.
 *
 * @param {unknown} summary
 */
function renderSummary(summary) {
  const sections = summarySections(String(summary ?? ''));
  if (!sections.length) return '';
  if (sections.length === 1 && !sections[0].title && !sections[0].key) return html`<p class="summary">${sections[0].text}</p>`;
  return html`<div class="summary-sections" data-decision-summary-sections>${sections.map((section) => {
    const label = section.key ? t(`decisions.deck.contextSection.${section.key}`) : (section.title || '');
    return html`<div class=${`summary-section${section.key ? ` ${section.key}` : ''}`}>
      ${label ? html`<span class="summary-section-label">${label}</span>` : ''}
      ${section.text ? html`<p>${section.text}</p>` : ''}
    </div>`;
  })}</div>`;
}

/** Typed reference row (`todo`, `chat`, …) with a link when the target lives in this app. */
function renderRefRow(kind, id, label = '') {
  const href = kind === 'chat' ? `/chat?chat=${encodeURIComponent(id)}` : kind === 'todo' ? `/todo?todo=${encodeURIComponent(id)}` : '';
  const text = label || id;
  return html`<li class="ref-row"><span class="ref-kind">${kind}</span>${href
    ? html`<a class=${`ref-value${label ? '' : ' mono'}`} href=${href}>${text}</a>`
    : html`<span class=${`ref-value${label ? '' : ' mono'}`}>${text}</span>`}</li>`;
}

/** Post-response effects that gave up after their retry limit; only a manual retry re-arms them. */
function effectsRetryable(card) {
  return card?.status === 'decided' && card.postEffects?.status === 'failed' && card.postEffects.terminal === true;
}

/**
 * The open details of a card: source, related decisions/todos/refs, continuation state, journey and evidence.
 * The recommendation text is not repeated here; it already sits on the card.
 *
 * @param {any} host
 * @param {Record<string, any>} card
 * @param {{ journey: any, continuation: any, originChatId: string }} ctx
 */
function renderDecisionDetails(host, card, { journey, continuation, originChatId }) {
  const relatedDecisions = [...(card.relations?.supersedes || []).map((id) => ({ id, label: t('decisions.previousVersion') })), ...(card.relations?.supersededBy || []).map((id) => ({ id, label: t('decisions.nextVersion') }))];
  // Resources already shown in the card's context section are not listed a second time.
  const allTodoIds = card.relations?.todoIds || [];
  const todoIds = allTodoIds.filter((id) => !isInDecisionContext(card, 'todo', id));
  const refs = (card.relations?.refs || []).filter((ref) => !(ref.type === 'todo' && allTodoIds.includes(ref.id))
    && !isInDecisionContext(card, ref.type, ref.id));
  const subjectChat = card.subject?.chatId && card.subject.chatId !== originChatId
    && !isInDecisionContext(card, 'chat', card.subject.chatId) ? card.subject.chatId : '';
  const hasRelated = relatedDecisions.length || todoIds.length || refs.length || subjectChat;
  const evidence = card.evidence || [];
  return html`<section class="details" data-decision-details>
    <div class="details-head"><h4>${t('decisions.details')}</h4>
      <cr-bar-button data-decision-details-close @click=${() => { host.detailId = ''; }}>${t('decisions.close')}</cr-bar-button></div>
    <p class="details-source">${t('decisions.source')}: <code>${card.origin?.kind || t('decisions.originUnknown')}</code></p>
    ${hasRelated ? html`<h4 class="section-title">${t('decisions.related')}</h4><ul class="ref-list">
      ${relatedDecisions.map((entry) => html`<li class="ref-row"><span class="ref-kind">${entry.label}</span><a class="ref-value mono" href="#" @click=${(event) => { event.preventDefault(); host.openRelatedDecision(entry.id); }}>${entry.id}</a></li>`)}
      ${todoIds.map((id) => {
        const todo = card.todos?.find((item) => item.id === id);
        return todo && !todo.missing ? renderRefRow('todo', id, todo.title || '') : html`<li class="ref-row"><span class="ref-kind">todo</span><span class="ref-value">${todo?.title || id} — ${t('decisions.unavailable')}</span></li>`;
      })}
      ${refs.map((ref) => ref.missing ? html`<li class="ref-row"><span class="ref-kind">${ref.type}</span><span class="ref-value">${t('decisions.unavailable')}</span></li>` : renderRefRow(ref.type, ref.id))}
      ${subjectChat ? renderRefRow('chat', subjectChat) : ''}
    </ul>` : ''}
    ${continuation ? html`<h4 class="section-title">${t('decisions.continuation')}</h4><div role="status" class="journey-actions">
      <span>${t(`decisions.continuationStatus.${continuation.status}`)}${continuation.waitingFor ? ` · ${continuation.waitingFor}` : ''}${continuation.error ? ` · ${continuation.error}` : ''}</span>
      ${continuation.retryable ? html`<cr-bar-button ?disabled=${host.retrying?.has(card.id)} @click=${() => host.retryContinuation(card)}>${t('decisions.retry')}</cr-bar-button>` : ''}</div>` : ''}
    ${effectsRetryable(card) ? html`<h4 class="section-title">${t('decisions.effects')}</h4><div role="status" class="journey-actions" data-decision-effects-failed>
      <span>${t('decisions.effectsFailed', { attempts: Number(card.postEffects.attempts) || 0 })}${card.postEffects.lastError ? ` · ${card.postEffects.lastError}` : ''}</span>
      <cr-bar-button data-decision-effects-retry ?disabled=${host.retryingEffects?.has(card.id)} @click=${() => host.retryEffects(card)}>${t('decisions.retryEffects')}</cr-bar-button></div>` : ''}
    <h4 class="section-title">${t('decisions.journey')}</h4>
    ${journey?.events?.map((event) => html`<div class="journey-event"><strong>${t(`decisions.event.${event.type}`)}</strong><span class="meta"> · ${event.at || ''}</span><p>${event.snapshot?.title || event.snapshot?.answer?.text || event.snapshot?.continuation?.status || ''}</p>
      <div class="journey-actions">${event.snapshot?.relations?.supersedes?.map((id) => html`<cr-bar-button @click=${() => host.openRelatedDecision(id)}>${t('decisions.supersedes', { id })}</cr-bar-button>`)}${event.snapshot?.chatId ? html`<a href=${`/chat?chat=${encodeURIComponent(event.snapshot.chatId)}`}>${t('decisions.openChat')}</a>` : ''}${event.snapshot?.todoId ? html`<a href=${`/todo?todo=${encodeURIComponent(event.snapshot.todoId)}`}>${t('decisions.openTask')}</a>` : ''}</div></div>`)}
    ${journey?.loading ? html`<p class="meta">${t('decisions.loadingHistory')}</p>` : ''}
    ${journey?.error ? html`<p class="error journey-actions" role="alert">${t('decisions.historyError')} <cr-bar-button @click=${() => host.loadJourney(card)}>${t('decisions.retry')}</cr-bar-button></p>` : ''}
    ${journey?.cursor ? html`<cr-bar-button @click=${() => host.loadJourney(card)}>${t('decisions.moreHistory')}</cr-bar-button>` : ''}
    ${!journey ? html`<cr-bar-button data-decision-load-history @click=${() => host.loadJourney(card)}>${t('decisions.loadHistory')}</cr-bar-button>` : ''}
    ${evidence.length ? html`<h4 class="section-title">${t('decisions.evidenceTitle')}</h4>${evidence.map((item) => host.evidence(item))}` : ''}
  </section>`;
}

/**
 * Open a decision screenshot in the zoomable image viewer of the chat instead of a new tab, so the
 * options can be compared up close (also after the decision). A modified click keeps the link's
 * own behaviour (new tab / window).
 *
 * @param {MouseEvent} event
 * @param {string} url
 * @param {string} caption
 * @param {Array<{ href: string, caption: string }>} [gallery] all screenshots of the card, for previous/next
 */
export function openDecisionScreenshot(event, url, caption, gallery) {
  if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  void import('../chat/history/services/inlineImages.js')
    .then((mod) => mod.openSdkImageLightbox(url, caption, { gallery }))
    .catch(() => { window.open(url, '_blank', 'noopener'); });
}

/** @param {any} item one evidence entry (string or object); same renderer as the backlog review card */
export function renderDecisionEvidence(item) {
  return renderEvidence(item);
}

/** Kinds whose label reads as a state ("needs input") and has a neutral noun under `decisions.deck.kindSettled`. */
const SETTLED_KIND_LABELS = new Set(['needs_human']);

/** Readable form of a picked answer. */
export function decisionAnswerLabel(card, entry) {
  if (entry.optionId === DISMISS_OPTION_ID) return t('decisions.abandon');
  if (entry.optionId === MULTI_OPTION_ID) return multiOptionLabels(card, entry.optionIds);
  return card.options?.find((opt) => opt.id === entry.optionId)?.label || entry.reason || entry.optionId || '';
}

/**
 * One decision card with its options and (when open) details. `host` is the element that mixes in
 * DecisionCardHostMixin: it owns the pending queue, drafts, journey and the resolve path.
 *
 * @param {any} host
 * @param {Record<string, any>} card
 */
export function renderDecisionCard(host, card) {
  // A read-only host (a settled chat widget) keeps the card readable and its screenshots, details
  // and links usable, but offers no answer, swipe or undo.
  const readonly = host.readonly === true;
  const swipe = !readonly && canSwipe(card, host.autonomy);
  const queuedEntry = host.pending?.get(card.id) || null;
  const queued = Boolean(queuedEntry);
  const sending = !queued && Boolean(host.sending?.has(card.id));
  const picker = !readonly && !sending && !queued && card.status === 'pending' ? projectTodoPicker(host, card) : null;
  const chosen = card.kind === 'project_todo_start' && card.subject?.choices?.find(row => row.id === (queuedEntry?.selectedTodoId || card.response?.selectedTodoId));
  const queuedSummary = queuedEntry ? decisionAnswerLabel(card, queuedEntry) : '';
  const journey = host.journey?.[card.id];
  const continuation = card.continuationState;
  const screenshots = extractDeckMedia(card.evidence).images;
  const gallery = screenshots.map((img) => {
    const optLabel = img.optionId ? (card.options?.find((opt) => opt.id === img.optionId)?.label || img.optionId) : '';
    const caption = optLabel ? t('decisions.deck.optionPreview', { label: optLabel }) : (img.caption || img.label || t('decisions.screenshot'));
    return { href: img.url, caption };
  });
  const kindKey = card.kind ? `decisions.deck.kind.${card.kind}` : '';
  // Some kind labels read as a state ("needs input"); a settled card uses its neutral noun instead.
  const settledKey = SETTLED_KIND_LABELS.has(card.kind) && card.status && card.status !== 'pending' ? `decisions.deck.kindSettled.${card.kind}` : '';
  const kindLabel = settledKey
    ? t(settledKey)
    : (kindKey ? (t(kindKey) === kindKey ? String(card.kind) : t(kindKey)) : '');
  const created = formatDecisionTimestamp(card.createdAt, { locale: getCurrentLang() });
  const originChatId = decisionOriginChatId(card);
  const projectLabel = card.projectName || decisionProjectLabel(card);
  return html`<article class="card" data-card-id=${card.id} data-decision-status=${card.status || ''} tabindex="0" aria-label=${card.title || ''}
    @keydown=${(event) => host.onKey(event, card)}
    @pointerdown=${(event) => host.onPointerDown(event, card)}
    @pointerup=${(event) => host.onPointerUp(event, card)}
    @pointercancel=${() => { host.pointerStart = null; }}>
    ${swipe ? html`<div class="gesture-handle">${t('decisions.swipeHint')}</div>` : ''}
    ${kindLabel || created.label || originChatId || projectLabel ? html`<div class="card-meta-bar">
      ${kindLabel ? html`<span class="card-kind" data-decision-kind=${card.kind || ''}>${kindLabel}</span>` : ''}
      ${created.label ? html`<time class="card-time" datetime=${card.createdAt || ''} title=${created.title} data-decision-created-at>${created.label}</time>` : ''}
      ${projectLabel ? renderDecisionProject(card, 'card-project') : ''}
      ${originChatId ? html`<a class="card-chat-link" href=${`/chat?chat=${encodeURIComponent(originChatId)}`} title=${originChatId}>${t('decisions.openChat')}</a>` : ''}
    </div>` : ''}
    <h3>${card.title}</h3>${['chat_send', 'project_todo_start'].includes(card.kind) ? html`<p class="summary">${card.summary}</p>` : renderSummary(card.summary)}
    ${screenshots.length ? html`<div class="card-screenshots" data-decision-screenshots>
      ${screenshots.map((img, index) => {
        const { caption } = gallery[index];
        return html`<a class="card-screenshot" href=${img.url} target="_blank" rel="noopener noreferrer" data-decision-screenshot
          @click=${(/** @type {MouseEvent} */ event) => openDecisionScreenshot(event, img.url, caption, gallery)}>
          <img src=${img.url} alt=${img.label || t('decisions.screenshot')}>
          <span class="card-screenshot-meta">${caption}</span>
        </a>`;
      })}
    </div>` : ''}
    ${card.todos?.length ? html`<p class="card-todos">${card.todos.map((todo) => todo.title || todo.id).join(', ')}</p>` : ''}
    ${card.kind === 'needs_human' && card.question && card.question !== card.title ? html`<p class="question">${card.question}</p>` : ''}
    ${card.kind === 'chat_send' ? html`<p class="meta">${card.why}</p>` : card.why ? html`<div class="recommendation" data-decision-why><cr-badge class="recommendation-label" tone="info">${t('decisions.recommended')}</cr-badge><span>${card.why}</span></div>` : ''}
    ${renderDecisionContext(card)}
    ${picker?.view || ''}
    ${chosen ? html`<p class="summary">${chosen.title} · ${chosen.id.slice(0, 8)}</p>` : ''}
    ${renderDecisionOutcome(card)}
    ${card.kind === 'project_todo_start' && card.response?.chatId ? html`<p class="meta">
      ${t(card.response.delivery === 'prepared' ? 'decisions.taskPrepared' : 'decisions.taskStarted')}
      <a class="card-chat-link" href=${`/chat?chat=${encodeURIComponent(card.response.chatId)}`}>${t('decisions.openChat')}</a>
    </p>` : ''}
    ${card.kind === 'chat_send' && card.response?.messageId ? html`<p class="meta">
      ${t('decisions.chatSendReceipt', { status: t(({
        delivered: 'chat.mailboxDelivered', queued: 'chat.mailboxQueued', failed: 'chat.mailboxFailed',
      })[card.response.delivery] || 'chat.mailboxUncertain') })}
      <a class="card-chat-link" href=${`/chat?chat=${encodeURIComponent(card.subject.target)}`}>${t('decisions.openChat')}</a>
    </p>` : ''}
    ${queued && !readonly ? html`<cr-countdown-bar
      .durationMs=${queuedEntry.delay || 5000}
      .startedAt=${queuedEntry.enqueuedAt || 0}
      .secondsTemplate=${t('decisions.waitingCountdown')}
      .summary=${queuedSummary}
      .actionLabel=${t('decisions.undo')}
      .secondaryLabel=${t('decisions.sendNow')}
      @cr-action=${() => host.undo(card.id)}
      @cr-secondary-action=${() => host.sendNow(card.id)}
    ></cr-countdown-bar>` : sending && !readonly ? html`<cr-countdown-bar
      data-decision-sending
      held
      .label=${t(isDecisionAnswerDeferred(card.id) ? 'decisions.sendingDeferred' : 'decisions.sending')}
    ></cr-countdown-bar>` : html`
      ${card.status === 'pending' && !readonly && (!swipe || host.detailId === card.id) ? renderDecisionOptions({
    options: card.options, recommended: card.recommended,
    disabledOption: picker?.required ? 'start' : undefined,
    onSelect: (optionId) => host.select(card, optionId, '', false, picker?.selectedTodoId),
    multi: card.multiple === true ? {
      selected: host.multiPicks?.get(card.id) || [],
      onToggle: (optionId) => host.toggleMultiPick(card, optionId),
      onSubmit: (optionIds) => host.selectMany(card, optionIds),
    } : null,
    other: card.otherOption !== null ? {
      id: `other-${card.id}`, value: host.readDraft(card),
      onInput: (value) => host.saveDraft(card, value),
      onSend: (reason) => host.select(card, '__other__', reason),
    } : null,
  }) : ''}
      <div class="actions"><cr-bar-button data-decision-details @click=${() => { host.openDetails(card); }}>${t('decisions.details')}</cr-bar-button>${renderExplainButton(host, card)}${!readonly && canAbandonQuestion(card) ? html`<cr-bar-button data-decision-abandon title=${t('decisions.abandonHint')} @click=${() => host.select(card, DISMISS_OPTION_ID)}>${t('decisions.abandon')}</cr-bar-button>` : ''}${card.id ? html`<span class="card-id" title=${card.id} data-decision-short-id>#${String(card.id).slice(0, 8)}</span>` : ''}</div>`}
    ${renderDecisionExplanation(host, card)}
    ${host.detailId === card.id ? renderDecisionDetails(host, card, { journey, continuation, originChatId }) : ''}
  </article>`;
}
