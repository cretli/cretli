import { LitElement, html, nothing } from 'lit';
import './firebaseServices.js';
import '../../components/ui/index.js';
import { readBarInputLiveValue } from '../../components/ui/read-bar-input-live-value.js';
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { chatRuntime } from '../chat/state/chatRuntimeState.js';
import { configStatus } from './firebaseDiagnostics.js';
import './firebaseSettings.scss';
import '../chat/widgets/cr-chat-widget.js';

class CrFirebaseSettings extends LitElement {
  static properties = { apps: { state: true }, local: { state: true }, binding: { state: true }, saving: { state: true }, manual: { state: true }, account: { state: true }, state: { state: true }, widget: { state: true }, project: { state: true } };
  createRenderRoot() { return this; }

  constructor() {
    super();
    this.chat = chatRuntime.activeChatId;
    this.account = {};
    this.appsGeneration = 0;
    this.binding = '';
    this.workspaceName = '';
    this.saving = false;
    this.manual = false;
    this.project = '';
    this.widget = '';
    this.state = 'loading';
    this.timer = null;
  }

  connectedCallback() {
    super.connectedCallback();
    void this.refresh('', true);
  }

  disconnectedCallback() {
    clearTimeout(this.timer);
    this.appsGeneration++;
    super.disconnectedCallback();
  }

