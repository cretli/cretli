import { registerNativeSubagentPanel, syncNativeSubagentLocation, navigateNativeSubagent } from './nativeSubagentNavigation.js';
import { publishNativeSubagentAliases } from './nativeSubagentAliases.js';
import { unsafeHTML } from 'lit/directives/unsafe-html.js';
import { buildHistoryCardReportHostHtml, wireHistoryCardReportControls } from '../../lib/delegationHistoryCardReport.js';
import { buildToolOutputResultSectionHtml } from '../../lib/sdkToolCallOutputPreview.js';
import { escapeHtml } from '../chat/chatHtmlUtils.js';
import { writeTextToClipboard } from '../../lib/clipboard.js';
import { preloadMarkdownEngine, renderMarkdownSource, decorateCodeForCopy } from '../chat/history/services/markdownEngine.js';
import { LitElement, html, nothing } from 'lit';
import { repeat } from 'lit/directives/repeat.js';
import '../../components/chat/cr-sdk-block.js';
import { t } from '../../i18n/index.js';
import { getNativeSubagent, listNativeSubagents, readNativeSubagentPage } from './nativeSubagentsApi.js';
import {
  completenessKey, describeSubagent, mergeEntries, orderTranscriptEntries,
} from './nativeSubagentModel.js';

const POLL_MS = 5000;
const reportDeps = { escapeHtml, t, renderMarkdown: renderMarkdownSource };
const renderReport = (text) => buildHistoryCardReportHostHtml(text, reportDeps, { preserveWhitespace: true });
const renderToolText = (text, labelKey = 'sdkView.result') => buildToolOutputResultSectionHtml(text, {
  escapeHtml, t: (key) => t(key === 'sdkView.result' ? labelKey : key), buildReportHostHtml: renderReport,
});

/**
 * Read-only transcript viewer for ONE parent chat. Light DOM (global tokens and `.mdi`).
 * Server text uses escaped Lit bindings or the shared safe Markdown/tool renderers.
 * Opening or reloading only issues GET requests, it never starts an agent.
 */
class CrNativeSubagentsPanel extends LitElement {
  static properties = {
    chatId: { type: String, attribute: 'chat-id' },
    agents: { state: true },
    openId: { state: true },
    openAgent: { state: true },
    entries: { state: true },
    prevCursor: { state: true },
    notice: { state: true },
    loadError: { state: true },
  };

  constructor() {
    super();
    this.chatId = '';
    this.agents = [];
    this.openId = '';
    this.openAgent = null;
    this.entries = [];
    this.prevCursor = null;
    this.notice = '';
    this.loadError = '';
    this._timer = null;
    this._gen = 0;
  }

  createRenderRoot() { return this; }

  connectedCallback() {
    super.connectedCallback();
    this._unregister = registerNativeSubagentPanel(this);
    void preloadMarkdownEngine().then(() => { if (this.isConnected) this.requestUpdate(); });
    this._pane = this.closest('.chat-tab-pane');
    // Retained background panes keep their state; only the shown chat polls.
    this._timer = setInterval(() => {
      if (!document.hidden && (!this._pane || this._pane.classList.contains('active'))) void this._poll();
    }, POLL_MS);
    void this._refreshList().then(() => this._syncFromLocation());
  }

  disconnectedCallback() {
    this._unregister?.();
    this._gen += 1;
    clearInterval(this._timer);
    super.disconnectedCallback();
  }

  async _refreshList() {
    if (!this.chatId) return;
    try {
      const res = await listNativeSubagents(this.chatId);
      if (!this.isConnected) return;
      this.agents = res.subagents || [];
      publishNativeSubagentAliases(this.chatId, this.agents);
      this.loadError = '';
    } catch (error) {
      // A removed/foreign parent simply has no group; transient errors keep the last list.
      if (error.code === 'parent_not_found') { this.agents = []; publishNativeSubagentAliases(this.chatId, []); }
      else this.loadError = error.code || 'error';
    }
  }

