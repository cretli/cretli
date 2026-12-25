import { LitElement, html, nothing } from 'lit';
import '../../components/ui/index.js';
import { t, getCurrentLang } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { writeTextToClipboard } from '../../lib/clipboard.js';

const label = (key, values) => t(`settings.localBackups.${key}`, values);
const date = (value) => value ? new Date(value).toLocaleString(getCurrentLang()) : label('never');
const bytes = (value) => {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let size = Number(value) || 0, index = 0;
  while (size >= 1024 && index < units.length - 1) { size /= 1024; index += 1; }
  return `${new Intl.NumberFormat(getCurrentLang(), { maximumFractionDigits: 1 }).format(size)} ${units[index]}`;
};
const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

class LocalBackupPanel extends LitElement {
  static properties = {
    catalog: { state: true }, error: { state: true }, loading: { state: true }, busy: { state: true },
    detail: { state: true }, detailLoading: { state: true }, selected: { state: true }, copied: { state: true },
  };
  constructor() {
    super();
    this.catalog = null; this.error = ''; this.loading = false; this.busy = false;
    this.detail = null; this.detailLoading = false; this.selected = ''; this.copied = false;
    this.abort = null; this.timer = null;
  }
  createRenderRoot() { return this; }
  connectedCallback() { super.connectedCallback(); void this.load(); }
  disconnectedCallback() {
    super.disconnectedCallback(); this.abort?.abort(); clearTimeout(this.timer);
  }
  async request(suffix = '', method = 'GET') {
    const response = await cretliApiFetch(`/api/local-backups${suffix}`, {
      method, signal: this.abort?.signal, headers: { Accept: 'application/json' },
    });
    if (response.status === 404 || response.status === 503) throw new Error('BACKUP_UNAVAILABLE');
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.code || 'BACKUP_UNAVAILABLE');
    return result;
  }
  async load() {
    if (this.loading) return;
    this.loading = true; this.error = '';
    this.abort?.abort(); this.abort = new AbortController(); clearTimeout(this.timer);
    try { this.catalog = await this.request(); }
    catch (error) { if (error.name !== 'AbortError') this.error = error.message; }
    finally {
      this.loading = false;
      if (this.isConnected && this.catalog?.service.running) this.timer = setTimeout(() => {
        if (!/** @type {HTMLElement | null} */ (this.closest('[data-settings-tab="backups"]'))?.hidden) void this.load();
      }, 5000);
    }
  }
  async run() {
    this.busy = true; this.error = '';
    try { await this.request('/run', 'POST'); await this.load(); }
    catch (error) { this.error = error.message; }
    finally { this.busy = false; }
  }
  async openDetails(id, offset = 0) {
    this.detailLoading = true; this.error = ''; this.copied = false;
    try {
      const page = await this.request(`/${encodeURIComponent(id)}?offset=${offset}`);
      if (!this.isConnected) return;
      this.detail = offset && this.detail?.snapshot.id === id
        ? { ...page, files: [...this.detail.files, ...page.files] } : page;
      if (!offset) this.selected = page.files.find((file) => file.available)?.path || '';
    } catch (error) { if (error.name !== 'AbortError') this.error = error.message; }
    finally { this.detailLoading = false; }
  }
  command(apply = false) {
    if (!this.detail || !this.selected) return '';
    return `node scripts/backup-restore.mjs --restore ${quote(this.detail.snapshot.id)} --only ${quote(this.selected)}${apply ? ' --apply' : ''}`;
  }
  async copyCommands() {
    this.copied = await writeTextToClipboard(`${this.command()}\n${this.command(true)}`);
    if (!this.copied) this.error = 'COPY_FAILED';
  }
  renderSnapshot(snapshot) {
    return html`<div class="cr-backup-row">
      <div class="cr-backup-row-main">
        <strong>${date(snapshot.createdAt)}</strong>
        <span class="cr-hint">${label('files', { count: snapshot.fileCount })} · ${bytes(snapshot.totalBytes)} · ${label('databases', { count: snapshot.sqliteCount })}</span>
        ${snapshot.prunedSqliteCount ? html`<span class="cr-hint">${label('pruned', { count: snapshot.prunedSqliteCount })}</span>` : nothing}
        ${snapshot.warningCount ? html`<span class="cr-status" data-tone="error">${label('partial', { count: snapshot.warningCount })}</span>` : nothing}
      </div>
      <div class="cr-backup-row-actions"><cr-bar-button ?disabled=${this.detailLoading}
        @click=${() => this.openDetails(snapshot.id)}>${label('details')}</cr-bar-button></div>
    </div>`;
  }
  renderDialog() {
    if (!this.detail) return nothing;
    const file = this.detail.files.find((item) => item.path === this.selected);
    return html`<cr-dialog size="wide" open heading=${label('detailTitle')} closeLabel=${label('close')}
      @cr-dialog-close=${() => { this.detail = null; }}>
      <div class="cr-local-backup-detail cr-form">
        <p class="cr-hint">${date(this.detail.snapshot.createdAt)}</p>
        <p>${label('restoreHint')}</p>
        <p class="cr-hint">${label('downloadHint')}</p>
        <cr-form-field><label slot="label" for="backup-file-picker">${label('chooseFile')}</label>
          <cr-bar-select id="backup-file-picker" aria-label=${label('chooseFile')} .value=${this.selected}
            .options=${this.detail.files.map((item) => ({ value: item.path, label: `${item.path} (${bytes(item.size)})${item.available ? '' : ` — ${label('missing')}`}`, disabled: !item.available }))}
            @cr-change=${(event) => { this.selected = event.detail.value; this.copied = false; }}></cr-bar-select>
        </cr-form-field>
        <span class="cr-hint">${label('showing', { count: this.detail.files.length, total: this.detail.totalFiles })}</span>
        ${this.detail.nextOffset !== null ? html`<cr-bar-button ?disabled=${this.detailLoading}
          @click=${() => this.openDetails(this.detail.snapshot.id, this.detail.nextOffset)}>${label('more')}</cr-bar-button>` : nothing}
        ${file?.available ? html`
          <a class="cr-local-backup-download" download href=${`/api/local-backups/${encodeURIComponent(this.detail.snapshot.id)}/file?path=${encodeURIComponent(file.path)}`}>${label('downloadFile')}</a>
          ${file.records !== null ? html`<span class="cr-hint">${label('records', { count: file.records })}</span>` : nothing}
          <span class="cr-backup-def">SHA-256: ${file.sha256}</span>
          <label class="cr-field-label">${label('previewCommand')}</label><pre>${this.command()}</pre>
          <label class="cr-field-label">${label('restoreCommand')}</label><pre>${this.command(true)}</pre>
          <cr-bar-button @click=${() => this.copyCommands()}>${label(this.copied ? 'copied' : 'copy')}</cr-bar-button>
        ` : html`<p class="cr-status" data-tone="error">${label('noFiles')}</p>`}
        ${this.error ? html`<p class="cr-status" data-tone="error" role="alert">${label('failed')} (${this.error})</p>` : nothing}
      </div>
      <cr-bar-button slot="actions" @click=${() => { this.detail = null; }}>${label('close')}</cr-bar-button>
    </cr-dialog>`;
  }
  render() {
    const service = this.catalog?.service;
    const latest = this.catalog?.snapshots[0];
    const databaseCopy = this.catalog?.snapshots.find((item) => item.sqliteCount > 0);
    const staleDb = databaseCopy && Date.now() - Date.parse(databaseCopy.createdAt) > 48 * 3600_000;
    const statusTone = !service ? 'muted' : (!service.available || service.hasError || staleDb) ? 'error' : service.running ? 'warn' : 'success';
    return html`<div class="cr-card cr-settings-card cr-backup-card">
      <div class="cr-card-head">
        <h4 class="cr-section-title">${label('title')}</h4>
        <div class="cr-row">
          <cr-bar-button ?disabled=${this.loading || this.busy} @click=${() => this.load()}>${label('refresh')}</cr-bar-button>
          <cr-bar-button variant="primary" ?disabled=${!service?.available || service.running || this.busy || this.loading}
            @click=${() => this.run()}>${label(service?.running || this.busy ? 'running' : 'run')}</cr-bar-button>
        </div>
      </div>
      <p class="cr-hint">${label('intro')}</p>
      <div role="status" aria-live="polite" class="cr-field-group">
        ${this.loading && !this.catalog ? html`<p class="cr-hint">${label('loading')}</p>` : nothing}
        ${service ? html`
          <p class="cr-status-bar" data-status-tone=${statusTone}>${label('lastCopy', { date: date(latest?.createdAt) })} · ${label('lastDatabase', { date: date(databaseCopy?.createdAt) })}</p>
          ${staleDb ? html`<p class="cr-alert" data-tone="error">${label('staleDatabase')}</p>` : nothing}
          ${service.running ? html`<p class="cr-hint">${label('running')}</p>` : nothing}
          ${service.hasError ? html`<p class="cr-alert" data-tone="error">${label('lastError')}</p>` : nothing}
          ${!service.available ? html`<p class="cr-alert" data-tone="error">${label('unavailable')}</p>` : nothing}
        ` : nothing}
      </div>
      ${this.error && !this.detail ? html`<p class="cr-alert" data-tone="error" role="alert">${label(this.error === 'BACKUP_UNAVAILABLE' ? 'unavailable' : 'failed')} (${this.error})</p>` : nothing}
      <p class="cr-hint">${label('retention')}</p><p class="cr-hint">${label('localOnly')}</p>
      ${this.catalog?.invalidCount ? html`<p class="cr-status" data-tone="error">${label('invalid', { count: this.catalog.invalidCount })}</p>` : nothing}
      ${this.catalog?.unfinishedCount ? html`<p class="cr-hint">${label('unfinished', { count: this.catalog.unfinishedCount })}</p>` : nothing}
      <div class="cr-backup-list">${this.catalog?.snapshots.map((item) => this.renderSnapshot(item))}
        ${this.catalog && !latest ? html`<p class="cr-hint">${label('empty')}</p>` : nothing}
      </div>
    </div>${this.renderDialog()}`;
  }
}
if (!customElements.get('cr-local-backup-panel')) customElements.define('cr-local-backup-panel', LocalBackupPanel);
export { LocalBackupPanel };
