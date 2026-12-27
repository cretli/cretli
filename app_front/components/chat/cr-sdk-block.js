import { cardSurface } from '../ui/cr-card.js';
import '../ui/cr-badge.js';
import { disclosureStyles } from '../ui/cr-disclosure.js';
import { LitElement, css, html } from 'lit';
import { queueFooterStyles, renderQueueFooter } from './sdk-block-queue-footer.js';
import { renderSourceBar, sourceBarStyles } from './sdk-block-source-bar.js';
import { writeTextToClipboard } from '../../lib/clipboard.js';
import { writeChatMessageRef } from '../../../lib/chat-message-ref.js';
import { bookmarkStore } from '../../features/bookmarks/bookmarkStore.js';
import { t } from '../../i18n/index.js';
import { formatChatTimestamp } from '../../lib/chat-timestamp.js';

/**
 * Collapsible SDK event block (assistant reply, thinking, tool_call, raw event).
 * One consistent look for every type. The content (Markdown/JSON) is passed in
 * through a slot (light DOM) so the global `.sdk-md`, `.sdk-rich-json` and hljs
 * styles keep working.
 */
class CrSdkBlock extends LitElement {
  static properties = {
    variant: { type: String },
    label: { type: String },
    labelHref: { type: String, attribute: 'label-href' },
    sourceTitle: { type: String, attribute: 'source-title' },
    sourceHref: { type: String, attribute: 'source-href' },
    name: { type: String },
    dictated: { type: Boolean, reflect: true },
    paths: { type: Array },
    open: { type: Boolean, reflect: true },
    copyText: { type: String, attribute: 'copy-text' },
    createdAt: { type: String, attribute: 'created-at' },
    copied: { type: Boolean, state: true },
    queued: { type: Boolean, reflect: true },
    steerable: { type: Boolean, reflect: true },
    steerReady: { type: Boolean, attribute: false },
    held: { type: Boolean, reflect: true },
    queueCanMoveUp: { type: Boolean, attribute: false },
    queueCanMoveDown: { type: Boolean, attribute: false },
    running: { type: Boolean, reflect: true },
    speakable: { type: Boolean, reflect: true },
    speaking: { type: Boolean, state: true },
    forkable: { type: Boolean, reflect: true },
    passable: { type: Boolean, reflect: true },
    replyable: { type: Boolean, reflect: true },
    passDisabled: { type: Boolean, reflect: true, attribute: 'pass-disabled' },
    passHint: { type: String, attribute: 'pass-hint' },
    historySeq: { type: Number, attribute: 'history-seq' },
    chatId: { type: String, attribute: 'chat-id' },
    refCopyable: { type: Boolean, reflect: true, attribute: 'ref-copyable' },
    refCopyDisabled: { type: Boolean, reflect: true, attribute: 'ref-copy-disabled' },
    refCopyHint: { type: String, attribute: 'ref-copy-hint' },
    refCopied: { type: Boolean, state: true },
    refCopyFailed: { type: Boolean, state: true },
  };

