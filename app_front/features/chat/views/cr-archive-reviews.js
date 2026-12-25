import { LitElement, html, css } from 'lit';
import { t } from '../../../i18n/index.js';
import { apiFetchJson } from '../../../core/api/runtime.js';
import { completionReason } from '../services/chatCompletionCheck.js';

const views = new Set();
let rows = [];
let timer;
let revision = 0;

function publish(next) {
  rows = next;
  for (const view of views) view.requestUpdate();
}

async function refresh() {
  if (document.hidden) return;
  const current = ++revision;
  try {
    const response = await apiFetchJson('/api/chat-archivist/pending', { cache: 'no-store' }, 'chatArchivist');
    if (response?.ok && current === revision) publish(response.pending);
  } catch { /* Retry on the next tick. */ }
}

export function watchArchiveReviews(enabled) {
  clearInterval(timer);
  revision++;
  if (!enabled) return publish([]);
  void refresh();
  timer = setInterval(refresh, 60000);
}

class CrArchiveReviews extends LitElement {
  static properties = { busy: { state: true }, error: { state: true } };
  static styles = css`
    :host { display: block; max-height: 35vh; overflow: auto; font-size: var(--cr-font-size-sm); }
    section { padding: var(--cr-space-3); background: var(--cr-surface); border: 1px solid var(--cr-border);
      border-radius: var(--cr-radius-md); overflow-wrap: anywhere; }
    article { margin-top: var(--cr-space-3); }
    p { margin: var(--cr-space-1) 0; color: var(--cr-text-muted); }
    div { display: flex; flex-wrap: wrap; gap: var(--cr-space-2); }
  `;
  connectedCallback() {
    super.connectedCallback();
    views.add(this);
    this.requestUpdate();
  }
  disconnectedCallback() {
    views.delete(this);
    super.disconnectedCallback();
  }
  async decide(row, choice) {
    if (this.busy) return;
    this.busy = true;
    this.error = '';
    try {
      const result = await apiFetchJson('/api/chat-archivist/decide', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assessmentId: row.id, choice }),
      }, 'chatArchivist');
      if (!result?.ok) throw new Error();
      revision++;
      publish(rows.filter(item => item.id !== row.id));
      if (choice === 'keep' && !this.hasAttribute('chat-id')) {
        const { openChatById } = await import('../index.js');
        await openChatById(row.chatId);
      }
      if (choice === 'archive') {
        const { finishArchivedChat } = await import('../services/chatDeleteArchive.js');
        finishArchivedChat(row.chatId, result.action.archivedAt);
      }
    } catch {
      this.error = t('settings.archivistFailed');
    } finally { this.busy = false; }
  }
  render() {
    const id = this.getAttribute('chat-id');
    const pending = id ? rows.filter(row => row.chatId === id) : rows;
    if (!pending.length) return null;
    return html`<section>
      <strong>${t('settings.archivistReview')} (${pending.length})</strong>
      <p>${t('settings.archivistKeepHint')}</p>
      ${this.error ? html`<p role="alert">${this.error}</p>` : ''}
      ${pending.map(row => {
        const { key } = completionReason(row.reason);
        return html`<article>
          <b>${row.title || row.chatId}</b>
          <p>${key && t(key) !== key ? t(key) : row.reason}</p>
          <div>
            <cr-bar-button ?disabled=${this.busy} @click=${() => this.decide(row, 'keep')}>${t('settings.archivistKeep')}</cr-bar-button>
            <cr-bar-button ?disabled=${this.busy} @click=${() => this.decide(row, 'archive')}>${t('settings.archivistWithContext')} (${row.members.length})</cr-bar-button>
          </div>
        </article>`;
      })}
    </section>`;
  }
}
if (!customElements.get('cr-archive-reviews')) customElements.define('cr-archive-reviews', CrArchiveReviews);
