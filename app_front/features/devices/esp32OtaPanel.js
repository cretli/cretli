import { LitElement, html, nothing } from 'lit';
import { navigateSpa } from '../../app/appShell/spaNavigationBridge.js';
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import '../../components/ui/index.js';
import './esp32-ota.scss';
import './esp32UsbWizard.js';
import { fetchStarter } from './esp32Usb.js';

const SETTINGS_CLASSES = ['esp32-ota', 'cr-card', 'cr-settings-card', 'cr-form'].join(' ');

class CrEsp32Ota extends LitElement {
  static properties = {
    mode: { type: String }, workspace: { type: String }, projects: { state: true }, project: { state: true }, devices: { state: true }, busy: { state: true }, error: { state: true },
    message: { state: true }, image: { state: true }, dialog: { state: true }, loaded: { state: true }, usbOpen: { state: true },
  };

  constructor() {
    super();
    this.mode = ''; this.workspace = ''; this.projects = []; this.project = ''; this.devices = []; this.busy = false; this.error = ''; this.message = '';
    this.usbOpen = false; this.image = null; this.file = null; this.dialog = null; this.loaded = false; this.epoch = 0; this.operation = 0;
    this.onLanguage = () => this.requestUpdate();
  }
  createRenderRoot() { return this; }
  connectedCallback() { super.connectedCallback(); window.addEventListener('cr-lang-changed', this.onLanguage); }
  disconnectedCallback() { super.disconnectedCallback(); this.epoch++; this.operation++; window.removeEventListener('cr-lang-changed', this.onLanguage); }
  updated(changed) {
    if (changed.has('workspace')) {
      this.epoch++; this.operation++; this.busy = false; this.devices = []; this.dialog = null; this.usbOpen = false; this.error = ''; this.message = ''; this.loaded = false;
      this.image = null; this.file = null; this.projects = []; this.project = '';
      void this.run(() => this.reload());
    }
  }
  /** @param {string} path @param {{ method?: string, body?: any, binary?: boolean, headers?: Record<string, string> }} [options] */
  async call(path, { method = 'GET', body, binary = false, headers = {} } = {}) {
    const query = this.workspace ? `?workspaceFolder=${encodeURIComponent(this.workspace)}` : '';
    const res = await cretliApiFetch(`/api/esp32-ota${path}${query}`, {
      method, cache: 'no-store', headers: { ...(body !== undefined ? { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body: binary ? body : JSON.stringify(body) } : {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok !== true) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }
  async run(fn) {
    if (this.busy) return;
    const epoch = this.epoch;
    const operation = ++this.operation;
    this.busy = true; this.error = ''; this.message = '';
    try { await fn(epoch); }
    catch (err) { if (this.epoch === epoch) { this.error = t('esp32Ota.error', { code: err.message }); this.loaded = true; } }
    finally { if (operation === this.operation) this.busy = false; }
  }
  async reload() {
    const epoch = this.epoch;
    const [data, firmware] = await Promise.all([this.call('/devices'), this.workspace && this.mode !== 'settings' ? this.call('/firmwares') : Promise.resolve({ projects: [] })]);
    if (epoch === this.epoch) { this.devices = data.devices; this.projects = firmware.projects; if (!this.projects.some((p) => p.id === this.project)) this.project = this.projects[0]?.id || ''; this.loaded = true; }
  }
  replace(device) { this.devices = this.devices.map((d) => d.id === device.id ? device : d); }
  openAdd() { this.dialog = { kind: 'add', name: '', room: '', host: '', port: '80', token: '' }; }
  async save() {
    const dialog = this.dialog;
    await this.run(async (epoch) => {
      await this.call('/devices', { method: 'POST', body: { name: dialog.name, room: dialog.room, host: dialog.host, port: Number(dialog.port), token: dialog.token } });
      if (epoch !== this.epoch) return;
      dialog.token = ''; this.dialog = null; await this.reload();
    });
  }
  async inspect(event) {
    const file = event.target.files?.[0];
    this.file = null; this.image = null;
    if (!file) return;
    await this.run(async (epoch) => {
      if (!/\.bin$/i.test(file.name) || file.size > 2 * 1024 * 1024) throw new Error('application-image-required');
      const data = await this.call('/inspect', { method: 'POST', body: file, binary: true });
      if (epoch === this.epoch) { this.file = file; this.image = data.image; }
    });
  }
  async selectStarter() {
    await this.run(async (epoch) => {
      const { parts } = await fetchStarter(fetch, this);
      const file = new File([parts.find((p) => p.address === 0x10000).data], `${this.project}.bin`, { type: 'application/octet-stream' });
      const data = await this.call('/inspect', { method: 'POST', body: file, binary: true });
      if (epoch === this.epoch) { this.file = file; this.image = data.image; }
    });
  }
  async refreshDevice(d) {
    await this.run(async (epoch) => {
      const data = await this.call(`/devices/${encodeURIComponent(d.id)}/status`);
      if (epoch === this.epoch) this.replace(data.device);
    });
  }
  async confirmAction() {
    const dialog = this.dialog, file = this.file, image = this.image;
    await this.run(async (epoch) => {
      const id = encodeURIComponent(dialog.device.id);
      if (dialog.kind === 'remove') {
        await this.call(`/devices/${id}`, { method: 'DELETE' });
        if (epoch === this.epoch) { this.dialog = null; await this.reload(); }
        return;
      }
      const data = await this.call(`/devices/${id}/deploy`, { method: 'POST', body: file, binary: true, headers: { 'X-OTA-Confirm': 'true', 'X-Firmware-Sha256': image.sha256 } });
      if (epoch === this.epoch) {
        this.replace(data.device); this.dialog = null;
        this.message = t(data.alreadyInstalled ? 'esp32Ota.alreadyInstalled' : 'esp32Ota.checkAfterReboot');
      }
    });
  }
  field(key, type = 'text') {
    return html`<div class="cr-field"><label class="cr-field-label" for=${`ota-${key}`}>${t(`esp32Ota.${key}`)}</label>
      <cr-bar-input id=${`ota-${key}`} type=${type} aria-label=${t(`esp32Ota.${key}`)} .value=${this.dialog[key]} ?disabled=${this.busy}
        @input=${(e) => { this.dialog[key] = e.target.value; }}></cr-bar-input></div>`;
  }
  renderDialog() {
    const d = this.dialog;
    if (!d) return nothing;
    return html`<cr-dialog open .persistent=${this.busy} .heading=${t(d.kind === 'add' ? 'esp32Ota.add' : d.kind === 'remove' ? 'esp32Ota.remove' : 'esp32Ota.deploy')}
      @cr-dialog-close=${() => { if (!this.busy) this.dialog = null; }}>
      ${d.kind === 'add' ? html`<div class="esp32-ota-form cr-form">${this.field('name')}${this.field('room')}${this.field('host')}${this.field('port', 'number')}${this.field('token', 'password')}
        <p class="cr-hint">${t('esp32Ota.tokenHint')}</p></div>` : html`<p>${t(d.kind === 'remove' ? 'esp32Ota.removeConfirm' : 'esp32Ota.deployConfirm', { name: d.device.name })}</p>
        <p class="cr-hint">${d.device.host}:${d.device.port}</p>
        ${d.kind === 'deploy' ? html`<p>${this.file.name} · ${this.image.size} B</p><code class="esp32-ota-hash">${t('esp32Ota.hash')}: ${this.image.sha256}</code>` : nothing}`}
      ${this.error ? html`<p role="alert" class="cr-status" data-tone="error">${this.error}</p>` : nothing}
      <div slot="actions">
        <cr-bar-button ?disabled=${this.busy} @click=${() => { this.dialog = null; }}>${t('devices.cancel')}</cr-bar-button>
        <cr-bar-button variant="primary" data-ota-confirm ?disabled=${this.busy} @click=${() => d.kind === 'add' ? this.save() : this.confirmAction()}>${t(d.kind === 'add' ? 'devices.save' : d.kind === 'remove' ? 'esp32Ota.remove' : 'esp32Ota.deploy')}</cr-bar-button>
      </div>
    </cr-dialog>`;
  }
  render() {
    return html`<section class=${this.mode === 'settings' ? SETTINGS_CLASSES : 'esp32-ota'} aria-label=${t('esp32Ota.title')}>
      <div class="devices-header"><h3 class="cr-section-title">${t('esp32Ota.title')}</h3><span class="devices-spacer"></span>
        <cr-bar-button data-ota-refresh ?disabled=${this.busy} @click=${() => this.run(() => this.reload())}>${t('devices.refresh')}</cr-bar-button>
        ${this.mode === 'deploy' ? html`<cr-bar-button data-ota-settings @click=${() => navigateSpa({ panel: 'settings', settingsTab: 'esp32' }, { explicit: true })}>${t('devices.manageInSettings')}</cr-bar-button>` : html`<cr-bar-button variant="primary" data-ota-add ?disabled=${this.busy} @click=${this.openAdd}>${t('esp32Ota.add')}</cr-bar-button>`}</div>
      <p class="cr-hint">${t(this.mode === 'settings' ? 'settings.esp32RegistryHint' : 'esp32Ota.intro')}</p>
      ${this.error && !this.dialog ? html`<p role="alert" class="cr-status" data-tone="error">${this.error}</p>` : nothing}
      ${this.message ? html`<p role="status" class="cr-status">${this.message}</p>` : nothing}
      ${this.mode === 'settings' ? nothing : html`<div class="cr-card esp32-ota-form">
        <strong>${t('esp32Ota.usbTitle')}</strong><p class="cr-hint">${t('esp32Ota.usbIntro')}</p>
        <div class="cr-field"><label class="cr-field-label" for="ota-project">${t('esp32Ota.project')}</label><cr-bar-select id="ota-project" aria-label=${t('esp32Ota.project')} .value=${this.project} .options=${this.projects.map((p) => ({ value: p.id, label: `${p.name} · ${p.version}` }))} ?disabled=${this.busy || this.usbOpen} @cr-change=${(event) => { this.project = event.detail.value; this.image = null; this.file = null; }}></cr-bar-select></div>
        ${!this.projects.length ? html`<p class="cr-hint" data-ota-no-projects>${t('esp32Ota.noProjects')}</p>` : nothing}
        <div class="devices-actions"><cr-bar-button variant="primary" data-ota-usb ?disabled=${this.busy} @click=${() => { this.usbOpen = true; }}>${t('esp32Ota.usbConnect')}</cr-bar-button>
        <cr-bar-button data-ota-starter ?disabled=${this.busy || !this.project} @click=${this.selectStarter}>${t('esp32Ota.useStarter')}</cr-bar-button></div>
      </div>
      <div class="cr-card esp32-ota-firmware cr-form">
        <label class="cr-field-label" for="ota-firmware">${t('esp32Ota.firmware')}</label>
        <input id="ota-firmware" data-ota-file type="file" accept=".bin,application/octet-stream" ?disabled=${this.busy} @change=${this.inspect}>
        <p class="cr-hint">${t('esp32Ota.firmwareHint')}</p>
        ${this.image ? html`<p>${this.file.name} · ${this.image.project} · ${this.image.version} · ${this.image.size} B</p><code class="esp32-ota-hash">${t('esp32Ota.hash')}: ${this.image.sha256}</code>` : nothing}
      </div>`}
      ${!this.loaded ? html`<p class="cr-hint">${t('devices.loading')}</p>` : !this.devices.length ? html`<p class="cr-hint" data-ota-empty>${t(this.mode === 'settings' ? 'settings.esp32RegistryEmpty' : 'esp32Ota.empty')}</p>` : nothing}
      <ul class="devices-list">${this.devices.map((d) => html`<li class="cr-card" data-ota-device=${d.id}>
        <div class="devices-card-head"><strong class="devices-card-name">${d.name}</strong><span class="devices-meta">${d.room}</span></div>
        <p class="devices-meta">${d.host}:${d.port} · ${t('esp32Ota.boardLabel')}</p>
        ${d.lastStatus ? html`<p>${t('esp32Ota.firmwareVersion', { version: d.lastStatus.version })} · ${d.lastStatus.project} · ${t('esp32Ota.signal', { value: d.lastStatus.rssi ?? '—' })}</p><p class="cr-hint">${t('esp32Ota.lastChecked')}: ${new Date(d.lastStatus.checkedAt).toLocaleString()}</p>` : html`<p class="cr-hint">${t('esp32Ota.unchecked')}</p>`}
        ${d.deployments[0] ? html`<p class="cr-status" data-tone=${d.deployments[0].status === 'installed' ? 'success' : ''}>${t(`esp32Ota.outcome.${d.deployments[0].status}`)}</p>` : nothing}
        <div class="devices-actions">
          <cr-bar-button data-ota-status ?disabled=${this.busy} @click=${() => this.refreshDevice(d)}>${t('esp32Ota.check')}</cr-bar-button>
          ${this.mode === 'settings' ? nothing : html`<cr-bar-button data-ota-deploy variant="primary" ?disabled=${this.busy || !this.image} @click=${() => { this.dialog = { kind: 'deploy', device: d }; }}>${t('esp32Ota.deploy')}</cr-bar-button>`}
          ${this.mode === 'deploy' ? nothing : html`<cr-bar-button data-ota-remove variant="danger" ?disabled=${this.busy} @click=${() => { this.dialog = { kind: 'remove', device: d }; }}>${t('esp32Ota.remove')}</cr-bar-button>`}
        </div>
      </li>`)}</ul>
      ${this.renderDialog()}
      ${this.usbOpen ? html`<cr-esp32-usb-wizard .workspace=${this.workspace} .project=${this.project} .api=${this.call.bind(this)} @cr-esp32-usb-close=${() => { this.usbOpen = false; }} @cr-esp32-registered=${() => this.run(() => this.reload())}></cr-esp32-usb-wizard>` : nothing}
    </section>`;
  }
}

if (!customElements.get('cr-esp32-ota')) customElements.define('cr-esp32-ota', CrEsp32Ota);
export { CrEsp32Ota };
