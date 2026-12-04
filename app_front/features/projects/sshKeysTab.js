import { LitElement, css, html } from 'lit';
import { t } from '../../i18n/index.js';
import '../../components/ui/cr-bar-button.js';
import '../../components/ui/cr-bar-input.js';
import '../../components/ui/cr-bar-select.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { EDITABLE_KINDS, SSH_ERRORS } from './sshKeys.js';

const headers = { 'Content-Type': 'application/json' };

/**
 * "Keys" tab of the Projects panel: the SSH key inventory of this Cretli
 * instance. Cretli lists public keys only; private key files are never opened.
 */
class CrSshKeysTab extends LitElement {
  static properties = {
    keys: { state: true }, instance: { state: true }, report: { state: true }, error: { state: true }, busy: { state: true },
  };

  static styles = css`
    :host { display:block; color:var(--cr-text); font-family:var(--cr-font-ui); }
    .toolbar { display:flex; align-items:center; justify-content:space-between; gap:var(--cr-space-2); margin-bottom:var(--cr-space-2); }
    .intro, .muted { color:var(--cr-text-muted); font-size:var(--cr-font-size-sm); margin:0; overflow-wrap:anywhere; }
    .intro { margin-bottom:var(--cr-space-3); }
    .grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(20rem,1fr)); gap:var(--cr-space-3); }
    article { border:1px solid var(--cr-border); border-radius:var(--cr-radius-lg); background:var(--cr-surface); padding:var(--cr-space-3); display:grid; gap:var(--cr-space-2); }
    h2 { margin:0; font-size:var(--cr-font-size-xl); }
    h3 { margin:0; font-size:var(--cr-font-size-lg); overflow-wrap:anywhere; }
    .section-title { text-transform:uppercase; font-size:var(--cr-font-size-xs); color:var(--cr-text-muted); margin:var(--cr-space-3) 0 var(--cr-space-1); }
    code { font-family:var(--cr-font-mono); font-size:var(--cr-font-size-xs); overflow-wrap:anywhere; }
    .row { display:grid; grid-template-columns:repeat(auto-fit,minmax(9rem,1fr)); gap:var(--cr-space-2); align-items:end; }
    label { display:grid; gap:var(--cr-space-1); color:var(--cr-text-muted); font-size:var(--cr-font-size-sm); }
    .message { font-size:var(--cr-font-size-sm); margin:0 0 var(--cr-space-2); }
    .message[data-tone="error"] { color:var(--cr-error); }
    .message[data-tone="warning"] { color:var(--cr-warn); }
    ul { margin:0; padding-left:var(--cr-space-4); font-size:var(--cr-font-size-sm); }
    .chip { border:1px solid var(--cr-border); border-radius:var(--cr-radius-sm); padding:0 var(--cr-space-1); font-size:var(--cr-font-size-xs); color:var(--cr-text-muted); font-weight:normal; }
  `;

  constructor() {
    super();
    this.keys = [];
    this.instance = '';
    this.report = null;
    this.error = '';
    this.busy = false;
  }

  connectedCallback() { super.connectedCallback(); this.load(); }

  /** @param {any} body */
  describeError(body) {
    const code = SSH_ERRORS.includes(body?.error) ? body.error : 'sshKeyStorageUnavailable';
    return t(`projects.keys.errors.${code}`);
  }

  async load() {
    try {
      const res = await cretliApiFetch('/api/projects/ssh/keys');
      if (!res.ok) throw new Error();
      const body = await res.json();
      this.keys = body.keys || [];
      this.instance = body.instance || '';
      this.error = '';
    } catch { this.error = t('projects.keys.loadError'); }
  }

  async refresh() {
    if (this.busy) return;
    this.busy = true;
    try {
      const res = await cretliApiFetch('/api/projects/ssh/keys/refresh', { method: 'POST', headers, body: '{}' });
      const body = await res.json().catch(() => null);
      if (!res.ok) { this.error = this.describeError(body); return; }
      this.report = body;
      this.keys = body.keys || [];
      this.instance = body.instance || '';
      this.error = '';
      this.dispatchEvent(new CustomEvent('cr-ssh-keys-change', { bubbles: true, composed: true }));
    } catch { this.error = t('projects.keys.loadError'); } finally { this.busy = false; }
  }

