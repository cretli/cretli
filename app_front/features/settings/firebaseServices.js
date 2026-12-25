import { LitElement, html, nothing } from 'lit';
import { readBarInputLiveValue } from '../../components/ui/read-bar-input-live-value.js';
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';

class CrFirebaseServices extends LitElement {
  static properties = {
    chat: {}, project: {}, apps: { attribute: false },
    report: { state: true }, message: { state: true }, selected: { state: true },
  };

  constructor() {
    super();
    this.chat = '';
    this.project = '';
    /** @type {Array<{id: string, name?: string, namespace?: string, platform: string}>} */
    this.apps = [];
  }

  createRenderRoot() { return this; }

  async run(action, app) {
    const field = action === 'issues' ? 'report' : 'message';
    if (this[field]?.state === 'loading') return;
    const payload = { action, project: this.project };
    if (app) payload.app = app;
    else {
      for (const key of ['token', 'title', 'body']) {
        payload[key] = readBarInputLiveValue(this.querySelector(`[data-fcm="${key}"]`)).trim();
      }
      if (!payload.title || !payload.body || !payload.token) {
        this.message = { state: 'fillMessage' };
        return;
      }
      if (action === 'send') payload.confirmation = this.message?.confirmation;
    }
    const pending = { state: 'loading' };
    this[field] = pending;
    try {
      const response = await cretliApiFetch(`/api/firebase/service/${encodeURIComponent(this.chat)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload), cache: 'no-store',
      });
      const result = await response.json();
      if (!this.isConnected || this[field] !== pending) return;
      if (!result?.state) throw new Error();
      this[field] = result;
      if (result.state === 'sent') /** @type {import('../../components/ui/cr-bar-input.js').CrBarInput} */ (this.querySelector('[data-fcm="token"]')).value = '';
    } catch {
      if (this[field] === pending) this[field] = { state: action === 'send' ? 'sendUnknown' : 'serviceFailed' };
    }
  }

  status(result, api) {
    if (!result) return nothing;
    const { state } = result;
    const tone = ['validated', 'sent'].includes(state) ? 'success' : state === 'loading' ? 'info' : 'error';
    return html`<p class="cr-alert" role="status" data-tone=${tone}>${t('firebase.' + (state === 'loading' ? 'serviceBusy' : state === 'invalid_request' ? 'badInput' : state))}
      ${state === 'apiDisabled' ? html`<a target="_blank" rel="noopener noreferrer"
        href=${`https://console.cloud.google.com/apis/library/${api}.googleapis.com?project=${this.project}`}>Google Cloud ↗</a>` : nothing}
    </p>`;
  }

  render() {
    const options = this.apps?.map(a => ({ value: a.id, label: `${a.name || a.namespace || a.id} · ${a.platform}` }));
    const app = this.selected || options?.[0]?.value;
    const busy = this.message?.state === 'loading';
    const confirmed = !!this.message?.confirmation;
    return html`
      ${app ? html`<section class="cr-card cr-settings-card">
        <h3 class="cr-section-title">Crashlytics</h3>
        <p class="cr-hint">${t('firebase.reportHint')}</p>
        <cr-bar-select .options=${options} .value=${app} aria-label=${t('firebase.apps')}
          @cr-change=${e => { this.selected = e.detail.value; this.report = null; }}></cr-bar-select>
        <div class="cr-row"><cr-bar-button ?disabled=${this.report?.state === 'loading'}
          @click=${() => this.run('issues', app)}>${t('firebase.getReport')}</cr-bar-button>
          <a target="_blank" rel="noopener noreferrer"
            href=${`https://console.firebase.google.com/project/${this.project}/crashlytics`}>Firebase Console ↗</a></div>
        ${this.report?.state === 'report' ? this.report.issues.length ? this.report.issues.map(issue => html`
          <div class="cr-field"><strong>${issue.title}</strong>
            <span class="cr-meta-text">${issue.type} · ${t('firebase.events')} ${issue.events} · ${t('firebase.users')} ${issue.users}</span>
          </div>`) : html`<p class="cr-hint">${t('firebase.noIssues')}</p>`
          : this.status(this.report, 'firebasecrashlytics')}
      </section>` : nothing}
      <section class="cr-card cr-settings-card">
        <h3 class="cr-section-title">Firebase Cloud Messaging</h3>
        <p class="cr-hint">${t('firebase.fcmHint')} <strong>${this.project}</strong></p>
        ${['token', 'title', 'body'].map((key, index) => html`<div class="cr-field">
          <span class="cr-field-label">${t('firebase.fcm_' + key)}</span>
          <cr-bar-input data-fcm=${key} type=${index ? 'text' : 'password'} .maxLength=${[4096, 100, 500][index]}
            aria-label=${t('firebase.fcm_' + key)} ?disabled=${busy}
            @input=${() => { this.message = null; }}></cr-bar-input>
        </div>`)}
        ${this.status(this.message, 'fcm')}
        <div class="cr-row">
          <cr-bar-button ?disabled=${busy} @click=${() => this.run('validate')}>${t('firebase.validate')}</cr-bar-button>
          ${confirmed ? html`<cr-bar-button variant="primary" @click=${() => this.run('send')}>${t('firebase.send')}</cr-bar-button>` : nothing}
        </div>
      </section>`;
  }
}
if (!customElements.get('cr-firebase-services')) customElements.define('cr-firebase-services', CrFirebaseServices);
