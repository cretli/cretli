import { LitElement, html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import { getMobileBridge } from '../../core/mobileBridge.js';
import { AndroidUsbHelperState } from './androidUsbHelperState.js';
import '../../components/ui/index.js';
import './android-usb.scss';

export { AndroidUsbHelperState };

class CrAndroidUsbHelper extends LitElement {
  static properties = {
    workspace: { type: String },
    bridge: { attribute: false },
  };

  constructor() {
    super();
    this.workspace = '';
    this.bridge = null;
    this.state = new AndroidUsbHelperState({
      bridge: getMobileBridge(),
      changed: () => this.requestUpdate(),
      onRegistered: (detail) => {
        this.dispatchEvent(new CustomEvent('cr-android-usb-registered', { detail, bubbles: true, composed: true }));
      },
    });
    this.onResume = () => {
      if (!document.hidden && !this.closest('[hidden]')) void this.state.refresh();
    };
    this.onLanguage = () => this.requestUpdate();
    this.onNativeState = (event) => this.state.applyNativeState(/** @type {CustomEvent} */ (event).detail);
  }

  createRenderRoot() { return this; }

  connectedCallback() {
    super.connectedCallback();
    // A previous disconnect disposed the state; re-attaching must resume native updates.
    this.state.activate();
    if (this.bridge) this.state.bridge = this.bridge;
    else if (!this.state.bridge) this.state.bridge = getMobileBridge();
    document.addEventListener('visibilitychange', this.onResume);
    window.addEventListener('focus', this.onResume);
    window.addEventListener('cr-lang-changed', this.onLanguage);
    window.addEventListener('cretli-usb-adb-state', this.onNativeState);
    if (this.state.available) void this.state.refresh();
  }

  disconnectedCallback() {
    document.removeEventListener('visibilitychange', this.onResume);
    window.removeEventListener('focus', this.onResume);
    window.removeEventListener('cr-lang-changed', this.onLanguage);
    window.removeEventListener('cretli-usb-adb-state', this.onNativeState);
    this.state.dispose();
    super.disconnectedCallback();
  }

  willUpdate(changed) {
    if (changed.has('bridge') && this.bridge) {
      this.state.bridge = this.bridge;
      if (this.state.available) void this.state.refresh();
    }
    if (changed.has('workspace')) {
      this.state.setWorkspace(this.workspace);
    }
  }

  errorMessage(code) {
    const key = `androidUsb.errors.${code}`;
    const translated = t(key);
    return translated === key ? t('androidUsb.errors.usb-adb-failed') : translated;
  }

  renderRegisterStatus() {
    const s = this.state;
    if (!s.registerState) return nothing;
    if (['marking', 'connecting'].includes(s.registerState)) {
      return html`<p role="status" class="cr-hint">${t(`androidUsb.registerStatus.${s.registerState}`)}</p>`;
    }
    if (s.registerState === 'registering') {
      return html`<p role="status" class="cr-hint">${t('androidUsb.registerStatus.registering', { endpoint: s.registerEndpoint })}</p>`;
    }
    if (s.registerState === 'connected') {
      return html`<p role="status" class="cr-status" data-tone="success">${t('androidUsb.registerStatus.connected', { endpoint: s.registerEndpoint })}</p>`;
    }
    if (s.registerState === 'offline') {
      return html`<p role="status" class="cr-status" data-tone="warning">${t('androidUsb.registerStatus.offline', { endpoint: s.registerEndpoint, state: s.registerConnectState })}</p>`;
    }
    if (s.registerState === 'noWorkspace') {
      return html`<p class="cr-hint">${t('androidUsb.registerStatus.noWorkspace', { endpoint: s.registerEndpoint })}</p>`;
    }
    return html`<p role="alert" class="cr-status" data-tone="error">${t(s.registerStep ? `androidUsb.registerStatus.${s.registerStep}Failed` : 'androidUsb.registerStatus.failed', { code: s.registerError })}</p>`;
  }

  renderUsbRoleHint() {
    const s = this.state;
    if (!s.showUsbRoleHint) return nothing;
    return html`<div class="android-usb-role-hint" data-usb-role-hint role="region" aria-label=${t('androidUsb.roleHint.title')}>
      <p class="android-usb-role-hint-title">${t('androidUsb.roleHint.title')}</p>
      ${s.usbPowerPlugged ? html`<p class="cr-hint" data-usb-power-plugged>${t('androidUsb.roleHint.usbPowerPlugged')}</p>` : nothing}
      <p class="cr-hint">${t('androidUsb.roleHint.steps')}</p>
      <p class="cr-hint">${t('androidUsb.roleHint.switchBack')}</p>
      <p class="cr-status" data-tone="warning" data-usb-battery-warning>${t('androidUsb.roleHint.batteryWarning')}</p>
      ${s.showOpenUsbSettings ? html`<div class="android-usb-role-hint-actions">
        <cr-bar-button data-usb-adb-open-settings @click=${() => void s.openUsbSettings()}>${t('androidUsb.roleHint.openSettings')}</cr-bar-button>
      </div>` : nothing}
    </div>`;
  }

  renderProgress() {
    const s = this.state;
    const steps = [
      ['linkStep', 'requesting_permission', 'downloading', 'connecting', 'waiting_rsa', 'reading_info', 'checking_target'],
      ['installStep', 'installing'],
      ['setupStep', 'provision', 'whitelist', 'firewall', 'grant'],
      ['startStep', 'launch', 'enabling_tcpip'],
      ['serverStep', 'ready'],
    ];
    const current = steps.findIndex(([, ...states]) => states.includes(s.status));
    if (!s.busy || !(s.installingHelper || s.installedWorkspace) || current < 0) return nothing;
    return html`<ol class="android-usb-progress">
      ${steps.map(([key], i) => html`<li aria-current=${i === current ? 'step' : nothing}>
        <span aria-hidden="true" class="mdi ${i < current ? 'mdi-check-circle' : i === current ? 'mdi-progress-clock' : 'mdi-circle-outline'}"></span>
        ${t(`androidUsb.${key}`)}
      </li>`)}
    </ol>`;
  }

  render() {
    const s = this.state;
    if (!s.available) return nothing;
    const showError = s.error && !s.showUsbRoleHint && s.status !== 'no_adb_interface';
    const retry = ['error', 'no_usb_device', 'no_adb_interface'].includes(s.status);
    const statusKey = s.restored ? 'androidUsb.status.restored' : `androidUsb.status.${s.status}`;
    const install = s.canInstall && !s.busy;
    const reset = s.endpoint || (s.supported && s.error);
    const register = s.endpoint && s.registerState !== 'connected' && !s.busy;
    const warning = s.error && s.installingHelper
      ? (s.portMayHaveOpened ? 'portUnknown' : 'portNotRequested') : '';
    const start = !s.showAdbStart ? nothing : retry
        ? html`<cr-bar-button data-usb-adb-retry variant="primary" @click=${() => void s.retry()}><span aria-hidden="true" class="mdi mdi-refresh"></span>${t('androidUsb.retry')}</cr-bar-button>`
        : html`<div class="android-usb-option">
          <p class="cr-hint">${t('androidUsb.temporary')}</p>
          <cr-bar-button data-usb-adb-start variant=${register ? nothing : 'primary'} @click=${() => void s.start()}><span aria-hidden="true" class="mdi mdi-wifi"></span>${t('androidUsb.start')}</cr-bar-button>
        </div>`;
    const installOption = html`
      ${install ? html`<div class="android-usb-option">
        <p class="cr-hint">${t('androidUsb.persistent')}</p>
        <cr-bar-button data-usb-adb-install variant=${s.installingHelper ? 'primary' : nothing} ?disabled=${!this.workspace} @click=${() => void s.install()}>
          <span aria-hidden="true" class="mdi mdi-download-outline"></span>${t(s.installingHelper ? 'androidUsb.retryInstall' : 'androidUsb.install')}
        </cr-bar-button>
      </div>` : nothing}
    `;
    const options = html`
      ${s.endpoint ? start : nothing}
      ${s.installingHelper && s.error ? nothing : installOption}
      ${reset ? html`<cr-bar-button data-usb-adb-reset ?disabled=${s.busy} @click=${() => void s.reset()}>${t('androidUsb.reset')}</cr-bar-button>` : nothing}`;
    return html`<section class="android-usb-helper cr-card" data-android-usb-helper data-status=${s.status} aria-label=${t('androidUsb.title')} aria-busy=${s.busy ? 'true' : 'false'}>
      <h4 class="cr-section-title"><span aria-hidden="true" class="mdi mdi-usb"></span>${t('androidUsb.title')}</h4>
      ${s.usbDevice ? html`<p class="cr-hint">${t('androidUsb.usbDevice', { name: s.usbDevice })}</p>` : nothing}
      ${this.renderProgress()}
      ${showError || (s.restored && s.registerState) ? nothing : html`<p role="status" class="cr-status" data-tone=${s.statusTone || nothing}>${t(statusKey)}</p>`}
      ${this.renderUsbRoleHint()}
      ${showError ? html`<p role="alert" class="cr-status" data-tone="error"><span aria-hidden="true" class="mdi mdi-alert-circle-outline"></span>${this.errorMessage(s.error)}</p>` : nothing}
      ${s.endpoint ? html`<p class="android-usb-endpoint">${t('androidUsb.endpoint', { endpoint: s.endpoint })}${s.model ? html` · <span>${s.model}</span>` : nothing}</p>` : nothing}
      ${this.renderRegisterStatus()}
      ${register ? html`<cr-bar-button data-usb-adb-register variant="primary" ?disabled=${!this.workspace} @click=${() => void s.registerCurrent()}>${t('androidUsb.register')}</cr-bar-button>` : nothing}
      ${s.endpoint ? html`<p class="cr-hint">${t(s.installedWorkspace ? 'androidUsb.installedNote' : 'androidUsb.rebootNote')}</p>` : nothing}
      ${s.endpoint ? nothing : start}
      ${warning || s.canInstall || s.installedWorkspace ? html`<div class="android-usb-warning">
        <span aria-hidden="true" class="mdi mdi-shield-alert-outline"></span>
        <div>${warning ? t(`androidUsb.${warning}`) : t('androidUsb.portWarning')}
          ${warning && install ? html`<p>${t('androidUsb.portWarning')}</p>` : nothing}
        </div>
      </div>` : nothing}
      ${s.installingHelper && s.error ? installOption : nothing}
      ${(retry || s.endpoint) && (install || reset)
        ? html`<details class="cr-disclosure"><summary>${t('androidUsb.more')}</summary>${options}</details>` : options}
      ${!s.busy && !s.endpoint ? html`<details class="cr-disclosure" ?open=${s.status === 'waiting_device'}>
        <summary>${t('androidUsb.prepare')}</summary>
        <p class="cr-hint">${t('androidUsb.intro')}</p>
        ${install ? html`<p class="cr-hint">${t('androidUsb.installHint')}</p>` : nothing}
      </details>` : nothing}
    </section>`;
  }
}

if (!customElements.get('cr-android-usb-helper')) {
  customElements.define('cr-android-usb-helper', CrAndroidUsbHelper);
}

export { CrAndroidUsbHelper };
