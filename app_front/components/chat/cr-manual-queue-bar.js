import { LitElement, css, html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import {
  CHAT_MANUAL_QUEUE_STORAGE_PREFIX,
  MANUAL_QUEUE_CHANGED_EVENT,
  moveManualQueueItem,
  readManualQueue,
  removeManualQueueItem,
} from '../../features/chat/chatManualQueue.js';
import { stripVoiceDictationMarker } from '../../../lib/voice-dictation-marker.js';
import { stripScreenshotMarkers } from '../../features/chat/history/services/inlineImages.js';

/**
 * Compact collapsible tray above the chat send bar holding messages queued manually
 * by the user. Items here are never auto-sent when the model becomes idle — the user
 * triggers Send, Edit (recall to input), Reorder, or Remove explicitly.
 */
export class CrManualQueueBar extends LitElement {
  static properties = {
    chatId: { type: String, attribute: 'chat-id' },
    _items: { state: true },
    _collapsed: { state: true },
  };

  static styles = css`
    :host {
      display: block;
      flex-shrink: 0;
    }
    :host([hidden]) {
      display: none;
    }
    .tray {
      margin: var(--cr-space-1) var(--chat-stream-inset-x, 0);
      border: 1px solid var(--cr-border-strong);
      border-radius: var(--cr-radius-sm);
      background: var(--cr-surface);
      color: var(--cr-text);
      overflow: hidden;
    }
    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--cr-space-2);
      width: 100%;
      padding: var(--cr-space-1) var(--cr-space-2);
      border: 0;
      background: transparent;
      color: inherit;
      font: inherit;
      font-size: var(--cr-font-size-xs);
      cursor: pointer;
      text-align: left;
    }
    .header:hover {
      background: var(--cr-surface-hover);
    }
    .header-left {
      display: flex;
      align-items: center;
      gap: var(--cr-space-1);
      min-width: 0;
    }
    .header-icon {
      display: inline-flex;
      width: 0.95rem;
      height: 0.95rem;
      flex-shrink: 0;
      color: var(--cr-accent);
    }
    .header-title {
      font-weight: 600;
      white-space: nowrap;
    }
    .header-hint {
      color: var(--cr-text-muted);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .chevron {
      display: inline-flex;
      width: 1rem;
      height: 1rem;
      flex-shrink: 0;
      color: var(--cr-text-muted);
      transition: transform var(--cr-transition);
    }
    .chevron.is-collapsed {
      transform: rotate(180deg);
    }
    .list {
      display: flex;
      flex-direction: column;
      border-top: 1px solid var(--cr-border);
      max-height: 9.5rem;
      overflow-y: auto;
    }
    .row {
      display: flex;
      align-items: center;
      gap: var(--cr-space-2);
      padding: var(--cr-space-1) var(--cr-space-2);
      border-bottom: 1px solid var(--cr-border);
      background: var(--cr-bg);
      font-size: var(--cr-font-size-sm);
    }
    .row:last-child {
      border-bottom: 0;
    }
    .index {
      flex-shrink: 0;
      font-size: var(--cr-font-size-xs);
      color: var(--cr-text-muted);
      font-variant-numeric: tabular-nums;
      min-width: 1.25rem;
    }
    .preview-wrap {
      flex: 1 1 auto;
      min-width: 0;
      display: flex;
      align-items: center;
      gap: var(--cr-space-1);
    }
    .preview {
      flex: 1 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--cr-text);
    }
    .badge {
      flex-shrink: 0;
      display: inline-flex;
      align-items: center;
      gap: 0.15rem;
      padding: 0 0.3rem;
      border-radius: var(--cr-radius-sm);
      border: 1px solid var(--cr-border);
      background: var(--cr-surface);
      color: var(--cr-text-muted);
      font-size: var(--cr-font-size-xs);
      line-height: 1.35;
    }
    .badge svg {
      width: 0.72rem;
      height: 0.72rem;
    }
    .actions {
      flex-shrink: 0;
      display: inline-flex;
      align-items: center;
      gap: 0.2rem;
    }
    .action-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.2rem;
      min-width: 1.65rem;
      height: 1.65rem;
      padding: 0 0.3rem;
      border: 1px solid var(--cr-border);
      border-radius: var(--cr-radius-sm);
      background: var(--cr-surface);
      color: var(--cr-text);
      font: inherit;
      font-size: var(--cr-font-size-xs);
      cursor: pointer;
      transition: background var(--cr-transition), border-color var(--cr-transition), color var(--cr-transition);
    }
    .action-btn:hover:not(:disabled) {
      border-color: var(--cr-border-strong);
      background: var(--cr-surface-hover);
    }
    .action-btn:disabled {
      opacity: 0.38;
      cursor: default;
    }
    .action-btn svg {
      width: 0.9rem;
      height: 0.9rem;
      flex-shrink: 0;
    }
    .action-btn--send {
      background: var(--cr-primary);
      border-color: var(--cr-primary-hover);
      color: var(--cr-text-inverse);
      padding: 0 0.45rem;
      font-weight: 600;
    }
    .action-btn--send:hover:not(:disabled) {
      background: var(--cr-primary-hover);
      border-color: var(--cr-primary-hover);
    }
    .action-btn--remove:hover:not(:disabled) {
      color: var(--cr-error);
      border-color: var(--cr-error);
    }
    @media (max-width: 520px) {
      .header-hint {
        display: none;
      }
      .send-label {
        display: none;
      }
      .action-btn--send {
        padding: 0 0.3rem;
      }
    }
  `;

  constructor() {
    super();
    this.chatId = '';
    /** @type {import('../../features/chat/chatManualQueue.js').ManualQueueItem[]} */
    this._items = [];
    this._collapsed = false;
    this._onQueueChanged = (/** @type {any} */ event) => {
      if (event?.detail?.chatId !== this.chatId) return;
      const next = Array.isArray(event.detail.items) ? event.detail.items : readManualQueue(this.chatId);
      if (next.length > this._items.length) this._collapsed = false;
      this._items = next;
      this._syncHidden();
    };
    this._onStorage = (/** @type {StorageEvent} */ event) => {
      if (!this.chatId) return;
      if (event.key !== CHAT_MANUAL_QUEUE_STORAGE_PREFIX + this.chatId) return;
      this._items = readManualQueue(this.chatId);
      this._syncHidden();
    };
  }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener(MANUAL_QUEUE_CHANGED_EVENT, this._onQueueChanged);
    window.addEventListener('storage', this._onStorage);
    this._reload();
  }

  disconnectedCallback() {
    window.removeEventListener(MANUAL_QUEUE_CHANGED_EVENT, this._onQueueChanged);
    window.removeEventListener('storage', this._onStorage);
    super.disconnectedCallback();
  }

  updated(changed) {
    if (changed.has('chatId')) this._reload();
  }

  _reload() {
    this._items = this.chatId ? readManualQueue(this.chatId) : [];
    this._syncHidden();
  }

  _syncHidden() {
    this.hidden = this._items.length === 0;
  }

  _toggleCollapsed() {
    this._collapsed = !this._collapsed;
  }

  /**
   * @param {import('../../features/chat/chatManualQueue.js').ManualQueueItem} item
   */
  _formatPreview(item) {
    const raw = String(item?.text || item?.rawText || '').trim();
    const cleaned = stripScreenshotMarkers(stripVoiceDictationMarker(raw)).replace(/\s+/g, ' ').trim();
    if (cleaned) return cleaned;
    if (item?.attachmentPaths?.length > 0) {
      return t('sendBar.manualQueueAttachmentOnly', { count: item.attachmentPaths.length });
    }
    if (item?.pageSelectionContext) return t('sendBar.manualQueuePageSelectionOnly');
    return raw;
  }

  /**
   * @param {import('../../features/chat/chatManualQueue.js').ManualQueueItem} item
   */
  _handleSend(item) {
    this.dispatchEvent(new CustomEvent('cr-manual-queue-send', {
      bubbles: true,
      composed: true,
      detail: { item },
    }));
  }

  /**
   * @param {import('../../features/chat/chatManualQueue.js').ManualQueueItem} item
   */
  _handleEdit(item) {
    this.dispatchEvent(new CustomEvent('cr-manual-queue-edit', {
      bubbles: true,
      composed: true,
      detail: { item },
    }));
  }

  /**
   * @param {string} itemId
   * @param {'up' | 'down'} direction
   */
  _handleMove(itemId, direction) {
    if (!this.chatId) return;
    moveManualQueueItem(this.chatId, itemId, direction);
  }

  /**
   * @param {string} itemId
   */
  _handleRemove(itemId) {
    if (!this.chatId) return;
    removeManualQueueItem(this.chatId, itemId);
  }

  render() {
    if (this._items.length === 0) return nothing;
    const count = this._items.length;
    const last = count - 1;
    return html`
      <div class="tray" role="region" aria-label=${t('sendBar.manualQueueTitle', { count })}>
        <button
          type="button"
          class="header"
          aria-expanded=${String(!this._collapsed)}
          @click=${this._toggleCollapsed}
        >
          <span class="header-left">
            <span class="header-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24"><path fill="currentColor" d="M3 10h11v2H3v-2m0-4h11v2H3V6m0 8h7v2H3v-2m13-1v8l6-4-6-4z"/></svg>
            </span>
            <span class="header-title">${t('sendBar.manualQueueTitle', { count })}</span>
            <span class="header-hint">· ${t('sendBar.manualQueueHint')}</span>
          </span>
          <span class="chevron ${this._collapsed ? 'is-collapsed' : ''}" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path fill="currentColor" d="M7.41 8.59 12 13.17l4.59-4.58L18 10l-6 6-6-6z"/></svg>
          </span>
        </button>
        ${this._collapsed
          ? nothing
          : html`
              <div class="list">
                ${this._items.map((item, idx) => {
                  const preview = this._formatPreview(item);
                  const attachCount = Array.isArray(item.attachmentPaths) ? item.attachmentPaths.length : 0;
                  return html`
                    <div class="row">
                      <span class="index">#${idx + 1}</span>
                      <div class="preview-wrap" title=${stripVoiceDictationMarker(item.text) || preview}>
                        <span class="preview">${preview}</span>
                        ${attachCount > 0
                          ? html`
                              <span class="badge" title=${t('sendBar.manualQueueAttachmentsCount', { count: attachCount })}>
                                <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M16.5 6v11.5a4 4 0 0 1-8 0V5a2.5 2.5 0 0 1 5 0v10.5a1 1 0 0 1-2 0V6H10v9.5a2.5 2.5 0 0 0 5 0V5a4 4 0 0 0-8 0v12.5a5.5 5.5 0 0 0 11 0V6h-1.5z"/></svg>
                                <span>${attachCount}</span>
                              </span>`
                          : nothing}
                      </div>
                      <div class="actions">
                        ${count > 1
                          ? html`
                              <button
                                type="button"
                                class="action-btn"
                                ?disabled=${idx === 0}
                                title=${t('sdkBlock.moveQueuedUp')}
                                aria-label=${t('sdkBlock.moveQueuedUp')}
                                @click=${() => this._handleMove(item.id, 'up')}
                              >
                                <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M7.41 15.41 12 10.83l4.59 4.58L18 14l-6-6-6 6z"/></svg>
                              </button>
                              <button
                                type="button"
                                class="action-btn"
                                ?disabled=${idx === last}
                                title=${t('sdkBlock.moveQueuedDown')}
                                aria-label=${t('sdkBlock.moveQueuedDown')}
                                @click=${() => this._handleMove(item.id, 'down')}
                              >
                                <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M7.41 8.59 12 13.17l4.59-4.58L18 10l-6 6-6-6z"/></svg>
                              </button>`
                          : nothing}
                        <button
                          type="button"
                          class="action-btn"
                          title=${t('sendBar.manualQueueEdit')}
                          aria-label=${t('sendBar.manualQueueEdit')}
                          @click=${() => this._handleEdit(item)}
                        >
                          <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>
                        </button>
                        <button
                          type="button"
                          class="action-btn action-btn--send"
                          title=${t('sendBar.manualQueueSendNow')}
                          aria-label=${t('sendBar.manualQueueSendNow')}
                          @click=${() => this._handleSend(item)}
                        >
                          <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M2 21l21-9L2 3v7l15 2-15 2v7z"/></svg>
                          <span class="send-label">${t('sendBar.send')}</span>
                        </button>
                        <button
                          type="button"
                          class="action-btn action-btn--remove"
                          title=${t('sendBar.manualQueueRemove')}
                          aria-label=${t('sendBar.manualQueueRemove')}
                          @click=${() => this._handleRemove(item.id)}
                        >
                          <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M9 3v1H4v2h1v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V6h1V4h-5V3H9zm0 5h2v10H9V8zm4 0h2v10h-2V8z"/></svg>
                        </button>
                      </div>
                    </div>
                  `;
                })}
              </div>
            `}
      </div>
    `;
  }
}

if (!customElements.get('cr-manual-queue-bar')) {
  customElements.define('cr-manual-queue-bar', CrManualQueueBar);
}
