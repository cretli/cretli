import { LitElement, html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import { Esp32SerialSession, flashStarter, fetchStarter, fetchStarterManifest, deviceToken, isSerialSupported, preloadSerialSupport, requestSerialPort } from './esp32Usb.js';
import { Esp32UsbDiagnostics } from './esp32UsbDiagnostics.js';
import { applicationForm, applicationValues } from './esp32Application.js';
import '../../components/ui/cr-collapsible.js';

class CrEsp32UsbWizard extends LitElement {
  static properties = { api: { attribute: false }, workspace: { type: String }, project: { type: String }, manifest: { state: true }, choices: { state: true }, stage: { state: true }, busy: { state: true }, error: { state: true }, progress: { state: true }, info: { state: true }, result: { state: true }, acknowledged: { state: true }, firmwareWritten: { state: true }, scanPhase: { state: true }, scanComplete: { state: true }, availableVersion: { state: true }, diagnosticsOpen: { state: true }, diagnosticsText: { state: true }, copied: { state: true } };
  constructor() {
    super(); this.api = null; this.stage = 'connect'; this.busy = false; this.error = ''; this.progress = 0; this.info = null; this.result = null; this.acknowledged = false; this.firmwareWritten = false;
    this.workspace = ''; this.project = ''; this.manifest = null; this.choices = {};
    this.values = { name: '', room: '', ssid: '', password: '' }; this.token = ''; this.closed = false;
    this.scanPhase = ''; this.scanComplete = false;
    this.availableVersion = ''; this.diagnosticsOpen = false; this.diagnosticsText = ''; this.copied = false; this.diagnostics = new Esp32UsbDiagnostics();
  }
  createRenderRoot() { return this; }
  connectedCallback() {
    super.connectedCallback(); preloadSerialSupport();
    this.manifestReady = fetchStarterManifest(fetch, this).then((manifest) => { if (!this.closed) { this.manifest = manifest; this.availableVersion = manifest.version || ''; this.log({ type: 'starter-version', version: manifest.version }); } }).catch(() => {});
  }
  disconnectedCallback() { super.disconnectedCallback(); this.closed = true; void this.closePort(); this.values.password = ''; this.token = ''; }
  async closePort() { await this.session?.close(); await this.transport?.disconnect().catch(() => {}); }
  log(event) { this.diagnostics.add(event); if (!this.closed) { this.diagnosticsText = this.diagnostics.text(); this.copied = false; } }
  async copyDiagnostics() {
    this.copied = false;
    try { await navigator.clipboard.writeText(this.diagnostics.text()); this.copied = true; }
    catch { this.diagnosticsOpen = true; await this.updateComplete; this.querySelector('#usb-diagnostics')?.shadowRoot?.querySelector('textarea')?.select(); }
  }
  async run(fn) {
    if (this.busy) return;
    this.busy = true; this.error = '';
    try { await fn(); } catch (err) {
      const diagnostic = { 'usb-configuration-unconfirmed': 'usbConfigurationUnconfirmed', 'usb-board-brownout': 'usbBrownout', 'usb-board-crashed': 'usbCrashed', 'usb-board-watchdog': 'usbWatchdog', 'usb-board-restarted': 'usbRestarted', 'ble-init-timeout': 'usbBleInitFailed', 'ble-init-failed': 'usbBleInitFailed', 'ble-scan-timeout': 'usbScanTimedOut', 'ble-scan-start-failed': 'usbScanTimedOut' }[err.message];
      if (!this.closed) { this.error = diagnostic ? t(`esp32Ota.${diagnostic}`) : t('esp32Ota.error', { code: err.message }); this.diagnosticsOpen = true; }
    }
    finally { if (!this.closed) this.busy = false; }
  }
  connect() {
    // Keep the permission picker in the direct click gesture, especially on Android.
    const selected = requestSerialPort();
    void this.run(async () => { this.port = await selected; if (!this.closed) this.stage = 'install'; });
  }
  async configure() {
    this.stage = 'starting';
    // A failed/read-ended stream must not be reused by the next configuration attempt.
    await this.session?.close(); this.session = null;
    const session = new Esp32SerialSession(this.port, { onEvent: (event) => { if (!this.closed && this.scanPhase) this.scanPhase = event.phase; }, onDiagnostic: (event) => this.log(event) });
    this.session = session;
    try {
      await session.open();
      const info = await session.identify();
      if (this.closed) return;
      if (this.project) { await this.manifestReady; if (!this.manifest) throw new Error('starter-not-available'); }
      this.info = info; this.values.name ||= info.name || ''; for (const field of applicationForm(this.manifest).fields) this.values[field.key] ??= info[field.key] ?? field.default;
      this.stage = 'configure';
    } catch (error) {
      await session.close(); if (this.session === session) this.session = null;
      if (!this.closed) this.stage = 'reconnect';
      throw error;
    }
  }
  reconnect() {
    const selected = requestSerialPort();
    void this.run(async () => {
      const port = await selected;
      await this.closePort(); this.session = null; this.transport = null; this.port = port;
      await this.configure();
    });
  }
  install() {
    void this.run(async () => {
      const release = await fetchStarter(fetch, this);
      this.manifest = release.manifest;
      if (this.closed) return;
      this.availableVersion = release.manifest.version || ''; this.log({ type: 'starter-version', version: release.manifest.version });
      await this.session?.close(); this.session = null;
      this.progress = 0;
      this.log({ type: 'flash-start' });
      await flashStarter(this.port, release, (value) => { this.progress = value; }, (transport) => { this.transport = transport; });
      this.firmwareWritten = true;
      this.log({ type: 'flash-written' });
      if (!this.closed) await this.configure();
    });
  }
  applicationAction(action) {
    void this.run(async () => {
      let data;
      try { data = await this.session.command(action.command, action.params, 25000); }
      catch (error) {
        if (error.message === 'usb-command-timeout' || error.message.startsWith('usb-board-') || error.message === 'usb-disconnected') {
          const session = this.session;
          const observed = await session?.collectFaultDiagnostics();
          if (observed && !this.closed) this.info = observed;
          const code = session?.lastFault || error.message;
          await session?.close(); this.session = null;
          if (!this.closed) this.stage = 'reconnect';
          throw new Error(code);
        }
        throw error;
      }
      const rows = data[action.result];
      if (this.closed) return;
      if (!Array.isArray(rows)) throw new Error('invalid-application-response');
      this.choices = { ...this.choices, [action.target]: rows.slice(0, 100).filter((row) => typeof row?.[action.value] === 'string').map((row) => ({ value: row[action.value].slice(0, 128), label: String(row[action.labelKey] || row[action.value]).slice(0, 200), extra: Object.fromEntries(Object.entries(action.extraFields).map(([key, from]) => [key, row[from]])) })) };
    });
  }
  applicationFields() {
    const form = applicationForm(this.manifest);
    return html`${form.fields.map((field) => html`<div class="cr-field"><label class="cr-field-label" for=${`usb-app-${field.key}`}>${field.label}</label>
      ${this.choices[field.key]?.length ? html`<cr-bar-select id=${`usb-app-${field.key}`} aria-label=${field.label} .value=${String(this.values[field.key] ?? '')} .options=${[{ value: '', label: '—' }, ...this.choices[field.key]]} ?disabled=${this.busy} @cr-change=${(event) => { this.values[field.key] = event.detail.value; Object.assign(this.values, this.choices[field.key].find((row) => row.value === event.detail.value)?.extra || {}); this.requestUpdate(); }}></cr-bar-select>` : html`<cr-bar-input id=${`usb-app-${field.key}`} aria-label=${field.label} type=${field.type} .value=${String(this.values[field.key] ?? field.default)} ?disabled=${this.busy} @input=${(event) => { this.values[field.key] = event.target.value; }}></cr-bar-input>`}
    </div>`)}${form.actions.map((action) => html`<cr-bar-button data-usb-app-action ?disabled=${this.busy} @click=${() => this.applicationAction(action)}>${action.label}</cr-bar-button>`)}`;
  }
  save() {
    void this.run(async () => {
      if (!this.values.name.trim() || !this.values.ssid) throw new Error('name-and-wifi-required');
      this.token ||= deviceToken();
      const { name, room, ssid, password } = this.values;
      this.info = await this.session.configure({ name, room, ssid, password, ...applicationValues(applicationForm(this.manifest), this.values), token: this.token }, { receipts: this.info.configurationReceipts === true });
      this.values.password = '';
      await this.waitForWifi();
    });
  }
  async waitForWifi() {
    this.stage = 'joining';
    const deadline = Date.now() + 45000;
    while (!this.closed && Date.now() < deadline) {
      let info;
      try { info = await this.session.command('info', {}, Math.min(6000, Math.max(1, deadline - Date.now()))); }
      catch (error) {
        if (error.message !== 'usb-command-timeout') { if (!this.closed) this.stage = 'configure'; throw error; }
        await new Promise((resolve) => setTimeout(resolve, 1000)); continue;
      }
      if (info.host) { this.info = info; await this.register(); return; }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    if (!this.closed) { this.stage = 'configure'; throw new Error('wifi-connection-failed'); }
  }
  async register() {
    this.stage = 'register';
    const { device } = await this.api('/devices', { method: 'POST', body: { name: this.values.name, room: this.values.room, host: this.info.host, port: 80, token: this.token, hardwareId: this.info.hardwareId } });
    if (this.closed) return;
    this.result = { device, connection: JSON.stringify({ host: this.info.host, port: applicationForm(this.manifest).connection.port, token: this.token }) };
    this.stage = 'done';
    this.dispatchEvent(new CustomEvent('cr-esp32-registered', { bubbles: true }));
    await this.closePort();
  }
  field(key, type = 'text') {
    return html`<div class="cr-field"><label class="cr-field-label" for=${`usb-${key}`}>${t(`esp32Ota.${key}`)}</label><cr-bar-input id=${`usb-${key}`} type=${type} .value=${this.values[key]} ?disabled=${this.busy} autocomplete=${type === 'password' ? 'new-password' : 'off'} @input=${(e) => { this.values[key] = e.target.value; }}></cr-bar-input></div>`;
  }
  finish() { if (!this.busy) this.dispatchEvent(new CustomEvent('cr-esp32-usb-close', { bubbles: true })); }
  render() {
    return html`<cr-dialog open .persistent=${this.busy} .heading=${t('esp32Ota.usbTitle')} @cr-dialog-close=${this.finish}>
      <div class="esp32-ota-form cr-form">
        ${this.info ? html`<p data-usb-version><strong>${t('esp32Ota.firmwareVersion', { version: this.info.version || t('esp32Ota.usbUnknownVersion') })}</strong></p>` : nothing}
        ${this.availableVersion ? html`<p class="cr-hint" data-usb-starter-version>${t('esp32Ota.usbStarterVersion', { version: this.availableVersion })}</p>` : nothing}
        ${this.stage === 'connect' ? html`<p>${t('esp32Ota.usbIntro')}</p><p class="cr-hint">${t(isSerialSupported() ? 'esp32Ota.usbCompatibility' : 'esp32Ota.usbUnsupported')}</p>` : nothing}
        ${this.stage === 'install' ? html`<p>${t('esp32Ota.usbInstallHint')}</p><label class="cr-check"><input data-usb-ack type="checkbox" ?checked=${this.acknowledged} ?disabled=${this.busy} @change=${(e) => { this.acknowledged = e.target.checked; }}>${t('esp32Ota.usbReplace')}</label><p class="cr-hint">${t('esp32Ota.usbBootHint')}</p>${this.busy ? html`<p role="status">${t('esp32Ota.usbProgress', { value: this.progress })}</p>` : nothing}` : nothing}
        ${this.stage === 'starting' || this.stage === 'reconnect' ? html`<p role="status" data-usb-starting>${t(this.stage === 'reconnect' ? 'esp32Ota.usbReconnectTitle' : this.firmwareWritten ? 'esp32Ota.usbWritten' : 'esp32Ota.usbStarting')}</p>
          <p class="cr-hint">${t(this.stage === 'reconnect' ? 'esp32Ota.usbReconnectHint' : 'esp32Ota.usbStartingHint')}</p>` : nothing}
        ${this.stage === 'configure' ? html`${this.field('name')}${this.field('room')}${this.field('ssid')}${this.field('password', 'password')}
          ${this.applicationFields()}
          <p class="cr-hint">${t('esp32Ota.usbPrivacy')}</p>` : nothing}
        ${this.stage === 'joining' ? html`<p role="status">${t('esp32Ota.usbJoining')}</p>` : nothing}
        ${this.stage === 'register' ? html`<p>${t('esp32Ota.usbRegistering')}</p>${!this.busy ? html`<cr-bar-button @click=${() => this.run(() => this.register())}>${t('esp32Ota.usbRetryRegister')}</cr-bar-button>` : nothing}` : nothing}
        ${this.stage === 'done' ? html`<p data-usb-done role="status">${t('esp32Ota.usbDone', { host: this.info.host })}</p>
          <p class="cr-hint">${applicationForm(this.manifest).connection.hint || t('esp32Ota.connectionHint')}</p><div class="cr-field"><label class="cr-field-label" for="usb-connection">${applicationForm(this.manifest).connection.label || t('esp32Ota.connectionLabel')}</label><cr-bar-textarea id="usb-connection" readonly .value=${this.result.connection}></cr-bar-textarea></div><p class="cr-hint">${t('esp32Ota.usbTokenHint')}</p>` : nothing}
        ${this.error ? html`<p role="alert" class="cr-status" data-tone="error">${this.error}</p>` : nothing}
        <cr-collapsible data-usb-diagnostics .open=${this.diagnosticsOpen} @cr-collapsible-toggle=${(event) => { this.diagnosticsOpen = event.detail.open; }}>
          <span slot="heading">${t('esp32Ota.usbDiagnostics')}</span>
          <div class="esp32-ota-form"><p class="cr-hint">${t('esp32Ota.usbDiagnosticsHint')}</p>
            <cr-bar-textarea id="usb-diagnostics" aria-label=${t('esp32Ota.usbDiagnostics')} readonly .rows=${6} .value=${this.diagnosticsText}></cr-bar-textarea>
            <cr-bar-button data-usb-copy-diagnostics @click=${this.copyDiagnostics}>${t(this.copied ? 'devices.copied' : 'esp32Ota.usbCopyDiagnostics')}</cr-bar-button></div>
        </cr-collapsible>
      </div>
      <div slot="actions"><cr-bar-button ?disabled=${this.busy} @click=${this.finish}>${t(this.stage === 'done' ? 'esp32Ota.usbClose' : 'devices.cancel')}</cr-bar-button>
        ${this.stage === 'connect' ? html`<cr-bar-button variant="primary" data-usb-connect ?disabled=${this.busy || !isSerialSupported()} @click=${this.connect}>${t('esp32Ota.usbConnect')}</cr-bar-button>` : nothing}
        ${this.stage === 'install' ? html`<cr-bar-button data-usb-configure ?disabled=${this.busy || !this.project} @click=${() => this.run(() => this.configure())}>${t('esp32Ota.usbAlreadyInstalled')}</cr-bar-button><cr-bar-button variant="primary" data-usb-install ?disabled=${this.busy || !this.acknowledged || !this.project} @click=${this.install}>${t('esp32Ota.usbInstall')}</cr-bar-button>` : nothing}
        ${this.stage === 'reconnect' ? html`<cr-bar-button data-usb-reselect ?disabled=${this.busy} @click=${this.reconnect}>${t('esp32Ota.usbReselect')}</cr-bar-button><cr-bar-button variant="primary" data-usb-configure ?disabled=${this.busy || !this.project} @click=${() => this.run(() => this.configure())}>${t('esp32Ota.usbRetryConfigure')}</cr-bar-button>` : nothing}
        ${this.stage === 'configure' ? html`<cr-bar-button variant="primary" data-usb-save ?disabled=${this.busy} @click=${this.save}>${t('esp32Ota.usbSave')}</cr-bar-button>` : nothing}
      </div>
    </cr-dialog>`;
  }
}
if (!customElements.get('cr-esp32-usb-wizard')) customElements.define('cr-esp32-usb-wizard', CrEsp32UsbWizard);