  static styles = css`
    ${disclosureStyles}
    :host {
      display: block;
      /* Height of the first summary line, equal to the action buttons. */
      --sdk-summary-line: 1.5rem;
    }

    details {
      ${cardSurface}
      background: var(--cr-code-bg);
    }

    details.cr-disclosure > summary:not([hidden]) {
      flex-wrap: wrap;
      gap: var(--cr-space-1);
      /* Chevron, time and actions stay on the first line when the text wraps. */
      align-items: flex-start;
      align-content: center;
    }

    details.cr-disclosure > summary::before {
      margin-block: calc((var(--sdk-summary-line) - 0.5rem) / 2);
    }

    .summary-main {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--cr-space-1);
      align-content: center;
      flex: 1 1 min-content;
      min-width: min(100%, 4rem);
      min-height: var(--sdk-summary-line);
    }

    /* Zero-width strut: the badge line keeps the full first-line height. */
    .summary-main.has-label::before {
      content: '';
      width: 0;
      height: var(--sdk-summary-line);
      margin-inline-end: calc(-1 * var(--cr-space-1));
    }

    .dictated {
      display: inline-flex;
      color: var(--cr-text-muted);
    }

    .dictated svg {
      width: 1rem;
      height: 1rem;
    }

    .summary-actions {
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: var(--cr-space-1);
      margin-inline-start: auto;
      max-width: 100%;
    }

    .timestamp {
      flex-shrink: 0;
      margin-left: auto;
      color: var(--cr-text-muted);
      font-family: var(--terminal-font-family, var(--cr-font-mono, Consolas, Monaco, monospace));
      font-size: 0.68rem;
      line-height: var(--sdk-summary-line);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }

    .copy-btn, .action-btn {
      flex-shrink: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: var(--cr-control-height);
      height: var(--cr-control-height);
      padding: 0;
      border: 1px solid var(--cr-border-strong);
      border-radius: var(--cr-radius-sm, 4px);
      background: var(--cr-surface);
      color: var(--cr-text-muted);
      cursor: pointer;
    }

    .copy-btn:hover, .action-btn:hover:not(:disabled) {
      background: var(--cr-hover);
      border-color: var(--cr-border-control);
      color: var(--cr-text);
    }

    .action-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .copy-btn:focus-visible, .action-btn:focus-visible {
      outline: 2px solid var(--cr-field-focus-border);
      outline-offset: 1px;
    }

    .copy-btn svg, .action-btn svg {
      display: block;
      width: 0.95rem;
      height: 0.95rem;
    }

    .action-btn--speak.is-speaking {
      color: var(--cr-accent);
      border-color: var(--cr-accent);
    }

    .action-btn--bookmark.is-saved {
      color: var(--cr-warn);
    }

    .action-btn--bookmark.is-error {
      color: var(--cr-error);
      border-color: var(--cr-error);
    }

    .copy-btn.is-copied, .action-btn--copy-ref.is-copied {
      color: var(--cr-success);
      border-color: var(--cr-success-border);
    }

    .action-btn--copy-ref.is-error {
      color: var(--cr-error);
      border-color: var(--cr-error);
    }

    .summary-actions button {
      width: var(--sdk-summary-line);
      height: var(--sdk-summary-line);
    }

    .summary-actions button svg {
      width: 0.875rem;
      height: 0.875rem;
    }

    @media (pointer: coarse) {
      :host { --sdk-summary-line: 1.75rem; }

      .summary-actions button {
        position: relative;
      }

      /* Extend the touch target halfway into the gap between buttons. */
      .summary-actions button::after {
        content: '';
        position: absolute;
        inset: -0.25rem -0.125rem;
      }
    }

    .spinner {
      flex-shrink: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 0.85rem;
      height: 0.85rem;
      color: var(--cr-success);
      /* Rotate the HTML box, not the <svg>: SVG transforms are not composited,
         so animating the svg repainted the page on the main thread every frame. */
      animation: cr-sdk-spin 0.8s linear infinite;
      will-change: transform;
    }

    .spinner svg {
      width: 100%;
      height: 100%;
    }

    @keyframes cr-sdk-spin {
      to {
        transform: rotate(360deg);
      }
    }

    .name {
      font-weight: 700;
      color: var(--cr-text);
      font-size: 0.82rem;
    }

    .paths {
      display: inline-flex;
      flex-wrap: wrap;
      gap: 0.3rem;
    }

    .paths code {
      font-family: var(--terminal-font-family, var(--cr-font-mono, Consolas, Monaco, monospace));
      font-size: 0.72rem;
      color: var(--cr-code-string);
      background: var(--cr-bg);
      padding: 0.05rem 0.3rem;
      border-radius: 3px;
      word-break: break-all;
    }

    .body {
      padding: 0.45rem var(--cr-sdk-body-pad-x, 0.55rem) var(--cr-sdk-body-pad-x, 0.55rem);
      border-top: 1px solid var(--cr-border);
    }
    ${queueFooterStyles}
    ${sourceBarStyles}
  `;

