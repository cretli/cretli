import { keyed } from 'lit/directives/keyed.js';
import { LitElement, html, nothing } from 'lit';
import { t } from '../../../i18n/index.js';
import { cretliApiFetch } from '../../../lib/cretliApiRequest.js';
import { readBarInputLiveValue } from '../../../components/ui/read-bar-input-live-value.js';
import './desktop/cr-desktop-widget.js';

const reasons = new Set(['owner', 'missing', 'locked', 'busy', 'recording', 'diagnostics',
  'loginError', 'desktopBusy', 'external', 'insecure', 'chromeError']);

class CrBrowserHandoff extends LitElement {
  static properties = {
    item: { attribute: false }, origin: { state: true }, image: { state: true },
    filled: { state: true }, busy: { state: true }, login: { state: true }, securityKey: { state: true }, message: { state: true }, ended: { state: true },
  };
  constructor() {
    super();
    this.item = null;
    this.generation = 0;
    // False only when the server saw a page without a password field.
    this.login = true;
    this.securityKey = false;
  }
  get maskedField() {
    return /** @type {(Element & {value: string}) | null} */ (this.querySelector('[data-manual]'));
  }
  createRenderRoot() { return this; }

  connectedCallback() {
    super.connectedCallback();
    // Loaded with the card, not with the module: node tests import this file without a bundler.
    void import('./browser-handoff.scss');
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.resetView();
  }

  clearLogin() {
    this.querySelectorAll('cr-bar-input').forEach(field => {
      // Autofill can change the native input without updating Lit's cached value.
      const input = field.shadowRoot?.querySelector('input');
      if (input) input.value = '';
      /** @type {any} */ (field).value = '';
    });
    this.filled = false;
  }

  fillLogin() {
    if (this.busy) return;
    const username = readBarInputLiveValue(this.querySelector('[data-username]'));
    const password = readBarInputLiveValue(this.querySelector('[data-password]'));
    if (!password) {
      this.message = 'passwordRequired';
      return;
    }
    this.clearLogin();
    void this.act('login', { username, password });
  }

  resetView() {
    clearTimeout(this.timer);
    this.generation = (this.generation || 0) + 1;
    this.origin = this.image = '';
    this.busy = false;
    this.message = '';
    this.login = true;
    this.securityKey = false;
    this.clearLogin();
  }