  async refresh(start = '', useSelection = false) {
    clearTimeout(this.timer);
    if (start) {
      const input = this.querySelector('cr-bar-input[data-project]');
      if (input && !useSelection) this.project = readBarInputLiveValue(input).trim();
      this.appsGeneration++;
      this.apps = undefined;
      this.action = start;
      this.state = 'loading';
    }
    const id = encodeURIComponent(this.chat);
    try {
      if (!this.chat) {
        await this.readAccount(true);
        this.project = '';
        this.state = 'no_chat';
        return;
      }
      const response = await cretliApiFetch(`/api/firebase/login/${id}${useSelection && !start ? '?detect=1' : ''}`, {
        method: start ? 'POST' : 'GET', cache: 'no-store',
        ...(start ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project: this.project, mode: start }) } : {}),
      });
      const result = await response.json().catch(() => null);
      if (!this.isConnected) return;
      if (response.status === 404 && !result?.state) {
        // A newly built frontend may still be talking to a pre-upgrade server.
        const list = await cretliApiFetch(`/api/chat-widgets?chatId=${id}`, { cache: 'no-store' });
        const card = (await list.json()).items?.find(item => item.type === 'secret_request'
          && item.props?.name === 'firebase-login' && item.state === 'live');
        this.widget = card?.id || '';
        this.state = 'restart';
        return;
      }
      if (result?.state !== 'pending' && result?.state !== 'forbidden') {
        await this.readAccount(this.action !== 'test');
        if (!this.isConnected) return;
      }
      if (result?.local) this.local = result.local;
      if (typeof result?.binding === 'string') {
        this.services = result.services === true;
        this.scope = result.scope;
        this.workspaceName = result.workspaceName || '';
        this.binding = result.binding;
      }
      this.widget = result?.widgetId || '';
      this.project = result?.project || this.project || this.binding;
      this.state = result?.state || 'failed';
      if (this.account.state === 'restart' && !this.widget) this.state = 'restart';
      if (useSelection && !start && !['pending', 'no_chat', 'forbidden', 'restart'].includes(this.state) && result?.state) {
        this.project = this.binding || this.local?.suggestion || '';
        this.state = 'idle';
        if (this.project && this.account.email) return this.refresh('test', true);
      }
      if (this.state === 'ready') void this.readApps();
      if (this.state === 'pending') this.timer = setTimeout(() => this.refresh(), this.widget ? 2500 : 800);
    } catch { this.state = 'failed'; }
  }

  async readAccount(includeProjects) {
    const response = await cretliApiFetch('/api/firebase/account' + (includeProjects ? '?projects=1' : ''), { cache: 'no-store' });
    const account = response.status === 404 ? { state: 'restart' } : await response.json();
    if (!includeProjects && account.email === this.account.email) account.projects = this.account.projects;
    this.account = account;
  }

  async saveBinding(project) {
    if (this.saving) return;
    this.saving = true;
    try {
      const response = await cretliApiFetch(`/api/firebase/binding/${encodeURIComponent(this.chat)}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project, previous: this.binding, expectedScope: this.scope }),
      });
      const result = await response.json();
      if (!response.ok || result.binding !== project) {
        this.state = result.state || 'save_failed';
        return;
      }
      this.binding = project;
      this.state = project ? 'linked' : 'unlinked';
    } catch { this.state = 'save_failed'; }
    finally { this.saving = false; }
  }

  selectProject(value) {
    this.manual = value === ':manual';
    this.project = this.manual ? '' : value;
    this.state = 'idle';
    if (this.project) void this.refresh('test', true);
  }

  async readApps() {
    const project = this.project;
    const generation = ++this.appsGeneration;
    this.apps = undefined;
    try {
      const response = await cretliApiFetch(`/api/firebase/login/${encodeURIComponent(this.chat)}?apps=${encodeURIComponent(project)}`,
        { cache: 'no-store' });
      const result = await response.json();
      if (generation === this.appsGeneration) this.apps = Array.isArray(result.apps) ? result.apps : null;
    } catch {
      if (generation === this.appsGeneration) this.apps = null;
    }
  }

  renderDiagnostics() {
    const local = this.local;
    const loaded = ['ready', 'linked', 'unlinked'].includes(this.state);
    const apps = loaded ? this.apps : null;
    const ids = new Set(local?.configs.map(c => c.project));
    return html`
      ${local ? html`<section class="cr-card cr-settings-card">
        <h3 class="cr-section-title">${t('firebase.local')}</h3>
        ${ids.size > 1 ? html`<p class="cr-alert">${t('firebase.multiple')}</p>` : nothing}
        ${local.incomplete ? html`<p class="cr-hint">${t('firebase.incomplete')}</p>` : nothing}
        ${!ids.size && !local.errors.length && !local.incomplete ? html`<p class="cr-hint">${t('firebase.noFiles')}</p>` : nothing}
        ${local.errors.map(file => html`<p class="cr-alert" data-tone="error">${t('firebase.invalidFile')} <code>${file}</code></p>`)}
        ${local.configs.map(config => {
          const status = configStatus(config, this.project, apps);
          const ok = ['matched', 'sameProject'].includes(status);
          return html`<div class="cr-field">
            <code>${config.file}</code>
            <span class="cr-meta-text">${config.project}</span>
            ${config.applicationId ? html`<span class="cr-meta-text">applicationId = ${config.applicationId}</span>` : nothing}
            ${config.clients.map(client => html`<span class="cr-meta-text">${client.namespace} · ${client.id}</span>`)}
            ${status ? html`<p class="cr-alert" data-tone=${ok ? 'success' : 'warn'}>${t('firebase.' + status)}</p>` : nothing}
          </div>`;
        })}
      </section>` : nothing}
      ${loaded ? html`<section class="cr-card cr-settings-card">
        <h3 class="cr-section-title">${t('firebase.apps')} ${Array.isArray(apps) ? `(${apps.length})` : ''}</h3>
        ${apps?.length ? apps.map(app => html`<div class="cr-field">
          <div class="cr-row"><span class="cr-badge">${({ ANDROID: 'Android', IOS: 'iOS', WEB: 'Web' })[app.platform] || app.platform}</span>
            <strong>${app.name || app.namespace}</strong></div>
          ${app.namespace && app.name ? html`<code>${app.namespace}</code>` : nothing}
          <span class="cr-meta-text">${app.id}</span>
        </div>`) : html`<p class="cr-hint">${t(apps === undefined ? 'firebase.loadingApps' : apps === null ? 'firebase.appsFailed' : 'firebase.noApps')}</p>`}
      </section>` : nothing}
    `;
  }

  render() {
    const { email, last } = this.account;
    const projects = this.account.projects || [];
    const manual = !projects.length || this.manual || (this.project && !projects.some(p => p.id === this.project));
    const valid = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(this.project);
    const options = [
      { value: '', label: t('firebase.choose'), disabled: true },
      ...projects.map(({ id, name }) => ({ value: id, label: name === id ? id : `${name} (${id})` })),
      { value: ':manual', label: t('firebase.manual') },
    ];
    const pending = ['loading', 'pending'].includes(this.state);
    const canLink = this.workspaceName && this.project !== this.binding && this.state === 'ready';
    const busy = this.saving || pending || ['no_chat', 'forbidden', 'restart'].includes(this.state);
    const status = this.state === 'idle' ? '' : pending && this.action === 'test' ? 'testing' : this.state;
    const tone = pending ? 'info' : ['ready', 'linked', 'unlinked'].includes(status) ? 'success' : 'error';
    return html`
      <section class="cr-card cr-settings-card">
        <div class="cr-row">
          <h3 class="cr-section-title">${t('firebase.account')}</h3>
          ${email ? html`<span class="cr-badge">${t('firebase.configured')}</span>` : nothing}
        </div>
        ${email ? html`<strong>${email}</strong>` : this.account.state && this.account.state !== 'restart'
          ? html`<p class="cr-hint">${t('firebase.' + this.account.state)}</p>` : nothing}
        <p class="cr-hint">${t('firebase.info')}</p>
      </section>
      ${this.workspaceName ? html`<cr-scope-badge scope="workspace" .label=${t('settings.scopeWorkspace')}
        .name=${this.workspaceName}></cr-scope-badge>` : nothing}
      <section class="cr-card cr-settings-card cr-form">
        <h3 class="cr-section-title">${t('firebase.access')}</h3>
        ${this.workspaceName ? html`<div class="cr-row">
          <span>${t('firebase.defaultProject')}</span>
          ${this.binding ? html`<code>${this.binding}</code>
            <cr-bar-button ?disabled=${busy} @click=${() => this.saveBinding('')}>${t('firebase.unlink')}</cr-bar-button>`
            : html`<span class="cr-hint">${t('firebase.unassigned')}</span>`}
        </div>` : nothing}
        ${!this.binding && this.local?.suggestion && this.local.suggestion === this.project
          ? html`<p class="cr-hint">${t('firebase.suggested')}</p>` : nothing}
        ${projects.length ? html`<cr-bar-select .options=${options} .value=${manual ? ':manual' : this.project}
          aria-label=${t('firebase.choose')} ?disabled=${busy}
          @cr-change=${e => this.selectProject(e.detail.value)}></cr-bar-select>` : nothing}
        ${email && !projects.length && !pending ? html`<p class="cr-hint">
          ${t(this.account.projects ? 'firebase.empty' : 'firebase.listFailed')}</p>` : nothing}
        ${manual ? html`<div class="cr-field">
          <span class="cr-field-label">${t('firebase.project')}</span>
          <cr-bar-input data-project .value=${this.project} ?disabled=${busy} aria-label=${t('firebase.project')}
            placeholder="my-project" @input=${e => {
              this.project = e.target.value;
              if (!busy) this.state = 'idle';
            }}></cr-bar-input>
        </div>` : nothing}
        ${this.widget ? html`<cr-chat-widget .chatId=${this.chat} .widgetId=${this.widget}></cr-chat-widget>` : html`
          <div class="cr-row">
            ${canLink ? html`
              <cr-bar-button variant="primary" ?disabled=${busy} @click=${() => this.saveBinding(this.project)}>
                ${t('firebase.link')}</cr-bar-button>` : nothing}
            ${email ? html`<cr-bar-button variant=${canLink ? 'secondary' : 'primary'} ?disabled=${busy || !this.project}
              @click=${() => this.refresh('test')}>${t('firebase.test')}</cr-bar-button>` : nothing}
            <cr-bar-button variant=${email ? 'secondary' : 'primary'} ?disabled=${busy || !this.project}
              @click=${() => this.refresh(email ? 'reconnect' : 'auto')}>${t(email ? 'firebase.reconnect' : 'firebase.connect')}</cr-bar-button>
          </div>
        `}
        ${status ? html`<p role="status" class="cr-alert" data-tone=${tone}>${t('firebase.' + status)}</p>` : nothing}
        ${valid ? html`<a href=${`https://console.firebase.google.com/project/${this.project}/overview`}
          target="_blank" rel="noopener noreferrer">${t('firebase.console')} ↗</a>` : nothing}
        ${last && last.project === this.project ? html`<div class="cr-field">
          <span class="cr-field-label">${t('firebase.verified')}</span>
          <div class="cr-row"><code>${last.project}</code>
            <time class="cr-hint">${new Date(last.checkedAt).toLocaleString()}</time></div>
        </div>` : nothing}
      </section>
      ${this.renderDiagnostics()}
      ${['ready', 'linked', 'unlinked'].includes(this.state) ? this.services ? html`<cr-firebase-services .chat=${this.chat} .project=${this.project} .apps=${this.apps}></cr-firebase-services>`
        : html`<p class="cr-hint">${t('firebase.servicesRestart')}</p>` : nothing}
    `;
  }
}
if (!customElements.get('cr-firebase-settings')) customElements.define('cr-firebase-settings', CrFirebaseSettings);