  constructor() {
    super();
    this.variant = 'muted';
    /** @type {boolean | undefined} */
    this.dictated = undefined;
    this.label = '';
    this.labelHref = '';
    this.sourceTitle = '';
    this.sourceHref = '';
    this.name = '';
    this.paths = [];
    this.open = false;
    this.copyText = '';
    this.createdAt = '';
    this.copied = false;
    this.queued = false;
    this.steerable = false;
    this.steerReady = false;
    this.held = false;
    this.queueCanMoveUp = false;
    this.queueCanMoveDown = false;
    this.running = false;
    this.speakable = false;
    this.speaking = false;
    this.forkable = false;
    this.passable = false;
    this.replyable = false;
    this.passDisabled = false;
    this.passHint = '';
    this.historySeq = 0;
    this.chatId = '';
    this.refCopyable = false;
    this.refCopyDisabled = false;
    this.refCopyHint = '';
    this.refCopied = false;
    this.refCopyFailed = false;
    this._copyResetTimer = 0;
    this._refCopyResetTimer = 0;
    this._speakToken = '';
  }

  connectedCallback() {
    super.connectedCallback();
    this._onLangChanged = () => this.requestUpdate();
    window.addEventListener('cr-lang-changed', this._onLangChanged);
    this._bookmarkUnsubscribe = bookmarkStore.subscribe(() => {
      if (this.refCopyable) this.requestUpdate();
    });
    this._onVoiceSpeaking = (event) => {
      const detail = event?.detail || {};
      if (!this._speakToken || detail.token !== this._speakToken) {
        if (detail.active === false) this.speaking = false;
        return;
      }
      this.speaking = detail.active === true;
    };
    window.addEventListener('cr-voice-speaking', this._onVoiceSpeaking);
  }

  disconnectedCallback() {
    window.removeEventListener('cr-lang-changed', this._onLangChanged);
    this._bookmarkUnsubscribe?.();
    window.removeEventListener('cr-voice-speaking', this._onVoiceSpeaking);
    super.disconnectedCallback();
  }

  /**
   * @param {string} value
   * @returns {string}
   */
  normalizeVariant(value) {
    const allowed = ['ok', 'run', 'err', 'warn', 'thinking', 'status', 'assistant', 'plan', 'muted', 'user'];
    const v = String(value || '').toLowerCase();
    return allowed.includes(v) ? v : 'muted';
  }

  handleToggle(event) {
    this.open = !!event.target.open;
  }

  /**
   * @param {MouseEvent} event
   */
  handleCopyClick(event) {
    event.preventDefault();
    event.stopPropagation();
    void this.copyBlockContent();
  }

  handleCopyRefClick(event) {
    event.preventDefault();
    event.stopPropagation();
    if (this.refCopyDisabled) return;
    void this.copyBlockRef();
  }

  handleForceSendClick(event) {
    event.preventDefault();
    event.stopPropagation();
    this.dispatchEvent(new CustomEvent('cr-sdk-block-force-send', { bubbles: true, composed: true }));
  }

  handleSteerClick(event) {
    event.preventDefault();
    event.stopPropagation();
    this.dispatchEvent(new CustomEvent('cr-sdk-block-steer', { bubbles: true, composed: true }));
  }

  handleMoveClick(event, direction) {
    event.preventDefault();
    event.stopPropagation();
    this.dispatchEvent(new CustomEvent('cr-sdk-block-move', {
      bubbles: true,
      composed: true,
      detail: { direction },
    }));
  }

  handleHoldClick(event) {
    event.preventDefault();
    event.stopPropagation();
    this.dispatchEvent(new CustomEvent('cr-sdk-block-hold', {
      bubbles: true,
      composed: true,
      detail: { held: this.held !== true },
    }));
  }

  handleEditQueuedClick(event) {
    event.preventDefault();
    event.stopPropagation();
    this.dispatchEvent(new CustomEvent('cr-sdk-block-edit-queued', { bubbles: true, composed: true }));
  }

  handleRemoveClick(event) {
    event.preventDefault();
    event.stopPropagation();
    this.dispatchEvent(new CustomEvent('cr-sdk-block-remove', { bubbles: true, composed: true }));
  }