  async post(action, event = undefined) {
    const response = await cretliApiFetch('/api/chat-widgets/' + encodeURIComponent(this.item.id) + '/handoff', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, chatId: this.item.chatId, origin: this.origin, event }),
    });
    if (!response.ok) {
      const { reason } = await response.json().catch(() => ({})) || {};
      if (reasons.has(reason)) throw new Error(reason);
      if ([401, 403].includes(response.status)) throw new Error('forbidden');
      if (response.status === 404) throw new Error('missing');
      throw new Error(String(response.status));
    }
    return response.json();
  }

  async refresh(generation) {
    if (!this.isConnected || this.generation !== generation) return;
    try {
      const frame = await this.post('frame');
      if (this.generation !== generation) return;
      if (this.origin !== frame.origin) {
        this.clearLogin();
      }
      this.origin = frame.origin;
      this.image = frame.image;
      this.login = frame.login !== false;
      this.securityKey = frame.securityKey === true;
      if (this.message === 'frame') this.message = '';
    } catch (error) {
      if (this.generation !== generation) return;
      if (error.message !== '429') {
        this.image = '';
        this.message = 'frame';
      }
    }
    if (this.generation === generation) this.timer = setTimeout(() => this.refresh(generation), 900);
  }

  async act(action, event = undefined) {
    if (this.busy) return;
    this.busy = true;
    this.message = '';
    const generation = this.generation;
    try {
      const data = await this.post(action, event).catch(async error => {
        // Only retry a start explicitly rejected before the lock was acquired.
        if (action !== 'start' || error.message !== 'busy') throw error;
        await new Promise(resolve => setTimeout(resolve, 600));
        if (!this.isConnected || generation !== this.generation) throw error;
        return this.post('start');
      });
      if (!this.isConnected || generation !== this.generation) return;
      if (action === 'start') {
        this.origin = data.origin;
        if (!this.item.props.tabId) void this.refresh(generation);
      } else if (action === 'login') {
        if (data.filled !== true) throw new Error('loginError');
        this.filled = true;
      } else if (action !== 'input') {
        this.resetView();
        this.ended = data.resumed === false ? 'manual' : action === 'finish' ? 'returned' : 'cancelled';
      }
    } catch (error) {
      if (generation !== this.generation) return;
      this.message = reasons.has(error.message) || error.message === 'forbidden' ? error.message
        : action === 'login' ? 'loginError' : action === 'input' ? 'inputError' : 'error';
    } finally { if (this.generation === generation) this.busy = false; }
  }

  typeText() {
    const field = this.maskedField;
    if (!field || this.busy) return;
    const text = field.value;
    field.value = '';
    if (text) void this.act('input', { kind: 'key', action: 'type', text });
  }

  render() {
    const label = key => t('handoff.' + key);
    if (this.ended) return html`<p role="status">${label(this.ended)}</p>`;
    const chrome = !!this.item.props.tabId;
    const button = (key, click, primary = false) => html`<cr-bar-button variant=${primary ? 'primary' : nothing} ?disabled=${this.busy} @click=${click}>${label(key)}</cr-bar-button>`;
    const key = value => this.act('input', { kind: 'key', action: 'press', key: value });
    return html`<div class="browser-handoff"><strong class="browser-handoff-title">${label(chrome ? 'chrome' : 'browser')}</strong>
      ${this.message ? html`<cr-alert tone="error" role="alert">${label(this.message)}</cr-alert>` : nothing}
      ${!this.origin ? html`<p class="cr-hint">${label(chrome ? 'desktopHint' : 'intro')}</p>` : html`
        <bdi class="browser-handoff-origin" dir="ltr">${this.origin}</bdi>
        ${(chrome || this.image) && this.login ? html`
          <div class="browser-handoff-login">
            <cr-bar-input data-username autocomplete="username" placeholder=${label('username')} aria-label=${label('username')}></cr-bar-input>
            <cr-bar-input data-password type="password" autocomplete="current-password" placeholder=${label('password')} aria-label=${label('password')}></cr-bar-input>
            <div>${button('fill', () => this.fillLogin(), true)}</div>
            <p class="cr-hint" role="status">${label(this.filled ? 'filled' : 'fillHint')}</p>
          </div>` : nothing}
        ${this.securityKey ? html`<cr-alert tone="info" role="status">${label('securityKey')}</cr-alert>` : nothing}
        ${chrome || this.image ? html`<p class="cr-hint">${label(chrome ? 'desktopHint' : 'hint')}</p>` : nothing}
        ${chrome ? html`<cr-desktop-widget secure-input .props=${{ title: label('chrome') }} .live=${true}></cr-desktop-widget>`
        : this.image ? html`
          <img class="browser-handoff-screen" alt=${label('screen')} src=${'data:image/jpeg;base64,' + this.image}
            @click=${e => this.act('input', { kind: 'pointer', action: 'click',
              point: { x: e.offsetX, y: e.offsetY }, preview: { width: e.target.clientWidth, height: e.target.clientHeight } })}>
          <div class="browser-handoff-type">
          <cr-bar-input data-manual type="password" autocomplete="off" aria-label=${label('masked')} placeholder=${label('masked')}
            @keydown=${e => { if (e.key === 'Enter' && !this.busy) this.typeText(); }}></cr-bar-input>
          ${button('type', () => this.typeText(), true)}</div>
          <div class="browser-handoff-actions">
          ${button('enter', () => key('Enter'))} ${button('backspace', () => key('Backspace'))}
          ${button('up', () => key('PageUp'))} ${button('down', () => key('PageDown'))}
          </div>
        ` : !this.message ? html`<p class="cr-hint" role="status">${label('loading')}</p>` : nothing}
        <p class="cr-hint">${label('confirm')}</p>
      `}
      <div class="browser-handoff-actions">
        ${this.origin ? button('finish', () => this.act('finish'), true)
          : button(this.message ? 'retry' : 'start', () => this.act('start'), true)}
        ${button('cancel', () => this.act('cancel'))}
      </div></div>`;
  }
}
customElements.define('cr-browser-handoff', CrBrowserHandoff);

export function renderBrowserHandoff(item) {
  return item.state === 'live' ? keyed(item.id, html`<cr-browser-handoff .item=${item}></cr-browser-handoff>`) : nothing;
}
