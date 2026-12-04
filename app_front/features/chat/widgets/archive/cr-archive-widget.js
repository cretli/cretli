import { LitElement, css, html, nothing } from 'lit';
import { t } from '../../../../i18n/index.js';
import '../../../../components/ui/cr-bar-button.js';
import { isForkSubtreeBusy } from '../../../../../lib/chat-tree.js';
import { buildArchiveWidgetModel } from '../../../../../lib/chat-widgets/types/archive.js';

/**
 * Live `archive` chat widget: shows the current archive/completion state of a chat and offers
 * explicit human actions (Archive now, Verify completion via Completion Archivist, Postpone
 * auto-archive when a countdown is running, or Restore when already archived).
 */
export class CrArchiveWidget extends LitElement {
  static properties = {
    chatId: { type: String, attribute: 'chat-id' },
    targetChatId: { type: String, attribute: 'target-chat-id' },
    reason: { type: String },
    autoArchive: { type: Boolean, attribute: 'auto-archive' },
    _busyAction: { state: true },
    _error: { state: true },
    _tick: { state: true },
  };

  static styles = css`
    :host { display: block; min-width: 0; font-size: var(--cr-font-size-md, 0.85rem); }
    .archive-card { display: flex; flex-direction: column; gap: var(--cr-space-2); min-width: 0; }
    .head { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--cr-space-2); min-width: 0; }
    .title { flex: 1 1 10rem; min-width: 0; overflow-wrap: anywhere; color: var(--cr-text); font-weight: 600; }
    .chip {
      display: inline-block;
      padding: 0 var(--cr-space-2);
      border: 1px solid var(--cr-border-strong);
      border-radius: var(--cr-radius-lg);
      font-size: var(--cr-font-size-xs, 0.72rem);
      color: var(--cr-text-muted);
      white-space: nowrap;
    }
    .chip[data-tone='success'] { color: var(--cr-success); border-color: var(--cr-success); }
    .chip[data-tone='warn'] { color: var(--cr-warning, #cca700); border-color: var(--cr-warning, #cca700); }
    .reason { margin: 0; color: var(--cr-text); overflow-wrap: anywhere; }
    .muted { margin: 0; color: var(--cr-text-muted); font-size: var(--cr-font-size-sm, 0.8rem); }
    .error { margin: 0; color: var(--cr-error); font-size: var(--cr-font-size-sm, 0.8rem); }
    .actions { display: flex; flex-wrap: wrap; gap: var(--cr-space-2); }
  `;