  handleSpeakClick(event) {
    event.preventDefault();
    event.stopPropagation();
    const text = this.getBlockCopyText();
    if (!text) return;
    if (!this._speakToken) this._speakToken = `sdk-block-${Math.random().toString(36).slice(2)}`;
    this.dispatchEvent(
      new CustomEvent('cr-sdk-block-speak', {
        bubbles: true,
        composed: true,
        detail: { text, token: this._speakToken },
      })
    );
  }

  handleForkClick(event) {
    event.preventDefault();
    event.stopPropagation();
    this.dispatchEvent(new CustomEvent('cr-sdk-block-fork', { bubbles: true, composed: true }));
  }

  handlePassClick(event) {
    event.preventDefault();
    event.stopPropagation();
    if (this.passDisabled) return;
    this.dispatchEvent(new CustomEvent('cr-sdk-block-pass', { bubbles: true, composed: true }));
  }

  handleReplyClick(event) {
    event.preventDefault();
    event.stopPropagation();
    this.dispatchEvent(new CustomEvent('cr-sdk-block-reply', { bubbles: true, composed: true }));
  }

  /**
   * @returns {string}
   */
  getBlockCopyText() {
    const explicit = String(this.copyText || '').trim();
    if (explicit) return explicit;

    const md = this.querySelector('.sdk-md[data-raw-md]');
    if (md?.dataset?.rawMd) return md.dataset.rawMd;

    const thinking = this.querySelector('.sdk-rich-thinking-pre');
    if (thinking) return thinking.textContent || '';

    const userBody = this.querySelector('.sdk-rich-user-body');
    if (userBody) return userBody.innerText || '';

    const pres = this.querySelectorAll('pre.sdk-rich-json, pre.sdk-rich-todos');
    if (pres.length > 0) {
      return Array.from(pres)
        .map((node) => node.textContent || '')
        .filter(Boolean)
        .join('\n\n')
        .trimEnd();
    }

    return Array.from(this.children)
      .map((node) => node.innerText || '')
      .join('\n')
      .trimEnd();
  }

  async copyBlockContent() {
    const text = this.getBlockCopyText();
    if (!text) return false;

    const ok = await writeTextToClipboard(text);
    if (!ok) return false;

    this.copied = true;
    if (this._copyResetTimer) window.clearTimeout(this._copyResetTimer);
    this._copyResetTimer = window.setTimeout(() => {
      this.copied = false;
      this._copyResetTimer = 0;
    }, 1500);
    return true;
  }

  async toggleBookmark(event) {
    event.preventDefault();
    event.stopPropagation();
    const result = await bookmarkStore.toggle(String(this.chatId || ''), Number(this.historySeq));
    this.bookmarkFailed = !result.ok && result.error !== 'pending';
    this.requestUpdate();
  }

  renderBookmarkButton() {
    // Same eligibility as copy-ref: a user or agent message that already has a history seq.
    if (!this.refCopyable || !bookmarkStore.isAvailable()) return null;
    const chatId = String(this.chatId || '');
    void bookmarkStore.ensureChat(chatId);
    const saved = bookmarkStore.isSaved(chatId, this.historySeq);
    const label = this.bookmarkFailed
      ? t('bookmarks.saveFailed')
      : t(saved ? 'bookmarks.unsave' : 'bookmarks.save');
    return html`
      <button
        type="button"
        class="action-btn action-btn--bookmark ${saved ? 'is-saved' : ''} ${this.bookmarkFailed ? 'is-error' : ''}"
        title=${label}
        aria-label=${label}
        aria-pressed=${saved ? 'true' : 'false'}
        @click=${this.toggleBookmark}
        @mousedown=${(event) => event.stopPropagation()}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d=${saved
          ? 'M12 17.27 18.18 21l-1.64-7.03L22 9.24l-7.19-.62L12 2 9.19 8.62 2 9.24l5.45 4.73L5.82 21z'
          : 'M12 15.39 8.24 17.66l1-4.28-3.32-2.88 4.38-.38L12 6.09l1.71 4.04 4.38.38-3.32 2.88 1 4.28M22 9.24l-7.19-.62L12 2 9.19 8.62 2 9.24l5.45 4.73L5.82 21 12 17.27 18.18 21l-1.64-7.03z'}/></svg>
      </button>`;
  }

