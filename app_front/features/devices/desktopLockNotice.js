import { LitElement, css, html, nothing } from 'lit';
import '../../components/ui/cr-alert.js';
import '../../components/ui/cr-bar-button.js';
import { apiFetchJson } from '../../core/api/runtime.js';
import { t } from '../../i18n/index.js';
import { chats } from '../chat/state/chatRuntimeState.js';
import { publishDesktopAgentState } from './desktopAgentState.js';

/**
 * Shown by a waiting card while an agent controls the computer: approvals are refused then
 * (lib/desktop/agent-lock.js), so the card says why, who controls it and offers the owner's own Pause.
 */
export class CrDesktopLockNotice extends LitElement {
  static properties = {
    lock: { attribute: false },
    chatId: { type: String, attribute: 'chat-id' },
    noOpen: { type: Boolean, attribute: 'no-open' },
    _busy: { state: true },
    _failed: { state: true },
  };

  static styles = css`
    :host { display: block; min-width: 0; }
    .row { display: flex; flex-wrap: wrap; gap: var(--cr-space-2); margin-top: var(--cr-space-2); }
  `;

  constructor() {
    super();
    /** @type {ReturnType<typeof import('./desktopAgentState.js').desktopLockView> | null} */
    this.lock = null;
    this.chatId = '';
    this.noOpen = false;
    this._busy = false;
    this._failed = false;
  }

  async _pause() {
    if (this._busy) return;
    this._busy = true;
    this._failed = false;
    try {
      const body = await apiFetchJson('/api/desktop/agent/pause', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, 'postDesktopAgentpause');
      if (body?.ok) publishDesktopAgentState(body);
      else this._failed = true;
    } catch {
      this._failed = true;
    }
    this._busy = false;
  }

  async _open(chatId) {
    this.dispatchEvent(new CustomEvent('cr-lock-open-chat', { bubbles: true, composed: true }));
    try {
      const { openChatById } = await import('../chat/services/chatSelection.js');
      await openChatById(chatId);
    } catch {
      const { crAlert } = await import('../../lib/crDialogs.js');
      await crAlert(t('chat.openChatMissing'));
    }
  }

  render() {
    const lock = this.lock;
    if (!lock?.locked) return nothing;
    const other = lock.chatId && lock.chatId !== this.chatId ? lock.chatId : '';
    const title = other ? chats.find((chat) => chat.id === other)?.title || '' : '';
    const text = lock.releasing ? t('desktop.lockReleasing')
      : title ? t('desktop.lockByChat', { chat: title }) : t('desktop.lockByAgent');
    return html`<cr-alert tone="warn" role="status" data-desktop-lock-notice>
      ${text}
      ${lock.releasing ? nothing : html`<div class="row">
        ${lock.canPause ? html`<cr-bar-button data-action="lock-pause" ?disabled=${this._busy} @click=${() => { void this._pause(); }}>${t('desktop.lockPause')}</cr-bar-button>` : nothing}
        ${other && !this.noOpen ? html`<cr-bar-button data-action="lock-open-chat" @click=${() => { void this._open(other); }}>${t('desktop.lockOpenChat')}</cr-bar-button>` : nothing}
      </div>`}
      ${this._failed ? html`<div>${t('desktop.lockPauseFailed')}</div>` : nothing}
    </cr-alert>`;
  }
}

if (!customElements.get('cr-desktop-lock-notice')) customElements.define('cr-desktop-lock-notice', CrDesktopLockNotice);
