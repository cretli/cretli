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
    return html`<p role="alert" class="cr-status" data-tone="error">${t('androidUsb.registerStatus.failed', { code: s.registerError })}</p>`;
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

  render() {
    const s = this.state;
    if (!s.available) return nothing;
    const statusKey = s.restored ? 'androidUsb.status.restored' : `androidUsb.status.${s.status}`;
    const retry = ['error', 'no_usb_device', 'no_adb_interface'].includes(s.status);
    const statusTone = s.statusTone;
    return html`<section class="android-usb-helper cr-card" data-android-usb-helper data-status=${s.status} aria-label=${t('androidUsb.title')} aria-busy=${s.busy ? 'true' : 'false'}>
      <h4 class="cr-section-title">${t('androidUsb.title')}</h4>
      <p class="cr-hint">${t('androidUsb.intro')}</p>
      ${s.usbDevice ? html`<p class="cr-hint">${t('androidUsb.usbDevice', { name: s.usbDevice })}</p>` : nothing}
      ${s.restored && s.registerState ? nothing : html`<p role="status" class="cr-status" data-tone=${statusTone || nothing}>${t(statusKey)}</p>`}
      ${this.renderUsbRoleHint()}
      ${s.error ? html`<p role="alert" class="cr-status" data-tone="error">${this.errorMessage(s.error)}</p>` : nothing}
      ${s.endpoint ? html`<p class="android-usb-endpoint">${t('androidUsb.endpoint', { endpoint: s.endpoint })}${s.model ? html` · <span>${s.model}</span>` : nothing}</p>` : nothing}
      ${this.renderRegisterStatus()}
      <div class="android-usb-actions">
        ${!s.supported || s.busy || s.endpoint ? nothing : retry
          ? html`<cr-bar-button data-usb-adb-retry variant="primary" @click=${() => void s.retry()}>${t('androidUsb.retry')}</cr-bar-button>`
          : html`<cr-bar-button data-usb-adb-start variant="primary" @click=${() => void s.start()}>${t('androidUsb.start')}</cr-bar-button>`}
        ${s.endpoint && s.registerState !== 'connected' && !s.busy ? html`<cr-bar-button data-usb-adb-register ?disabled=${!this.workspace} @click=${() => void s.registerCurrent()}>${t('androidUsb.register')}</cr-bar-button>` : nothing}
        ${s.endpoint || (s.supported && s.error) ? html`<cr-bar-button data-usb-adb-reset ?disabled=${s.busy} @click=${() => void s.reset()}>${t('androidUsb.reset')}</cr-bar-button>` : nothing}
      </div>
      ${s.endpoint ? html`<p class="cr-hint">${t('androidUsb.rebootNote')}</p>` : nothing}
    </section>`;
  }
}

if (!customElements.get('cr-android-usb-helper')) {
  customElements.define('cr-android-usb-helper', CrAndroidUsbHelper);
}

export { CrAndroidUsbHelper };