  resetRefCopyFeedback(copied, failed) {
    this.refCopied = copied;
    this.refCopyFailed = failed;
    if (this._refCopyResetTimer) window.clearTimeout(this._refCopyResetTimer);
    this._refCopyResetTimer = window.setTimeout(() => {
      this.refCopied = false;
      this.refCopyFailed = false;
      this._refCopyResetTimer = 0;
    }, 1500);
  }

  async copyBlockRef() {
    const result = await writeChatMessageRef(
      {
        variant: this.variant,
        historySeq: this.historySeq,
        chatId: this.chatId,
        queued: this.queued === true,
        running: this.running === true,
      },
      writeTextToClipboard,
    );
    if (result.ok) {
      this.resetRefCopyFeedback(true, false);
      return true;
    }
    if (result.reason === 'clipboard') {
      this.resetRefCopyFeedback(false, true);
    }
    return false;
  }

  getTimestampMeta() {
    const raw = String(this.createdAt || '').trim();
    if (!raw) return null;
    const date = new Date(raw);
    if (!Number.isFinite(date.getTime())) return null;
    return {
      label: formatChatTimestamp(date, t('sdkBlock.yesterday')),
      title: date.toISOString(),
    };
  }

  willUpdate() {
    // Lets the source strip and the card join into one shape (square top corners).
    this.toggleAttribute('has-source', !!(String(this.sourceTitle || '').trim() || String(this.sourceHref || '').trim()));
  }

  badgeTone(variant) {
    if (variant === 'user') {
      if (this.classList.contains('sdk-rich-block--origin-operator')) return 'warn';
      if (this.matches('[class*="sdk-rich-block--origin-"]:not(.sdk-rich-block--decision-answer)')) return 'status';
    }
    return ({ ok: 'success', thinking: 'success', run: 'warn', err: 'error', assistant: 'info', user: 'info' })[variant] || variant;
  }

