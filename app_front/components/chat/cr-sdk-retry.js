import { LitElement, css, html } from 'lit';
import { t } from '../../i18n/index.js';

class CrSdkRetry extends LitElement {
  static properties = {
    retryAt: { type: Number, attribute: 'retry-at' },
    attempt: { type: Number },
    maxAttempts: { type: Number, attribute: 'max-attempts' },
    now: { state: true },
  };

  static styles = css`
    :host { display: block; color: var(--cr-warn); }
    span { display: block; margin-top: var(--cr-space-1); color: var(--cr-text-muted); font-size: var(--cr-font-size-sm); }
  `;

  constructor() {
    super();
    this.retryAt = 0;
    this.attempt = 1;
    this.maxAttempts = 3;
    this.now = Date.now();
    this.timer = null;
  }

  connectedCallback() {
    super.connectedCallback();
    const tick = () => {
      this.now = Date.now();
      clearTimeout(this.timer);
      if (this.retryAt > this.now || !this.hasUpdated) this.timer = setTimeout(tick, 250);
    };
    tick();
  }

  disconnectedCallback() {
    clearTimeout(this.timer);
    super.disconnectedCallback();
  }

  render() {
    const seconds = Math.max(0, Math.ceil((this.retryAt - this.now) / 1000));
    return html`<div role="status">${t('chat.sdkCapacityRetry')}
      <span>${seconds > 0
        ? t('chat.sdkRetryCountdown', { seconds, attempt: this.attempt, max: this.maxAttempts })
        : t('chat.sdkRetryStarting')}</span></div>`;
  }
}

if (globalThis.customElements && !customElements.get('cr-sdk-retry')) customElements.define('cr-sdk-retry', CrSdkRetry);
export { CrSdkRetry };
