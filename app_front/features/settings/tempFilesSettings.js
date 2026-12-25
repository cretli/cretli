/** Settings → Diagnostics → Performance: temp directory usage, automatic cleanup and "Clean up now". */
import { LitElement, html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import { apiFetchJson } from '../../core/api/runtime.js';
import { crConfirm } from '../../lib/crDialogs.js';
import '../../components/ui/index.js';

const CLEANUP_TIMEOUT_MS = 10 * 60 * 1000;

/** @param {unknown} bytes */
export function formatTempSize(bytes) {
  const mb = (Number(bytes) || 0) / 1024 / 1024;
  return mb < 1024 ? `${mb.toFixed(mb < 10 ? 1 : 0)} MB` : `${(mb / 1024).toFixed(1)} GB`;
}

/** @param {Record<string, any>} data response of GET /api/temp-files */
export function renderTempFiles(data) {
  const { usage, limits, lastScan, lastCleanup } = data;
  const size = (mb) => formatTempSize(mb * 1024 * 1024);
  return html`
    ${usage ? html`<p class="cr-status-bar" data-status-tone=${data.alarm ? 'warn' : 'success'}>${t('tempFiles.usage', { used: size(usage.usedMb), total: size(usage.totalMb), percent: usage.usedPercent })}</p>` : nothing}
    <p class="cr-hint">${t('tempFiles.limits', { size: size(limits.maxUsedMb), percent: limits.maxUsedPercent })}</p>
    ${lastScan ? html`
      <p class="cr-hint">${t('tempFiles.scan', { at: new Date(lastScan.at).toLocaleString(), entries: lastScan.entries, size: formatTempSize(lastScan.bytes) })}</p>
      ${lastScan.dryRun ? html`<p class="cr-hint">${t('tempFiles.wouldRemove', { count: lastScan.removable, size: formatTempSize(lastScan.removableBytes) })}</p>` : nothing}
      ${lastScan.usageKnown ? nothing : html`<p class="cr-hint">${t('tempFiles.usageUnknown')}</p>`}
      <div class="cr-table-wrap"><table><thead><tr><th>${t('tempFiles.name')}</th><th>${t('tempFiles.count')}</th><th>${t('tempFiles.size')}</th><th>${t('tempFiles.kind')}</th></tr></thead>
      <tbody>${lastScan.groups.map((row) => html`<tr><td>${row.name}</td><td>${row.count}</td><td>${formatTempSize(row.bytes)}</td><td>${row.known ? t('tempFiles.known') : t('tempFiles.unknown')}</td></tr>`)}</tbody></table></div>
    ` : html`<p class="cr-hint">${t('tempFiles.noScan')}</p>`}
    ${lastCleanup ? html`<p class="cr-hint">${t('tempFiles.lastCleanup', { at: new Date(lastCleanup.at).toLocaleString(), count: lastCleanup.removed, size: formatTempSize(lastCleanup.freedBytes) })}</p>` : nothing}`;
}

class CrTempFilesSettings extends LitElement {
  static properties = { data: { state: true }, busy: { state: true }, message: { state: true }, isError: { state: true } };
  createRenderRoot() { return this; }
  constructor() { super(); this.data = null; this.busy = false; this.message = ''; this.isError = false; }

  /**
   * @param {() => Promise<any>} call
   * @param {(json: any) => string} [describe]
   */
  async request(call, describe = () => '') {
    if (this.busy) return;
    this.busy = true;
    this.message = '';
    try {
      const json = await call();
      if (!json || json.ok === false) throw new Error(json?.code || 'failed');
      this.data = json;
      this.isError = false;
      this.message = describe(json);
    } catch (error) {
      this.isError = true;
      this.message = t(/forbidden/i.test(String(error?.code || error?.message)) ? 'tempFiles.forbidden' : 'tempFiles.failed');
    } finally {
      this.busy = false;
    }
  }

  refresh() {
    return this.request(() => apiFetchJson('/api/temp-files', undefined, 'getTempFiles'));
  }

  async toggle(event) {
    const cleanupEnabled = event.target.checked === true;
    await this.request(() => apiFetchJson('/api/temp-files', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cleanupEnabled }),
    }, 'setTempFilesCleanup'), () => t('tempFiles.saved'));
    // A failed save must not leave the box in a state the server does not have.
    event.target.checked = this.data?.cleanupEnabled === true;
  }

  async cleanup() {
    if (!(await crConfirm(t('tempFiles.confirm'), { danger: true }))) return;
    await this.request(
      () => apiFetchJson('/api/temp-files/cleanup', { method: 'POST' }, 'cleanupTempFiles', { timeoutMs: CLEANUP_TIMEOUT_MS }),
      (json) => t('tempFiles.cleaned', { count: json.removed, size: formatTempSize(json.freedBytes) }),
    );
  }

  render() {
    return html`<div class="cr-card cr-settings-card cr-form">
      <div class="cr-card-head">
        <h3 class="cr-section-title">${t('tempFiles.title')}</h3>
        <div class="cr-row">
          <cr-bar-button ?disabled=${this.busy} @click=${() => this.refresh()}>${t('tempFiles.refresh')}</cr-bar-button>
          <cr-bar-button ?disabled=${this.busy || !this.data} @click=${() => this.cleanup()}>${t('tempFiles.cleanNow')}</cr-bar-button>
        </div>
      </div>
      <p class="cr-hint">${t('tempFiles.intro')}</p>
      ${this.data ? html`
        <label class="cr-check"><input type="checkbox" .checked=${this.data.cleanupEnabled} ?disabled=${this.busy} @change=${(event) => this.toggle(event)}><span>${t('tempFiles.enabled')}</span></label>
        ${renderTempFiles(this.data)}` : nothing}
      <p class="cr-status" data-tone=${this.isError ? 'error' : ''} role="status">${this.message}</p>
    </div>`;
  }
}
if (!customElements.get('cr-temp-files-settings')) customElements.define('cr-temp-files-settings', CrTempFilesSettings);