  /**
   * @param {any} key
   * @param {string} kind
   * @param {string} itemName
   */
  async saveLocation(key, kind, itemName) {
    const res = await cretliApiFetch(`/api/projects/ssh/keys/${encodeURIComponent(key.fingerprint)}`, {
      method: 'PATCH', headers, body: JSON.stringify({ kind, itemName }),
    });
    if (!res.ok) { this.error = this.describeError(await res.json().catch(() => null)); return; }
    this.error = '';
    await this.load();
  }

  /** @param {any} key */
  renderKey(key) {
    const local = key.location.instance === this.instance;
    const editable = local && key.location.kind !== 'file';
    const kinds = EDITABLE_KINDS.map((kind) => ({ value: kind, label: t(`projects.keys.kind.${kind}`) }));
    const draft = { kind: key.location.kind, itemName: key.location.itemName || '' };
    return html`<article>
      <h3>${key.comment || key.type}${key.role === 'audit' ? html` <span class="chip" title=${t('servers.audit.keyRoleHint')}>${t('servers.audit.keyRole')}</span>` : ''}</h3>
      <code>${key.fingerprint}</code>
      <p class="muted">${key.type}${key.bits ? ` · ${key.bits}` : ''} · ${t(`projects.keys.kind.${key.location.kind}`)}${key.location.path ? html` · <code>${key.location.path}</code>` : ''}${key.location.itemName ? ` · ${key.location.itemName}` : ''}</p>
      <p class="muted">${t('projects.keys.instance')}: ${key.location.instance}${local ? '' : ` (${t('projects.keys.otherInstance')})`} · ${t('projects.keys.lastSeen')}: ${String(key.lastSeen || '').slice(0, 16).replace('T', ' ')}</p>
      ${editable ? html`<div class="row">
        <label>${t('projects.keys.kindLabel')}<cr-bar-select .options=${kinds} .value=${draft.kind} @change=${(/** @type {any} */ e) => { draft.kind = e.target.value; }}></cr-bar-select></label>
        <label>${t('projects.keys.itemName')}<cr-bar-input .value=${draft.itemName} @input=${(/** @type {any} */ e) => { draft.itemName = e.target.value ?? ''; }}></cr-bar-input></label>
        <cr-bar-button @click=${() => this.saveLocation(key, draft.kind, draft.itemName)}>${t('projects.keys.saveLocation')}</cr-bar-button>
      </div>` : ''}
    </article>`;
  }

  renderReport() {
    const r = this.report;
    if (!r) return '';
    return html`
      ${r.agentAvailable ? '' : html`<p class="message" data-tone="warning">${t('projects.keys.noAgent')}</p>`}
      ${r.privateWithoutPub?.length ? html`<p class="message" data-tone="warning">${t('projects.keys.privateWithoutPub')}</p>
        <ul>${r.privateWithoutPub.map((name) => html`<li><code>${name}</code> — <code>ssh-keygen -y -f ~/.ssh/${name} &gt; ~/.ssh/${name}.pub</code></li>`)}</ul>` : ''}
      <p class="section-title">${t('projects.keys.suggestions')}</p>
      ${r.suggestions?.hosts?.length ? html`<ul>${r.suggestions.hosts.map((h) => html`<li>${h.alias ? html`<strong>${h.alias}</strong> → ` : ''}${h.user ? `${h.user}@` : ''}${h.hostname}:${h.port} <span class="muted">(${h.source})</span></li>`)}</ul>`
        : html`<p class="muted">${t('projects.keys.noSuggestions')}</p>`}
      ${r.suggestions?.hashedKnownHosts ? html`<p class="muted">${t('projects.keys.hashedKnownHosts', { count: r.suggestions.hashedKnownHosts })}</p>` : ''}`;
  }

  render() {
    return html`
      <header class="toolbar"><h2>${t('projects.keys.title')}</h2>
        <cr-bar-button variant="primary" ?disabled=${this.busy} @click=${() => this.refresh()}>${this.busy ? t('projects.keys.scanning') : t('projects.keys.refresh')}</cr-bar-button></header>
      <p class="intro">${t('projects.keys.intro')}</p>
      ${this.error ? html`<p class="message" data-tone="error" role="alert">${this.error}</p>` : ''}
      ${this.keys.length ? html`<div class="grid">${this.keys.map((key) => this.renderKey(key))}</div>` : html`<p class="muted">${t('projects.keys.empty')}</p>`}
      ${this.renderReport()}`;
  }
}

if (!customElements.get('cr-ssh-keys-tab')) customElements.define('cr-ssh-keys-tab', CrSshKeysTab);

export { CrSshKeysTab };