  async _poll() {
    await this._refreshList();
    if (!this.openId) return;
    const found = this.agents.find((a) => a.id === this.openId);
    if (!found) { this._close({ push: false }); this.notice = t('nativeSubagents.notFound'); return; }
    this.openAgent = found;
    const head = this.entries.length ? this.entries[this.entries.length - 1].seq : 0;
    if (found && found.revision !== this._loadedRevision) {
      // A delta or tool result can update an existing seq. Refresh the loaded window on revision changes.
      const first = this.entries[0]?.seq || 1;
      if (await this._loadForward(Math.max(0, first - 1))) this._loadedRevision = found.revision;
    } else if (found && found.headSeq > head) await this._loadForward(head);
  }

  _syncFromLocation() { syncNativeSubagentLocation(); }

  updated() {
    this._pane?.classList.toggle('has-native-subagent-viewer', Boolean(this.openId));
    wireHistoryCardReportControls(this, { ...reportDeps, writeTextToClipboard: async (text) => { await writeTextToClipboard(text); }, decorateCodeForCopy });
    this.querySelectorAll('.native-subagent-text').forEach((el) => {
      if (el instanceof HTMLElement) decorateCodeForCopy(el);
    });
  }

  async _open(id, { push = true } = {}) {
    const gen = ++this._gen;
    this.notice = '';
    try {
      const agent = this.agents.find((a) => a.id === id) || await getNativeSubagent(this.chatId, id);
      const page = await readNativeSubagentPage(this.chatId, id, { limit: 50 });
      if (gen !== this._gen) return;
      this._loadedRevision = agent.revision;
      this.openId = id; this.openAgent = agent; this.entries = page.entries; this.prevCursor = page.prevCursor;
      if (push) navigateNativeSubagent(this.chatId, id);
      this.updateComplete.then(() => {
        const back = /** @type {HTMLButtonElement | null} */ (this.querySelector('.native-subagent-back'));
        back?.focus();
      });
    } catch (error) {
      if (gen !== this._gen) return;
      this.openId = ''; this.openAgent = null;
      this.notice = t(error.code === 'subagent_not_found' || error.code === 'parent_not_found' ? 'nativeSubagents.notFound' : 'nativeSubagents.loadFailed');
    }
  }

  _close({ push = true } = {}) {
    this._gen += 1;
    this._pane?.classList.remove('has-native-subagent-viewer');
    this.openId = ''; this.openAgent = null; this.entries = []; this.prevCursor = null;
    if (push) navigateNativeSubagent(this.chatId);
  }

  async _loadForward(after) {
    const gen = this._gen; const id = this.openId;
    try {
      let cursor = after;
      for (;;) {
        const page = await readNativeSubagentPage(this.chatId, id, { after: cursor, limit: 200 });
        if (gen !== this._gen || id !== this.openId) return;
        this.entries = mergeEntries(this.entries, page.entries);
        if (!page.nextCursor || !page.entries.length) break;
        cursor = page.nextCursor;
      }
      return true;
    } catch { return false; }
  }

  async _loadOlder() {
    if (this.prevCursor == null) return;
    const gen = this._gen; const id = this.openId;
    try {
      const page = await readNativeSubagentPage(this.chatId, id, { before: this.prevCursor, limit: 50 });
      if (gen !== this._gen || id !== this.openId) return;
      this.entries = mergeEntries(this.entries, page.entries);
      this.prevCursor = page.prevCursor;
    } catch { if (gen === this._gen) this.notice = t('nativeSubagents.loadFailed'); }
  }