  render() {
    const variant = this.normalizeVariant(this.variant);
    const badge = this.queued && this.held ? 'warn' : variant;
    const paths = Array.isArray(this.paths) ? this.paths : [];
    const timestamp = this.getTimestampMeta();
    const copyLabel = this.copied ? t('sdkBlock.copied') : t('sdkBlock.copyContent');
    const copyRefLabel = this.refCopyFailed
      ? t('sdkBlock.copyRefFailed')
      : this.refCopied
        ? t('sdkBlock.copyRefCopied')
        : this.refCopyDisabled
          ? (this.refCopyHint || t('sdkBlock.copyRefNeedsSavedHistory'))
          : t('sdkBlock.copyRef');
    return html`
      ${renderSourceBar(this)}
      <details class="cr-disclosure" ?open=${this.open} @toggle=${this.handleToggle}>
        <summary>
          <span class="summary-main ${this.label ? 'has-label' : ''}">
            ${this.label ? html`<cr-badge class="badge ${badge}" tone=${this.badgeTone(badge)}>${this.labelHref ? html`<a href=${this.labelHref}>${this.label}</a>` : this.label}</cr-badge>` : null}
            ${this.dictated
              ? html`<span class="dictated" role="img" title=${t('voice.dictatedDraft')} aria-label=${t('voice.dictatedDraft')}
                  ><svg viewBox="0 0 24 24" aria-hidden="true"
                    ><path fill="currentColor" d="M12 2A3 3 0 0 1 15 5V11A3 3 0 0 1 12 14A3 3 0 0 1 9 11V5A3 3 0 0 1 12 2M19 11C19 14.53 16.39 17.44 13 17.93V21H11V17.93C7.61 17.44 5 14.53 5 11H7A5 5 0 0 0 12 16A5 5 0 0 0 17 11H19Z"
                  /></svg></span
                >`
              : null}
            ${this.running
              ? html`<span class="spinner" aria-hidden="true"
                  ><svg viewBox="0 0 24 24" aria-hidden="true"
                    ><path fill="currentColor" d="M12 4V2a10 10 0 0 1 0 20V20a8 8 0 0 0 0-16Z"
                  /></svg></span
                >`
              : null}
            ${this.name ? html`<span class="name">${this.name}</span>` : null}
            ${paths.length > 0
              ? html`<span class="paths">${paths.map((p) => html`<code>${p}</code>`)}</span>`
              : null}
          </span>
          ${timestamp
            ? html`<time class="timestamp" datetime=${timestamp.title} title=${timestamp.title}
                >${timestamp.label}</time
              >`
            : null}
          <span class="summary-actions">
            <button
              type="button"
              class="copy-btn ${this.copied ? 'is-copied' : ''}"
              title=${copyLabel}
              aria-label=${copyLabel}
              @click=${this.handleCopyClick}
              @mousedown=${(event) => event.stopPropagation()}
            >
              ${this.copied
                ? html`<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M21 7L9 19l-5.5-5.5 1.41-1.41L9 16.17 19.59 5.59 21 7z"/></svg>`
                : html`<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M19 21H8V7H19M19 5H8A2 2 0 0 0 6 7V21A2 2 0 0 0 8 23H19A2 2 0 0 0 21 21V7A2 2 0 0 0 19 5M16 1H4A2 2 0 0 0 2 3V17H4V3H16V1Z"/></svg>`}
            </button>
            ${this.renderBookmarkButton()}
            ${this.refCopyable || this.refCopyDisabled
              ? html`
                  <button
                    type="button"
                    class="action-btn action-btn--copy-ref ${this.refCopied ? 'is-copied' : ''} ${this.refCopyFailed ? 'is-error' : ''}"
                    ?disabled=${this.refCopyDisabled}
                    title=${copyRefLabel}
                    aria-label=${copyRefLabel}
                    @click=${this.handleCopyRefClick}
                    @mousedown=${(event) => event.stopPropagation()}
                  >
                    ${this.refCopied
                      ? html`<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M21 7L9 19l-5.5-5.5 1.41-1.41L9 16.17 19.59 5.59 21 7z"/></svg>`
                      : html`<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M10.59 13.41c.41.39.41 1.03 0 1.42-.39.39-1.03.39-1.42 0a5.003 5.003 0 0 1 0-7.07l3.54-3.54a5.003 5.003 0 0 1 7.07 0 5.003 5.003 0 0 1 0 7.07l-1.49 1.49c.01-.82-.12-1.64-.4-2.42l.47-.48a2.982 2.982 0 0 0 0-4.24 2.982 2.982 0 0 0-4.24 0l-3.53 3.53a2.982 2.982 0 0 0 0 4.24m2.82-4.24c.39-.39 1.03-.39 1.42 0a5.003 5.003 0 0 1 0 7.07l-3.54 3.54a5.003 5.003 0 0 1-7.07 0 5.003 5.003 0 0 1 0-7.07l1.49-1.49c-.01.82.12 1.64.4 2.43l-.47.47a2.982 2.982 0 0 0 0 4.24 2.982 2.982 0 0 0 4.24 0l3.53-3.53a2.982 2.982 0 0 0 0-4.24.973.973 0 0 1 0-1.42Z"/></svg>`}
                  </button>`
              : null}
            ${this.speakable
              ? html`
                  <button
                    type="button"
                    class="action-btn action-btn--speak ${this.speaking ? 'is-speaking' : ''}"
                    title=${this.speaking ? t('sdkBlock.stopReading') : t('sdkBlock.readAloud')}
                    aria-label=${this.speaking ? t('sdkBlock.stopReading') : t('sdkBlock.readAloud')}
                    @click=${this.handleSpeakClick}
                    @mousedown=${(event) => event.stopPropagation()}
                  >
                    ${this.speaking
                      ? html`<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M6 6h12v12H6z"/></svg>`
                      : html`<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4-.91 7-4.49 7-8.77s-3-7.86-7-8.77M16.5 12c0-1.77-1-3.29-2.5-4.03v8.05c1.5-.74 2.5-2.25 2.5-4.02M3 9v6h4l5 5V4L7 9H3z"/></svg>`}
                  </button>`
              : null}
            ${this.forkable
              ? html`
                  <button
                    type="button"
                    class="action-btn action-btn--fork"
                    title=${t('sdkBlock.forkFromHere')}
                    aria-label=${t('sdkBlock.forkFromHere')}
                    @click=${this.handleForkClick}
                    @mousedown=${(event) => event.stopPropagation()}
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M6,2A3,3 0 0,1 9,5C9,6.28 8.19,7.38 7.06,7.81C7.15,8.27 7.39,8.83 8,9.63C9,10.92 11,12.83 12,14.17C13,12.83 15,10.92 16,9.63C16.61,8.83 16.85,8.27 16.94,7.81C15.81,7.38 15,6.28 15,5A3,3 0 0,1 18,2A3,3 0 0,1 21,5C21,6.32 20.14,7.45 18.95,7.85C18.87,8.37 18.64,9 18,9.83C17,11.17 15,13.08 14,14.38C13.39,15.17 13.15,15.73 13.06,16.19C14.19,16.62 15,17.72 15,19A3,3 0 0,1 12,22A3,3 0 0,1 9,19C9,17.72 9.81,16.62 10.94,16.19C10.85,15.73 10.61,15.17 10,14.38C9,13.08 7,11.17 6,9.83C5.36,9 5.13,8.37 5.05,7.85C3.86,7.45 3,6.32 3,5A3,3 0 0,1 6,2M6,4A1,1 0 0,0 5,5A1,1 0 0,0 6,6A1,1 0 0,0 7,5A1,1 0 0,0 6,4M18,4A1,1 0 0,0 17,5A1,1 0 0,0 18,6A1,1 0 0,0 19,5A1,1 0 0,0 18,4M12,18A1,1 0 0,0 11,19A1,1 0 0,0 12,20A1,1 0 0,0 13,19A1,1 0 0,0 12,18Z"/></svg>
                  </button>`
              : null}
            ${this.passable || this.passDisabled
              ? html`
                  <button
                    type="button"
                    class="action-btn action-btn--pass"
                    ?disabled=${this.passDisabled}
                    title=${this.passDisabled ? (this.passHint || t('sdkBlock.passNeedsSavedHistory')) : t('sdkBlock.passToChild')}
                    aria-label=${this.passDisabled ? (this.passHint || t('sdkBlock.passNeedsSavedHistory')) : t('sdkBlock.passToChild')}
                    @click=${this.handlePassClick}
                    @mousedown=${(event) => event.stopPropagation()}
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M4 11v2h12l-5.5 5.5 1.42 1.42L19.84 12l-7.92-7.92L10.5 5.5 16 11H4z"/></svg>
                  </button>`
              : null}
            ${this.replyable
              ? html`
                  <button
                    type="button"
                    class="action-btn action-btn--reply"
                    ?disabled=${this.passDisabled}
                    title=${this.passDisabled ? (this.passHint || t('sdkBlock.passNeedsSavedHistory')) : t('sdkBlock.replyToParent')}
                    aria-label=${this.passDisabled ? (this.passHint || t('sdkBlock.passNeedsSavedHistory')) : t('sdkBlock.replyToParent')}
                    @click=${this.handleReplyClick}
                    @mousedown=${(event) => event.stopPropagation()}
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M20 11v2H8l5.5 5.5-1.42 1.42L4.16 12l7.92-7.92L13.5 5.5 8 11h12z"/></svg>
                  </button>`
              : null}
          </span>
        </summary>
        <div class="body"><slot></slot></div>
      </details>
      ${this.queued ? renderQueueFooter(this) : null}
    `;
  }
}

if (!customElements.get('cr-sdk-block')) {
  customElements.define('cr-sdk-block', CrSdkBlock);
}
