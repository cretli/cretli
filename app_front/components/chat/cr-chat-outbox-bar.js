import { LitElement, css, html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import { writeTextToClipboard } from '../../lib/clipboard.js';
import { crConfirm } from '../../lib/crDialogs.js';
import { ensureChatOutboxStarted, listChatOutboxRows } from '../../features/chat/chatOutboxSend.js';
import { stripOutboxBlobMarkers } from '../../features/chat/chatOutboxSchema.js';
import { parseVoiceTranscriptMarker, stripVoiceDictationMarker, toDictationDraft } from '../../../lib/voice-dictation-marker.js';
import { stripScreenshotMarkers } from '../../features/chat/history/services/inlineImages.js';
import { cardSurface } from '../ui/cr-card.js';
import '../ui/cr-badge.js';

const STATE_KEYS = {
  sending: 'chatOutbox.sending',
  unknown: 'chatOutbox.checking',
  accepted: 'chatOutbox.accepted',
  blocked: 'chatOutbox.blocked',
  rejected: 'chatOutbox.rejected',
  needs_review: 'chatOutbox.needsReview',
};
const FAILED = new Set(['blocked', 'rejected', 'needs_review']);
const IDLE_CHECK_MS = 2000;
const preview = (text) => stripScreenshotMarkers(stripVoiceDictationMarker(String(text || '')));

/** What the user wrote: the prompt may also carry page context and agent hints. */
const userText = (row) => stripOutboxBlobMarkers(row.kind === 'createChat'
  ? row.payload.initialDisplayText || row.payload.initialMessage || ''
  : row.payload.displayText || row.payload.prompt || '');
/** Editing would drop the files that only the outbox holds. */
const holdsFiles = (row) => Boolean(row.blobIds?.length);
/** The chat itself does not exist yet: its text cannot move back to a composer of that chat. */
const isUncreated = (row) => row.kind === 'createChat' && !row.chatId;

/** The agent may already have it: editing and sending under a new id could duplicate it. */
const mayHaveArrived = (row) => row.state === 'needs_review' || row.errorCode === 'operation_unsupported';

/**
 * Messages of one chat that the server has not confirmed yet, with their state.
 * The transcript gets its entry from the server, so nothing shows up twice.
 * With `cards` each message looks like its later transcript entry (`cr-sdk-block`,
 * variant user) and shows its full text: for a pane that has no transcript yet.
 */
export class CrChatOutboxBar extends LitElement {
  static properties = {
    chatId: { type: String, attribute: 'chat-id' },
    cards: { type: Boolean, reflect: true },
    saving: { attribute: false },
    isRecipientIdle: { attribute: false },
    _rows: { state: true },
  };

  static styles = css`
    :host { display: block; flex-shrink: 0; }
    :host([hidden]) { display: none; }
    ul {
      list-style: none;
      margin: var(--cr-space-1) var(--chat-stream-inset-x, 0);
      padding: 0;
      border: 1px solid var(--cr-border-strong);
      border-radius: var(--cr-radius-sm);
      background: var(--cr-surface);
      color: var(--cr-text);
      font-size: var(--cr-font-size-xs);
      max-height: 9rem;
      overflow-y: auto;
    }
    li {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--cr-space-1) var(--cr-space-2);
      padding: var(--cr-space-1) var(--cr-space-2);
    }
    li + li { border-top: 1px solid var(--cr-border-strong); }
    .text {
      flex: 1 1 8rem;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .status { color: var(--cr-text-muted); }
    li.failed .status { color: var(--cr-error); }
    button {
      border: 1px solid var(--cr-border-strong);
      border-radius: var(--cr-radius-sm);
      background: transparent;
      color: inherit;
      font: inherit;
      cursor: pointer;
      min-height: var(--cr-control-height, 1.75rem);
    }
    button:hover { background: var(--cr-surface-hover); }

    :host([cards]) ul {
      display: flex;
      flex-direction: column;
      gap: var(--cr-space-2);
      margin-block: var(--cr-space-2);
      border: 0;
      background: none;
      max-height: none;
      overflow: visible;
    }
    :host([cards]) li {
      ${cardSurface}
      display: block;
      padding: 0;
      background: var(--cr-code-bg);
    }
    .head, .actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--cr-space-1) var(--cr-space-2);
      padding: var(--cr-space-2);
    }
    .head .status {
      display: inline-flex;
      align-items: center;
      gap: var(--cr-space-1);
      margin-inline-start: auto;
    }
    .dictated { display: inline-flex; color: var(--cr-text-muted); }
    .dictated svg { width: 1rem; height: 1rem; }
    .body {
      padding: var(--cr-space-2);
      border-top: 1px solid var(--cr-border);
      font-size: var(--cr-font-size-legacy-13px);
      line-height: 1.55;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .actions { justify-content: flex-end; padding-top: 0; }
    .actions button { padding: 0 var(--cr-space-3); }
    .spinner {
      flex-shrink: 0;
      box-sizing: border-box;
      width: 0.85rem;
      height: 0.85rem;
      border: 2px solid var(--cr-border-strong);
      border-top-color: var(--cr-accent);
      border-radius: 50%;
      animation: cr-outbox-spin 0.8s linear infinite;
    }
    @keyframes cr-outbox-spin { to { transform: rotate(360deg); } }
    @media (pointer: coarse) {
      .actions button { min-height: 2.5rem; }
    }
    @media (prefers-reduced-motion: reduce) {
      .spinner { animation: none; }
    }
  `;

  constructor() {
    super();
    this.chatId = '';
    this.cards = false;
    this.saving = '';
    this.isRecipientIdle = () => false;
    /** @type {any[]} */
    this._rows = [];
    this._unsubscribe = null;
    this._timer = null;
  }

  connectedCallback() {
    super.connectedCallback();
    // Not in the constructor: createElement() refuses an element that already has attributes.
    this.hidden = true;
    const outbox = ensureChatOutboxStarted();
    if (!outbox) return;
    this._unsubscribe = outbox.subscribe(() => { void this.refresh(); });
    void this.refresh();
  }

  disconnectedCallback() {
    this._unsubscribe?.();
    this._unsubscribe = null;
    clearInterval(this._timer);
    this._timer = null;
    super.disconnectedCallback();
  }

  async refresh() {
    const outbox = ensureChatOutboxStarted();
    if (!outbox || !this.chatId) return;
    try {
      this._rows = await listChatOutboxRows(outbox, this.chatId);
    } catch (error) {
      console.warn('[chat-outbox] list failed:', error);
    }
    this._scheduleIdleCheck(outbox);
  }

  /** While a message waits for a busy agent, resend as soon as this chat is idle. */
  _scheduleIdleCheck(outbox) {
    const waiting = this._rows.some((row) => row.state === 'accepted' || row.errorCode === 'recipient_busy');
    if (!waiting) {
      clearInterval(this._timer);
      this._timer = null;
      return;
    }
    this._timer ||= setInterval(() => {
      if (this._rows.some((row) => row.state === 'accepted')) void this.refresh();
      if (this.isRecipientIdle()) void outbox.nudge(this.chatId).catch(() => {});
    }, IDLE_CHECK_MS);
  }

  willUpdate() {
    this.hidden = !this.saving && this._rows.length === 0;
  }

  _isCreating(row) {
    return isUncreated(row) && (row.state === 'sending' || (row.state === 'pending' && row.attempts === 0));
  }

  _status(row) {
    if (this._isCreating(row)) return t('chatOutbox.creating');
    if (row.state !== 'pending') return t(STATE_KEYS[row.state] || 'chatOutbox.pending');
    if (row.errorCode === 'recipient_busy') return t('chatOutbox.waitingForAgent');
    if (globalThis.navigator?.onLine === false) return t('chatOutbox.offline');
    return t(row.attempts > 0 ? 'chatOutbox.willRetry' : 'chatOutbox.pending');
  }

  async _run(row, action) {
    const outbox = ensureChatOutboxStarted();
    if (!outbox) return;
    try {
      if (action === 'copy') await writeTextToClipboard(stripVoiceDictationMarker(userText(row)));
      else if (action === 'retry') await outbox.retry(row.operationId);
      else if (action === 'resend') await outbox.resendAsNew(row.operationId);
      else {
        const removed = await this._discard(outbox, row);
        if (removed && action === 'edit') {
          this.dispatchEvent(new CustomEvent('cr-chat-outbox-edit', {
            detail: { text: toDictationDraft(userText(row)) },
          }));
        }
      }
    } catch (error) {
      console.warn('[chat-outbox] action failed:', error);
    }
    await this.refresh();
  }

  async _discard(outbox, row) {
    try {
      return await outbox.discard(row.operationId);
    } catch (error) {
      // Discarding an unfinished chat takes its queued messages with it.
      if (error?.code !== 'has_dependents' || !(await crConfirm(t('chatOutbox.discardChatConfirm')))) throw error;
      return outbox.discard(row.operationId, { cascade: true });
    }
  }

  _button(row, action, key) {
    return html`<button type="button" data-action=${action} @click=${() => this._run(row, action)}>${t(key)}</button>`;
  }

  _actions(row) {
    // A running or accepted send cannot be taken back from here.
    if (row.state === 'sending' || row.state === 'accepted') return nothing;
    return html`
      ${row.state === 'blocked' || row.state === 'unknown' ? this._button(row, 'retry', 'chatOutbox.retry') : nothing}
      ${row.state === 'rejected' ? this._button(row, 'resend', 'chatOutbox.resend') : nothing}
      ${row.state === 'unknown' || mayHaveArrived(row) || isUncreated(row) || holdsFiles(row) ? nothing : this._button(row, 'edit', 'chatOutbox.edit')}
      ${mayHaveArrived(row) || (isUncreated(row) && userText(row)) ? this._button(row, 'copy', 'chatOutbox.copy') : nothing}
      ${this._button(row, 'discard', 'chatOutbox.discard')}
    `;
  }

  /** @param {{ state: string, text: string, status: string, busy: boolean, actions?: unknown }} card */
  _card({ state, text, status, busy, actions = nothing }) {
    const shown = preview(text).trim();
    return html`
      <li class=${FAILED.has(state) ? 'failed' : ''} data-state=${state}>
        <div class="head">
          <cr-badge tone="info">${t('sdkView.you')}</cr-badge>
          ${parseVoiceTranscriptMarker(text).isVoice ? html`
            <span class="dictated" role="img" title=${t('voice.dictatedDraft')} aria-label=${t('voice.dictatedDraft')}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2A3 3 0 0 1 15 5V11A3 3 0 0 1 12 14A3 3 0 0 1 9 11V5A3 3 0 0 1 12 2M19 11C19 14.53 16.39 17.44 13 17.93V21H11V17.93C7.61 17.44 5 14.53 5 11H7A5 5 0 0 0 12 16A5 5 0 0 0 17 11H19Z"/></svg>
            </span>` : nothing}
          <span class="status">${busy ? html`<span class="spinner" aria-hidden="true"></span>` : nothing}${status}</span>
        </div>
        <div class="body">${shown || t('chatOutbox.newChat')}</div>
        ${actions === nothing ? nothing : html`<div class="actions">${actions}</div>`}
      </li>
    `;
  }

  _renderCards() {
    return html`
      <ul aria-label=${t('chatOutbox.title')} aria-live="polite">
        ${this._rows.map((row) => this._card({
          state: row.state,
          text: userText(row),
          status: this._status(row),
          busy: row.state === 'sending' || this._isCreating(row),
          actions: this._actions(row),
        }))}
        ${this.saving ? this._card({
          state: 'saving', text: this.saving, status: t('chatOutbox.saving'), busy: true,
        }) : nothing}
      </ul>
    `;
  }

  render() {
    if (!this.saving && !this._rows.length) return nothing;
    if (this.cards) return this._renderCards();
    return html`
      <ul aria-label=${t('chatOutbox.title')} aria-live="polite">
        ${this._rows.map((row) => html`
          <li class=${FAILED.has(row.state) ? 'failed' : ''} data-state=${row.state}>
            <span class="text">${preview(userText(row)) || t('chatOutbox.newChat')}</span>
            <span class="status">${this._status(row)}</span>
            ${this._actions(row)}
          </li>
        `)}
        ${this.saving ? html`
          <li data-state="saving">
            <span class="text">${preview(this.saving)}</span>
            <span class="status">${t('chatOutbox.saving')}</span>
          </li>
        ` : nothing}
      </ul>
    `;
  }
}

if (!customElements.get('cr-chat-outbox-bar')) customElements.define('cr-chat-outbox-bar', CrChatOutboxBar);
