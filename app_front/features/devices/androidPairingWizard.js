import { LitElement, html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import '../../components/ui/index.js';
import {
  AndroidPairingState,
  PAIRING_PROGRESS_STEPS,
  isPollingPairingState,
  pairingErrorInfo,
  pairingRemaining,
  parseSafeQrSvg,
} from './androidPairingState.js';

const STEP_KEYS = Object.freeze({
  'waiting-scan': 'androidLab.pairing.step.waitingScan',
  pairing: 'androidLab.pairing.step.pairing',
  connecting: 'androidLab.pairing.step.connecting',
  'switching-tcp': 'androidLab.pairing.step.switchingTcp',
  registering: 'androidLab.pairing.step.registering',
  done: 'androidLab.pairing.step.done',
});

/**
 * "Pair device" wizard dialog (`cr-dialog`) for Android Lab.
 * Light DOM like `cr-android-lab`, using shared `.cr-form`, `.cr-tabs`, and `--cr-*` tokens.
 */
class CrAndroidPairingWizard extends LitElement {
  static properties = {
    workspace: { type: String },
  };

  constructor() {
    super();
    this.workspace = '';
    this.state = new AndroidPairingState({
      changed: () => this.requestUpdate(),
      onPaired: (device) => {
        this.dispatchEvent(new CustomEvent('cr-android-paired', { detail: { device }, bubbles: true, composed: true }));
      },
    });
    this._cachedSvgText = '';
    /** @type {SVGElement | null} */
    this._cachedSvgNode = null;
    this.onLanguage = () => this.requestUpdate();
    /** @type {any} */
    this.ticker = null;
  }

  createRenderRoot() { return this; }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('cr-lang-changed', this.onLanguage);
    this.ticker = setInterval(() => {
      if (this.state.open && this.state.session && !this.state.busy) {
        this.state.tick();
        this.requestUpdate();
      }
    }, 1000);
  }

  disconnectedCallback() {
    clearInterval(this.ticker);
    this.ticker = null;
    this.clearCachedSvg();
    this.clearCodeInputDom();
    this.state.dispose();
    window.removeEventListener('cr-lang-changed', this.onLanguage);
    super.disconnectedCallback();
  }

  willUpdate(changed) {
    if (changed.has('workspace')) {
      this.clearCachedSvg();
      this.clearCodeInputDom();
      this.state.setWorkspace(this.workspace);
    }
  }

  updated() {
    // Ensure the DOM code input never retains a cleared code value.
    if (!this.state.code) this.clearCodeInputDom();
    if (!this.state.qrSvg) this.clearCachedSvg();
  }

  clearCachedSvg() {
    this._cachedSvgText = '';
    this._cachedSvgNode = null;
  }

  clearCodeInputDom() {
    const el = /** @type {HTMLInputElement | null} */ (this.querySelector('[data-pairing-code]'));
    if (el && el.value) el.value = '';
  }

  getQrNode() {
    const svgText = this.state.qrSvg;
    if (!svgText) {
      this.clearCachedSvg();
      return null;
    }
    if (svgText !== this._cachedSvgText) {
      this._cachedSvgText = svgText;
      this._cachedSvgNode = parseSafeQrSvg(svgText, { ariaLabel: t('androidLab.pairing.qrAlt') });
    }
    return this._cachedSvgNode;
  }

  open() {
    this.clearCachedSvg();
    this.clearCodeInputDom();
    this.state.openWizard();
  }

  close() {
    this.clearCachedSvg();
    this.clearCodeInputDom();
    this.state.close();
  }

  onDialogClose() {
    if (this.state.open) this.close();
  }

  async onSubmitCode() {
    this.clearCodeInputDom();
    await this.state.submitCode();
    this.clearCodeInputDom();
  }

  async onSubmitConnectPort() {
    await this.state.submitConnectPort();
  }

  renderProgress() {
    const session = this.state.session;
    if (!session) return nothing;
    const steps = session.mode === 'qr'
      ? PAIRING_PROGRESS_STEPS
      : PAIRING_PROGRESS_STEPS.filter((step) => step !== 'waiting-scan');
    const currentIdx = steps.indexOf(session.state);
    if (currentIdx < 0) return nothing;
    return html`<ol class="android-pairing-steps" data-pairing-progress>
      ${steps.map((step, idx) => {
        const status = idx < currentIdx || session.state === 'done' ? 'done' : idx === currentIdx ? 'active' : 'pending';
        return html`<li class="android-pairing-step" data-step=${step} data-step-status=${status}>
          <span class="android-pairing-step-dot" aria-hidden="true"></span>
          <span>${t(STEP_KEYS[step])}</span>
        </li>`;
      })}
    </ol>`;
  }

  renderCodeForm() {
    const s = this.state;
    const disabled = s.busy || isPollingPairingState(s.session?.state);
    return html`<div class="android-pairing-section cr-form" data-pairing-code-form>
      <p class="cr-hint">${t('androidLab.pairing.codeSteps')}</p>
      <div class="cr-field">
        <label class="cr-field-label" for="android-pairing-host">${t('androidLab.pairing.hostLabel')}</label>
        <input id="android-pairing-host" data-pairing-host type="text" autocomplete="off" placeholder="192.0.2.50"
          .value=${s.host} ?disabled=${disabled} @input=${(e) => { s.host = e.target.value; }} />
      </div>
      <div class="android-pairing-inline">
        <div class="cr-field">
          <label class="cr-field-label" for="android-pairing-port">${t('androidLab.pairing.pairPortLabel')}</label>
          <input id="android-pairing-port" data-pairing-port type="text" inputmode="numeric" autocomplete="off" placeholder="37123"
            .value=${s.pairPort} ?disabled=${disabled} @input=${(e) => { s.pairPort = e.target.value; }} />
        </div>
        <div class="cr-field">
          <label class="cr-field-label" for="android-pairing-code">${t('androidLab.pairing.codeLabel')}</label>
          <input id="android-pairing-code" data-pairing-code type="text" inputmode="numeric" autocomplete="off" maxlength="6" placeholder="123456"
            .value=${s.code} ?disabled=${disabled} @input=${(e) => { s.code = e.target.value; }} />
        </div>
      </div>
      <div class="cr-field">
        <label class="cr-field-label" for="android-pairing-connect-port">${t('androidLab.pairing.connectPortOptionalLabel')}</label>
        <input id="android-pairing-connect-port" data-pairing-connect-port type="text" inputmode="numeric" autocomplete="off" placeholder="42155"
          .value=${s.connectPort} ?disabled=${disabled} @input=${(e) => { s.connectPort = e.target.value; }} />
        <span class="cr-hint">${t('androidLab.pairing.connectPortOptionalHint')}</span>
      </div>
      <p class="cr-hint android-pairing-security">${t('androidLab.pairing.tcpipNote')}</p>
    </div>`;
  }

  renderConnectPortStep() {
    const s = this.state;
    return html`<div class="android-pairing-section cr-form" data-pairing-connect-step>
      <p class="cr-status" data-tone="success">${t('androidLab.pairing.pairedNeedsPortTitle')}</p>
      <p class="cr-hint">${t('androidLab.pairing.pairedNeedsPortHint')}</p>
      <div class="cr-field">
        <label class="cr-field-label" for="android-pairing-connect-only">${t('androidLab.pairing.connectPortLabel')}</label>
        <input id="android-pairing-connect-only" data-pairing-connect-port type="text" inputmode="numeric" autocomplete="off" placeholder="42155"
          .value=${s.connectPort} ?disabled=${s.busy} @input=${(e) => { s.connectPort = e.target.value; }} />
      </div>
    </div>`;
  }

  renderQrMode(errorInfo) {
    const s = this.state;
    if (errorInfo?.showMdnsHelp) {
      return html`<div class="android-pairing-section" data-pairing-mdns-help>
        <p class="cr-hint">${t('androidLab.pairing.mdnsHelp')}</p>
      </div>`;
    }
    const qrNode = this.getQrNode();
    const remaining = pairingRemaining(s.session?.expiresAt, s.now());
    return html`<div class="android-pairing-section" data-pairing-qr-section>
      <p class="cr-hint">${t('androidLab.pairing.qrSteps')}</p>
      ${s.busy && !qrNode ? html`<p class="cr-hint" role="status">${t('androidLab.pairing.qrGenerating')}</p>` : nothing}
      ${qrNode ? html`<div class="android-pairing-qr" data-pairing-qr>${qrNode}</div>` : nothing}
      ${remaining && s.session?.state === 'waiting-scan' ? html`<p class="cr-hint android-pairing-timer" role="timer" data-pairing-countdown>${t('androidLab.pairing.expiresIn', { time: remaining.label })}</p>` : nothing}
      <p class="cr-hint android-pairing-security">${t('androidLab.pairing.tcpipNote')}</p>
    </div>`;
  }

  renderDone() {
    const device = this.state.session?.device;
    const label = device?.name || (device?.host ? `${device.host}:${device.port || 5555}` : '');
    return html`<div class="android-pairing-section" data-pairing-done-view>
      <p class="cr-status" data-tone="success">${t('androidLab.pairing.doneTitle', { name: label })}</p>
      <p class="cr-hint">${t('androidLab.pairing.doneNotice')}</p>
    </div>`;
  }

  renderActions(errorInfo) {
    const s = this.state;
    const stateName = s.session?.state || '';
    if (stateName === 'done') {
      return html`<div slot="actions">
        <cr-bar-button data-pairing-done variant="primary" @click=${() => this.close()}>${t('androidLab.pairing.doneAction')}</cr-bar-button>
      </div>`;
    }
    if (stateName === 'paired-needs-connect-port') {
      return html`<div slot="actions">
        <cr-bar-button data-pairing-cancel @click=${() => this.close()}>${t('androidLab.pairing.cancel')}</cr-bar-button>
        <cr-bar-button data-pairing-connect variant="primary" ?disabled=${s.busy} @click=${() => this.onSubmitConnectPort()}>${t('androidLab.pairing.connectAction')}</cr-bar-button>
      </div>`;
    }
    if (errorInfo?.showUseCode) {
      return html`<div slot="actions">
        <cr-bar-button data-pairing-cancel @click=${() => this.close()}>${t('androidLab.pairing.cancel')}</cr-bar-button>
        <cr-bar-button data-pairing-use-code variant="primary" @click=${() => s.switchMode('code')}>${t('androidLab.pairing.useCode')}</cr-bar-button>
      </div>`;
    }
    const isTerminalError = stateName === 'failed' || stateName === 'expired';
    return html`<div slot="actions">
      <cr-bar-button data-pairing-cancel @click=${() => this.close()}>${t('androidLab.pairing.cancel')}</cr-bar-button>
      ${isTerminalError ? html`<cr-bar-button data-pairing-retry variant="primary" ?disabled=${s.busy} @click=${() => s.retry()}>${t('androidLab.pairing.retry')}</cr-bar-button>` : nothing}
      ${s.mode === 'code' && !isTerminalError ? html`<cr-bar-button data-pairing-submit variant="primary" ?disabled=${s.busy || isPollingPairingState(stateName)} @click=${() => this.onSubmitCode()}>${t(s.busy ? 'androidLab.pairing.working' : 'androidLab.pairing.pairAction')}</cr-bar-button>` : nothing}
    </div>`;
  }

  render() {
    const s = this.state;
    const stateName = s.session?.state || '';
    const errorInfo = pairingErrorInfo(s.errorCode);
    const tabsDisabled = s.busy || ['pairing', 'connecting', 'switching-tcp', 'registering', 'paired-needs-connect-port', 'done'].includes(stateName);
    const showBody = s.open;

    return html`<cr-dialog class="android-pairing-dialog" ?open=${s.open} closable .heading=${t('androidLab.pairing.title')}
      .closeLabel=${t('androidLab.pairing.cancel')} @cr-dialog-close=${() => this.onDialogClose()}>
      ${showBody ? html`<div class="android-pairing-body" data-android-pairing-wizard data-pairing-state=${stateName || 'idle'}>
        <div class="cr-tabs android-pairing-tabs" role="tablist" aria-label=${t('androidLab.pairing.modeLabel')}>
          <button type="button" class="cr-tab" role="tab" data-pairing-tab="code" aria-selected=${s.mode === 'code' ? 'true' : 'false'}
            ?disabled=${tabsDisabled} @click=${() => s.switchMode('code')}>${t('androidLab.pairing.modeCode')}</button>
          <button type="button" class="cr-tab" role="tab" data-pairing-tab="qr" aria-selected=${s.mode === 'qr' ? 'true' : 'false'}
            ?disabled=${tabsDisabled} @click=${() => s.switchMode('qr')}>${t('androidLab.pairing.modeQr')}</button>
        </div>

        ${stateName === 'done'
          ? this.renderDone()
          : stateName === 'paired-needs-connect-port'
            ? this.renderConnectPortStep()
            : s.mode === 'qr'
              ? this.renderQrMode(errorInfo)
              : this.renderCodeForm()}

        ${this.renderProgress()}

        ${errorInfo ? html`<p class="cr-status" data-tone="error" role="alert" data-pairing-error=${s.errorCode}>${t(errorInfo.key, errorInfo.params)}</p>` : nothing}
      </div>
      ${this.renderActions(errorInfo)}` : nothing}
    </cr-dialog>`;
  }
}

if (!customElements.get('cr-android-pairing-wizard')) {
  customElements.define('cr-android-pairing-wizard', CrAndroidPairingWizard);
}

export { CrAndroidPairingWizard };
