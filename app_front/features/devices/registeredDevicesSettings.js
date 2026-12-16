import { LitElement, html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import '../../components/ui/index.js';
import { createDevicesApi } from '../../core/api/devices.js';
import { readCurrentWorkspaceScope } from '../tasks/state/workspaceScope.js';
import './devices-panel.scss';

const PLATFORMS = Object.freeze(['android', 'macos', 'windows', 'ios']);
const KINDS = Object.freeze(['adb-wifi', 'chrome-cdp']);
const emptyForm = () => ({ name: '', platform: 'macos', kind: 'chrome-cdp', host: '', port: '', cdpPort: '', serial: '', notes: '', separateProfile: false });
const payload = (f) => ({ ...f, port: f.port === '' ? 0 : Number(f.port), cdpPort: f.cdpPort === '' ? null : Number(f.cdpPort) });
const errText = (err) => (err?.code ? t('devices.error.generic', { code: err.code }) : t('devices.error.request'));
/** Android ADB Wi-Fi entries are managed by the Android device settings. */
const isFleetEntry = (d) => d.platform === 'android' && d.kind === 'adb-wifi';

function currentFolder() {
  try { return String(readCurrentWorkspaceScope()?.workspaceFolder || ''); } catch { return ''; }
}

/**
 * Settings → Development → Testing: the manual device registry (add, edit, remove
 * and connection help). The work view (More → Test devices) only lists status.
 * Light DOM so the global recipe classes apply.
 */
class CrRegisteredDevicesSettings extends LitElement {
  static properties = { workspace: { type: String } };
  constructor() {
    super();
    this.workspace = '';
    this.devices = [];
    this.loaded = false;
    this.error = '';
    this.message = '';
    this.tone = '';
    /** @type {{ id: string, error: string, form: ReturnType<typeof emptyForm> } | null} */
    this.dialog = null;
    this.help = null;
    this.busy = new Set();
    this.seq = 0;
    this.onLanguage = () => this.requestUpdate();
    this.onWorkspace = () => this.syncWorkspace();
  }
  createRenderRoot() { return this; }
  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('cr-lang-changed', this.onLanguage);
    window.addEventListener('cretli:workspace-changed', this.onWorkspace);
    if (!this.workspace) this.syncWorkspace();
  }
  disconnectedCallback() {
    window.removeEventListener('cr-lang-changed', this.onLanguage);
    window.removeEventListener('cretli:workspace-changed', this.onWorkspace);
    super.disconnectedCallback();
  }
  syncWorkspace() {
    const folder = currentFolder();
    if (folder === this.workspace) return;
    this.workspace = folder;
  }
  willUpdate(changed) {
    if (!changed.has('workspace')) return;
    this.api = createDevicesApi({ workspaceFolder: this.workspace });
    this.devices = []; this.loaded = false; this.dialog = null; this.help = null; this.error = ''; this.message = '';
    if (this.workspace) void this.refresh();
  }
  /** Reloads the list; a response from a previous workspace is dropped. */
  async refresh() {
    if (!this.workspace || !this.api) return;
    const seq = ++this.seq;
    try {
      const list = await this.api.list();
      if (seq !== this.seq) return;
      this.devices = list.devices || []; this.error = '';
    } catch (err) {
      if (seq !== this.seq) return;
      this.error = errText(err);
    }
    this.loaded = true; this.requestUpdate();
  }
  say(message, tone = '') { this.message = message; this.tone = tone; this.requestUpdate(); }
  isBusy(key) { return this.busy.has(key); }
  async guarded(key, fn) {
    if (this.busy.has(key)) return;
    this.busy.add(key); this.requestUpdate();
    try { await fn(); } finally { this.busy.delete(key); this.requestUpdate(); }
  }
  openDialog(device) {
    this.help = null;
    this.dialog = { id: device?.id || '', error: '', form: device ? { ...emptyForm(), ...device, port: device.port || '', cdpPort: device.cdpPort ?? '' } : emptyForm() };
    this.requestUpdate();
  }
  closeDialog() { this.dialog = null; this.help = null; this.requestUpdate(); }
  async save() {
    const d = this.dialog, api = this.api;
    await this.guarded('save', async () => {
      try {
        if (d.id) await api.update(d.id, payload(d.form)); else await api.create(payload(d.form));
        if (api !== this.api) return;
        this.dialog = null; this.help = null;
        this.say(t('devices.saved'), 'success');
        await this.refresh();
      } catch (err) { d.error = err.status === 400 ? t('devices.error.invalid') : errText(err); }
    });
  }
  async remove(id) {
    await this.guarded(`remove:${id}`, async () => {
      try { await this.api.remove(id); this.dialog = null; this.say(t('devices.removed'), 'success'); await this.refresh(); }
      catch (err) { this.say(errText(err), 'error'); }
    });
  }
  async showHelp() {
    const f = this.dialog.form;
    await this.guarded('help', async () => {
      try { this.help = (await this.api.draftConnectHelp({ platform: f.platform, host: f.host, port: f.port === '' ? undefined : Number(f.port), cdpPort: f.cdpPort === '' ? undefined : Number(f.cdpPort) })).help; }
      catch (err) { this.dialog.error = errText(err); }
    });
  }
  async copy(text) {
    try { await navigator.clipboard.writeText(text); this.say(t('devices.copied'), 'success'); }
    catch { this.say(t('devices.copyFailed'), 'error'); }
  }
  field(labelKey, control, key = '') {
    return html`<div class="cr-field" data-device-field=${key || nothing}><label class="cr-field-label">${t(labelKey)}</label>${control}</div>`;
  }
  textField(labelKey, form, key, type = 'text') {
    return this.field(labelKey, html`<cr-bar-input type=${type} .value=${String(form[key] ?? '')} @input=${(e) => { form[key] = e.target.value; }}></cr-bar-input>`, key);
  }
  helpBlock() {
    const help = this.help;
    if (!help) return nothing;
    const block = (titleKey, text) => html`<div class="devices-help-block">
      <div class="devices-help-head"><strong>${t(titleKey)}</strong>
        <cr-bar-button data-copy=${titleKey} @click=${() => this.copy(text)}>${t('devices.copy')}</cr-bar-button></div>
      <pre class="devices-command" tabindex="0">${text}</pre></div>`;
    return html`<div class="devices-help" data-devices-help>
      ${block('devices.help.connect', help.connect)}
      ${block('devices.help.cleanup', help.cleanup)}
      ${(help.hints || []).map((h) => html`<p class="cr-hint">${h}</p>`)}</div>`;
  }
  renderDialog() {
    const d = this.dialog;
    if (!d) return nothing;
    const f = d.form;
    return html`<cr-dialog open .heading=${d.id ? t('devices.editTitle') : t('devices.addTitle')} @cr-dialog-close=${() => this.closeDialog()}>
      <div class="cr-form devices-form">
        ${this.textField('devices.field.name', f, 'name')}
        ${this.field('devices.field.platform', html`<select aria-label=${t('devices.field.platform')} @change=${(e) => { f.platform = e.target.value; }}>
          ${PLATFORMS.map((p) => html`<option value=${p} ?selected=${f.platform === p}>${t(`devices.platform.${p}`)}</option>`)}</select>`, 'platform')}
        ${this.field('devices.field.kind', html`<select aria-label=${t('devices.field.kind')} @change=${(e) => { f.kind = e.target.value; }}>
          ${KINDS.map((k) => html`<option value=${k} ?selected=${f.kind === k}>${t(`devices.kind.${k}`)}</option>`)}</select>`, 'kind')}
        ${this.textField('devices.field.host', f, 'host')}
        ${this.textField('devices.field.port', f, 'port', 'number')}
        ${this.textField('devices.field.cdpPort', f, 'cdpPort', 'number')}
        ${this.textField('devices.field.serial', f, 'serial')}
        ${this.textField('devices.field.notes', f, 'notes')}
        <label class="cr-check" data-device-field="separateProfile"><input type="checkbox" .checked=${f.separateProfile} @change=${(e) => { f.separateProfile = e.target.checked; }}> ${t('devices.field.separateProfile')}</label>
        <p class="cr-hint">${t('devices.pairingHint')}</p>
      </div>
      <cr-bar-button data-show-help ?disabled=${this.isBusy('help')} @click=${() => this.showHelp()}>${t('devices.help.show')}</cr-bar-button>
      ${this.helpBlock()}
      ${d.error ? html`<p class="cr-status" role="alert" data-tone="error">${d.error}</p>` : nothing}
      <div slot="actions">
        ${d.id && !isFleetEntry(f) ? html`<cr-bar-button variant="danger" data-device-remove ?disabled=${this.isBusy(`remove:${d.id}`)} @click=${() => this.remove(d.id)}>${t('devices.remove')}</cr-bar-button>` : nothing}
        <cr-bar-button data-device-cancel @click=${() => this.closeDialog()}>${t('devices.cancel')}</cr-bar-button>
        <cr-bar-button variant="primary" data-save ?disabled=${this.isBusy('save')} @click=${() => this.save()}>${t('devices.save')}</cr-bar-button>
      </div>
    </cr-dialog>`;
  }
  renderCard(d) {
    return html`<li class="cr-card devices-card" data-device-id=${d.id}>
      <div class="devices-card-head">
        <span class="devices-card-name">${d.name}</span>
        <span class="devices-meta">${t(`devices.platform.${d.platform}`)} · ${t(`devices.kind.${d.kind}`)} · ${d.host || t('devices.noHost')}${d.port ? `:${d.port}` : ''}</span>
      </div>
      <div class="devices-actions"><cr-bar-button data-device-edit @click=${() => this.openDialog(d)}>${t('devices.edit')}</cr-bar-button></div>
    </li>`;
  }
  render() {
    if (!this.workspace) return html`<p class="cr-hint" data-registered-devices-no-workspace>${t('androidLab.settings.noWorkspace')}</p>`;
    const list = this.devices.filter((d) => !isFleetEntry(d));
    return html`<section class="devices-root" aria-label=${t('devices.settings.title')} aria-busy=${this.busy.size ? 'true' : 'false'}>
      <div class="devices-header"><h4 class="cr-section-title">${t('devices.settings.title')}</h4><span class="devices-spacer"></span>
        <span class="cr-status" role="status" data-tone=${this.tone}>${this.message}</span>
        <cr-bar-button data-registered-devices-refresh ?disabled=${this.isBusy('refresh')} @click=${() => this.guarded('refresh', () => this.refresh())}>${t('devices.refresh')}</cr-bar-button>
        <cr-bar-button variant="primary" data-add @click=${() => this.openDialog(null)}>${t('devices.add')}</cr-bar-button></div>
      <p class="cr-hint">${t('devices.settings.intro')}</p>
      ${this.error ? html`<p class="cr-status" role="alert" data-tone="error">${this.error}</p>` : nothing}
      ${!this.loaded ? html`<p class="cr-hint">${t('devices.loading')}</p>` : nothing}
      ${this.loaded && !list.length && !this.error ? html`<p class="cr-hint" data-devices-empty>${t('devices.empty')}</p>` : nothing}
      ${list.length ? html`<ul class="devices-list">${list.map((d) => this.renderCard(d))}</ul>` : nothing}
      ${this.renderDialog()}
    </section>`;
  }
}
if (!customElements.get('cr-registered-devices-settings')) customElements.define('cr-registered-devices-settings', CrRegisteredDevicesSettings);
export { CrRegisteredDevicesSettings };

/** Reloads every mounted registry section (called when the tab opens). */
export function refreshRegisteredDevicesSettings() {
  document.querySelectorAll('cr-registered-devices-settings').forEach((el) => { void /** @type {any} */ (el).refresh?.(); });
}
