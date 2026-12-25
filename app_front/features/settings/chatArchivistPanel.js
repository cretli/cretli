import { LitElement, html, css } from 'lit';
import '../../components/ui/index.js';
import { t } from '../../i18n/index.js';
import { showChoiceDialog } from '../../lib/choiceDialog.js';
import { apiFetchJson } from '../../core/api/runtime.js';
import { completionReason } from '../chat/services/chatCompletionCheck.js';

export class CrChatArchivist extends LitElement {
  static properties = { project: { state: true }, historyMode: { state: true }, report: { state: true }, busy: { state: true }, message: { state: true }, idleDays: { state: true } };
  static styles = css`
    :host { display: block; margin-top: var(--cr-space-5); font-size: var(--cr-font-size-sm); }
    h3 { font-size: var(--cr-font-size-lg); }
    h4 { font-size: var(--cr-font-size-md); }
    p, small { color: var(--cr-text-muted); }
    .controls { display: flex; flex-wrap: wrap; align-items: center; gap: var(--cr-space-2); }
    cr-bar-select { max-width: 100%; }
    cr-bar-input { width: 6rem; }
    .rows { max-height: 28rem; overflow: auto; margin-top: var(--cr-space-3); }
    article { padding: var(--cr-space-3) 0; border-bottom: 1px solid var(--cr-border); overflow-wrap: anywhere; }
    .title { display: block; margin-bottom: var(--cr-space-1); }
    .message { color: var(--cr-text); }
    .verdict { font-weight: 600; }
  `;
  constructor() {
    super();
    this.project = '*';
    this.historyMode = 'all';
    this.report = null;
    this.busy = false;
    this.message = '';
    this.idleDays = 7;
    this.cancelBatch = false;
    this.batchRunning = false;
  }
  label(key) { return t(`settings.archivist${key}`); }
  /** Server codes and model reasons share this slot; a non-string (timeout) is the generic failure. */
  reason(reason, details) {
    const { key, vars } = completionReason(reason, details);
    if (key && t(key) !== key) return t(key, vars);
    return typeof reason === 'string' && reason.trim() ? reason : this.label('Failed');
  }
  async request(action, body) {
    return apiFetchJson(`/api/chat-archivist${action ? `/${action}` : `?idleDays=${this.idleDays}`}`, action ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    } : { cache: 'no-store' }, 'chatArchivist', { timeoutMs: 120000 });
  }
  async run(action = '', body) {
    if (this.busy) return;
    this.busy = true;
    this.message = this.label('Working');
    try {
      const result = await this.request(action, body);
      if (!result?.ok) throw Object.assign(new Error(), { code: result?.code, details: result?.details });
      const report = action ? await this.request('') : result;
      if (!report?.ok) throw new Error();
      this.report = report.report;
      this.message = '';
    } catch (error) {
      this.message = error.code ? this.reason(error.code, error.details) : this.label('Failed');
    } finally { this.busy = false; }
  }
  latestAssessments() {
    const latest = new Map();
    for (const item of this.report?.items || []) if (item.kind === 'assessment' && !latest.has(item.chatId)) latest.set(item.chatId, item);
    return latest;
  }
  completedAssessments() {
    const items = this.report?.items || [];
    return (this.report?.candidates || []).map((chat) => this.latestAssessments().get(chat.id)).filter((assessment) =>
      assessment?.verdict === 'completed' && !items.some((item) => ['archive', 'followups'].includes(item.kind) && item.assessmentId === assessment.id));
  }
  async batch(archive = false) {
    if (this.busy) return;
    const rows = archive ? this.completedAssessments() : (this.report?.candidates || []).slice(0, 20);
    if (!rows.length) return;
    this.busy = true;
    this.cancelBatch = false;
    this.batchRunning = true;
    try {
      if (archive && await showChoiceDialog({ heading: this.label('ArchiveAll'), body: this.label('BatchConfirm'),
        options: [{ value: 'archive', label: this.label('Archive'), variant: 'primary' }], cancelLabel: this.label('Leave') }) !== 'archive') return;
      const errors = [];
      for (let index = 0; index < rows.length && !this.cancelBatch; index += 1) {
        const row = rows[index];
        this.message = `${this.label('Working')} ${index + 1}/${rows.length}`;
        try {
          const result = await this.request(archive ? 'archive' : 'assess', archive
            ? { assessmentId: row.id, confirm: true } : { chatId: row.id, mode: 'manual' });
          if (!result?.ok) throw Object.assign(new Error(), { code: result?.code, details: result?.details });
        } catch (error) { errors.push(`${row.title || row.id}: ${error.code ? this.reason(error.code, error.details) : this.label('Failed')}`); }
      }
      const refreshed = await this.request('');
      if (!refreshed?.ok) throw new Error();
      this.report = refreshed.report;
      this.message = [this.cancelBatch ? this.label('Stopped') : this.label('BatchDone'), ...errors].join(' · ');
    } catch (error) { this.message = error.code ? this.reason(error.code, error.details) : this.label('Failed'); }
    finally { this.busy = false; this.batchRunning = false; }
  }
  download() {
    if (!this.report) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), ...this.report }, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'chat-archivist-report.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  render() {
    const items = this.report?.items || [];
    const latest = new Map();
    for (const item of items) if (item.kind === 'assessment' && !latest.has(item.chatId)) latest.set(item.chatId, item);
    const projects = [...new Set(items.map(item => item.project || ''))].sort();
    const projectName = path => path?.split(/[\\/]/).filter(Boolean).pop() || this.label('UnknownProject');
    const names = projects.map(projectName);
    const history = items.filter(item => (this.project === '*' || (item.project || '') === this.project)
      && (this.historyMode === 'all' || (item.status === 'archived' && ['archive', 'followups'].includes(item.kind))));
    return html`
      <h3>${this.label('Title')}</h3>
      <p>${this.label('Intro')}</p>
      <p>${this.label('Cost')}</p>
      <div class="controls">
        <label for="idle-days">${this.label('IdleDays')}</label>
        <cr-bar-input id="idle-days" type="number" min="1" max="3650" .ariaLabel=${this.label('IdleDays')} .value=${String(this.idleDays)} ?disabled=${this.busy}
          @input=${(event) => { const n = Number(event.target.value); if (Number.isInteger(n) && n >= 1 && n <= 3650) this.idleDays = n; }}></cr-bar-input>
        <cr-bar-button ?disabled=${this.busy} @click=${() => this.run()}>${this.label('Refresh')}</cr-bar-button>
        <cr-bar-button ?disabled=${this.busy || !this.report} @click=${() => this.download()}>${this.label('Export')}</cr-bar-button>
      </div>
      <div class="controls">
        <cr-bar-button ?disabled=${this.busy || !this.report?.candidates?.length} @click=${() => this.batch()}>${this.label('AssessAll')}</cr-bar-button>
        <cr-bar-button ?disabled=${this.busy || !this.completedAssessments().length} @click=${() => this.batch(true)}>${this.label('ArchiveAll')} (${this.completedAssessments().length})</cr-bar-button>
        ${this.busy && this.batchRunning ? html`<cr-bar-button @click=${() => { this.cancelBatch = true; }}>${this.label('Stop')}</cr-bar-button>` : ''}
      </div>
      <p class="message" role="status" aria-live="polite">${this.message}</p>
      ${this.report ? html`
        <h4>${this.label('Candidates')} (${this.report.totalCandidates})</h4>
        <p>${this.label('CandidateHint')}</p>
        <div class="rows">${this.report.candidates.length ? this.report.candidates.map((chat) => {
          const assessment = latest.get(chat.id);
          const used = items.some((row) => ['archive', 'followups'].includes(row.kind) && row.assessmentId === assessment?.id);
          return html`<article>
            <strong class="title">${chat.title || chat.id}</strong>
            <small>${chat.updatedAt}</small>
            ${assessment ? html`<p><span class="verdict">${this.label(`Verdict_${assessment.verdict}`)}</span>: ${this.reason(assessment.reason)}</p>` : ''}
            <div class="controls">
              <cr-bar-button ?disabled=${this.busy} @click=${() => this.run('assess', { chatId: chat.id, idleDays: this.idleDays })}>${this.label('Assess')}</cr-bar-button>
              ${assessment?.verdict === 'completed' && !used ? html`<cr-bar-button ?disabled=${this.busy} @click=${() => this.run('archive', { assessmentId: assessment.id, confirm: true })}>${this.label('Archive')} (${assessment.members.length})</cr-bar-button>` : ''}
            </div>
          </article>`;
        }) : html`<p>${this.label('Empty')}</p>`}</div>
        <h4>${this.label('History')}</h4>
        <p>${this.label('HistoryHint')}</p>
        <div class="controls">
          <cr-bar-select aria-label=${this.label('Project')} .value=${this.project}
            .options=${[{ value: '*', label: this.label('AllProjects') }, ...projects.map((path, i) =>
              ({ value: path, label: names.indexOf(names[i]) === names.lastIndexOf(names[i]) ? names[i] : path }))]}
            @cr-change=${e => { this.project = e.detail.value; }}></cr-bar-select>
          <cr-bar-select aria-label=${this.label('History')} .value=${this.historyMode}
            .options=${[{ value: 'all', label: this.label('AllEvents') }, { value: 'archived', label: this.label('ArchivedOnly') }]}
            @cr-change=${e => { this.historyMode = e.detail.value; }}></cr-bar-select>
          <small>${history.length}</small>
        </div>
        <div class="rows">${history.length ? history.map((item) => html`<article>
          <small title=${item.project || ''}>${projectName(item.project)}</small>
          <strong class="title">${item.title || item.chatId}</strong>
          <small>${new Date(item.createdAt).toLocaleString()} · ${this.label(`Status_${item.status || item.verdict}`)}
            ${typeof item.automatic === 'boolean' ? ' · ' + this.label(item.automatic ? 'Automatic' : 'Manual') : ''}
            ${item.model ? ' · ' + [item.provider, item.model].filter(Boolean).join(' / ') : ''}</small>
          ${item.kind === 'followups' ? html`<p>${this.label('Status_followups')} · ${this.label('FollowupsCount')}: ${Object.keys(item.todoIds || {}).length}</p>` : ''}
          ${item.reason ? html`<p>${this.reason(item.reason)}</p>` : ''}
          ${item.members?.length > 1 ? html`<p>${item.members.map((member) => member.title || member.id).join(' · ')}</p>` : ''}
          ${['archive', 'followups'].includes(item.kind) && item.status === 'archived' && !items.some((row) => row.archiveId === item.id && row.status === 'restored') ? html`<cr-bar-button ?disabled=${this.busy} @click=${() => this.run('restore', { actionId: item.id })}>${this.label('Restore')}</cr-bar-button>` : ''}
        </article>`) : html`<p>${this.label('Empty')}</p>`}</div>
      ` : ''}
    `;
  }
}
if (!customElements.get('cr-chat-archivist')) customElements.define('cr-chat-archivist', CrChatArchivist);