  _renderEntry(e) {
    if (e.kind === 'tool') {
      return html`<li class="native-subagent-entry is-tool" data-seq=${e.seq}>
        <cr-sdk-block .variant=${e.isError ? 'err' : e.done ? 'ok' : 'run'} .label=${e.name || t('nativeSubagents.toolCall', { name: '' })}
          .name=${e.isError ? t('nativeSubagents.toolError') : ''} .running=${!e.done} .copyText=${[e.input, e.output].filter(Boolean).join('\n\n')}>
          ${e.input ? unsafeHTML(renderToolText(e.input, 'sdkView.arguments')) : nothing}
          ${e.output ? unsafeHTML(renderToolText(e.output)) : nothing}
          ${e.inputTruncated || e.outputTruncated ? html`<p class="native-subagent-note">${t('nativeSubagents.truncated')}</p>` : nothing}
        </cr-sdk-block></li>`;
    }
    const variant = e.role === 'user' ? 'user' : e.role === 'thinking' ? 'thinking' : 'assistant';
    const label = e.role === 'assistant' ? t('sdkView.answer') : t(`nativeSubagents.role.${e.role}`);
    return html`<li class="native-subagent-entry is-${e.role}" data-seq=${e.seq}>
      <cr-sdk-block .variant=${variant} .label=${label} .open=${e.role !== 'thinking'} .running=${e.final === false} .copyText=${e.text || ''}>
      <div class="native-subagent-text">${unsafeHTML(renderReport(e.text || ''))}</div>
      ${e.truncated ? html`<p class="native-subagent-note">${t('nativeSubagents.truncated')}</p>` : nothing}
      </cr-sdk-block>
    </li>`;
  }

  _renderViewer() {
    const info = describeSubagent(this.openAgent || {}, t);
    const note = completenessKey(this.openAgent?.completeness);
    const task = String(this.openAgent?.task || '').trim();
    const showTask = task && this.prevCursor == null && !this.entries.some((e) => e.role === 'user');
    return html`<section class="native-subagent-viewer" role="region" aria-label=${info.ariaLabel} data-native-subagent-viewer>
      <header class="native-subagent-viewer-head">
        <div class="native-subagent-viewer-nav"><button type="button" class="native-subagent-back" @click=${() => this._close()}>
          <span class="mdi mdi-arrow-left" aria-hidden="true"></span> ${t('nativeSubagents.backToParent')}
        </button><span class="native-subagent-kind" title=${info.kindLabel}><span class="mdi mdi-robot-outline" aria-hidden="true"></span> ${t('nativeSubagents.shortLabel')}</span></div>
        <h2 class="native-subagent-task" title=${info.title}>${info.title}</h2>
        <p class="native-subagent-meta">${info.meta ? html`${info.meta}<span aria-hidden="true"> · </span>` : nothing}<span class="native-subagent-status" data-status=${this.openAgent?.status}>${info.statusText}</span></p>
        ${note ? html`<p class="native-subagent-note" role="note">${t(note)}${this.openAgent?.completenessReason ? html` (${this.openAgent.completenessReason})` : nothing}</p>` : nothing}
      </header>
      ${this.prevCursor != null ? html`<button type="button" class="native-subagent-older" @click=${() => this._loadOlder()}>${t('nativeSubagents.loadOlder')}</button>` : nothing}
      ${this.entries.length || showTask
        ? html`<ol class="native-subagent-log sdk-rich-stream" role="log" aria-live="polite" aria-label=${t('nativeSubagents.transcript')}>
            ${showTask ? html`<li class="native-subagent-task-prompt"><cr-sdk-block variant="user" .label=${t('nativeSubagents.role.user')} .copyText=${task}>
              <div class="native-subagent-text">${unsafeHTML(renderReport(task))}</div>
            </cr-sdk-block></li>` : nothing}
            ${repeat(orderTranscriptEntries(this.entries), (e) => e.seq, (e) => this._renderEntry(e))}
          </ol>`
        : html`<p class="native-subagent-empty">${t('nativeSubagents.noMessages')}</p>`}
      <p class="native-subagent-readonly"><span class="mdi mdi-lock-outline" aria-hidden="true"></span> ${t('nativeSubagents.readOnly')}</p>
    </section>`;
  }

  render() {
    const notice = this.notice ? html`<p class="native-subagent-notice" role="status">${this.notice}</p>` : nothing;
    if (this.openId && this.openAgent) return html`${notice}${this._renderViewer()}`;
    return notice;
  }
}

if (!customElements.get('cr-native-subagents-panel')) customElements.define('cr-native-subagents-panel', CrNativeSubagentsPanel);
export { CrNativeSubagentsPanel };