  constructor() {
    super();
    this.chatId = '';
    this.targetChatId = '';
    this.reason = '';
    this.autoArchive = false;
    this._busyAction = '';
    this._error = '';
    this._tick = 0;
    /** @type {{ chats: any[], hasLiveHarnessWork: Function, resolveCountdown: Function, getSidebarChatStateMeta: Function } | null} */
    this._runtime = null;
    this._onChatsChanged = () => { this._tick += 1; };
  }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('cretli:chats-changed', this._onChatsChanged);
    void this._loadRuntime();
  }

  disconnectedCallback() {
    window.removeEventListener('cretli:chats-changed', this._onChatsChanged);
    super.disconnectedCallback();
  }

  async _loadRuntime() {
    if (this._runtime) return;
    try {
      const [runtimeMod, statusMod, visualMod, sidebarMod] = await Promise.all([
        import('../../state/chatRuntimeState.js'),
        import('../../chatStatusMeta.js'),
        import('../../../sidebar/sidebarChatRowVisualPatch.js'),
        import('../../services/chatSidebarHooks.js'),
      ]);
      this._runtime = {
        chats: runtimeMod.chats,
        hasLiveHarnessWork: statusMod.hasLiveHarnessWork,
        resolveCountdown: visualMod.resolveChatFamilyArchiveCountdown,
        getSidebarChatStateMeta: sidebarMod.getSidebarChatStateMeta,
      };
      this._tick += 1;
    } catch {
      // Leave runtime unset; the card falls back gracefully.
    }
  }

  _resolveTargetId() {
    return String(this.targetChatId || this.chatId || '').trim();
  }

  _findChat() {
    const id = this._resolveTargetId();
    const list = this._runtime?.chats;
    if (!id || !Array.isArray(list)) return null;
    return list.find((entry) => entry && entry.id === id) || null;
  }

  async _onArchive() {
    const id = this._resolveTargetId();
    if (!id || this._busyAction) return;
    this._busyAction = 'archive';
    this._error = '';
    try {
      const { requestArchiveChat } = await import('../../services/chatDeleteArchive.js');
      await requestArchiveChat(id);
    } catch (err) {
      this._error = err instanceof Error ? err.message : t('chatWidgets.archive.actionError');
    } finally {
      this._busyAction = '';
      this._tick += 1;
    }
  }

  async _onRestore() {
    const id = this._resolveTargetId();
    if (!id || this._busyAction) return;
    this._busyAction = 'restore';
    this._error = '';
    try {
      const { requestRestoreChat } = await import('../../services/chatDeleteArchive.js');
      await requestRestoreChat(id);
    } catch (err) {
      this._error = err instanceof Error ? err.message : t('chatWidgets.archive.actionError');
    } finally {
      this._busyAction = '';
      this._tick += 1;
    }
  }

  async _onCheckCompletion() {
    const id = this._resolveTargetId();
    if (!id || this._busyAction) return;
    this._error = '';
    const [{ checkChatCompletion }, { finishArchivedChat }] = await Promise.all([
      import('../../services/chatCompletionCheck.js'),
      import('../../services/chatDeleteArchive.js'),
    ]);
    await checkChatCompletion(id, (archivedId, stamp) => {
      finishArchivedChat(archivedId, stamp);
      this._tick += 1;
    }, { mode: 'immediate' });
  }

  async _onPostpone() {
    const chat = this._findChat();
    if (!chat || this._busyAction) return;
    this._busyAction = 'postpone';
    this._error = '';
    const previous = chat.autoArchivePostponedAt;
    chat.autoArchivePostponedAt = new Date().toISOString();
    try {
      const api = await import('../../../../core/api/index.js');
      const result = await api.postChatArchivePostpone(chat.id);
      if (result?.ok) {
        if (result.autoArchivePostponedAt) chat.autoArchivePostponedAt = result.autoArchivePostponedAt;
      } else {
        if (previous) chat.autoArchivePostponedAt = previous;
        else delete chat.autoArchivePostponedAt;
        this._error = String(result?.error || t('chatWidgets.archive.actionError'));
      }
    } catch (err) {
      if (previous) chat.autoArchivePostponedAt = previous;
      else delete chat.autoArchivePostponedAt;
      this._error = err instanceof Error ? err.message : t('chatWidgets.archive.actionError');
    } finally {
      this._busyAction = '';
      this._tick += 1;
    }
  }

  render() {
    void this._tick;
    const targetId = this._resolveTargetId();
    const chat = this._findChat();
    const rt = this._runtime;
    const busy = chat && rt ? isForkSubtreeBusy(rt.chats, chat.id, rt.hasLiveHarnessWork) : false;
    const countdown = chat && rt ? rt.resolveCountdown(chat, rt.getSidebarChatStateMeta) : null;
    const model = buildArchiveWidgetModel(chat, {
      chatId: targetId,
      reason: this.reason,
      busy,
      countdownLabel: countdown?.label || '',
    });

    if (!model.found) {
      return html`<div class="archive-card">
        <div class="head">
          <span class="title">${t('chatWidgets.archive.title')}</span>
        </div>
        <p class="muted">${t('chatWidgets.archive.notFound')}</p>
      </div>`;
    }

    const statusLabel = model.archived
      ? t('chatWidgets.archive.statusArchived')
      : (model.pinned
        ? t('chatWidgets.archive.statusPinned')
        : (model.busy ? t('chatWidgets.archive.statusBusy') : t('chatWidgets.archive.statusReady')));
    const statusTone = model.archived ? 'success' : (model.countdownLabel ? 'warn' : '');

    return html`<div class="archive-card" data-chat-id=${model.chatId} data-archived=${model.archived ? 'true' : 'false'}>
      <div class="head">
        <span class="title">${model.title}</span>
        <span class="chip" data-tone=${statusTone}>${statusLabel}</span>
        ${model.countdownLabel ? html`<span class="chip" data-tone="warn">${t('chatWidgets.archive.countdownChip', { time: model.countdownLabel })}</span>` : nothing}
      </div>
      ${model.reason ? html`<p class="reason">${model.reason}</p>` : nothing}
      ${model.pinned ? html`<p class="muted">${t('chatWidgets.archive.pinnedHint')}</p>` : nothing}
      ${model.busy && !model.archived ? html`<p class="muted">${t('chatWidgets.archive.busyHint')}</p>` : nothing}
      ${this._error ? html`<p class="error" role="alert">${this._error}</p>` : nothing}
      <div class="actions">
        ${model.canArchive ? html`<cr-bar-button variant="primary" ?disabled=${Boolean(this._busyAction)} @click=${() => this._onArchive()}>${t('chatWidgets.archive.archiveNow')}</cr-bar-button>` : nothing}
        ${model.canAssess ? html`<cr-bar-button ?disabled=${Boolean(this._busyAction)} @click=${() => this._onCheckCompletion()}>${t('chatWidgets.archive.checkCompletion')}</cr-bar-button>` : nothing}
        ${model.countdownLabel && !model.archived ? html`<cr-bar-button ?disabled=${Boolean(this._busyAction)} @click=${() => this._onPostpone()}>${t('chat.archiveNoticePostpone')}</cr-bar-button>` : nothing}
        ${model.canRestore ? html`<cr-bar-button ?disabled=${Boolean(this._busyAction)} @click=${() => this._onRestore()}>${t('chat.restore')}</cr-bar-button>` : nothing}
      </div>
    </div>`;
  }
}

if (!customElements.get('cr-archive-widget')) {
  customElements.define('cr-archive-widget', CrArchiveWidget);
}
