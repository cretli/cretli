import { LitElement, css, html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import '../../components/ui/cr-bar-button.js';
import { writeTextToClipboard } from '../../lib/clipboard.js';
import { conflictAliases, includeState } from './sshConfig.js';

/**
 * Status of the generated ssh config: file path, the `Include` line to add
 * at the top of ~/.ssh/config (Cretli never writes that file) and alias
 * conflicts with the user's own config. The parent owns the data and the
 * regenerate request; this card only renders it.
 */
class CrSshConfigCard extends LitElement {
  static properties = {
    status: { attribute: false }, error: { attribute: false }, busy: { type: Boolean }, copied: { state: true },
  };

  static styles = css`
    :host { display:block; color:var(--cr-text); font-family:var(--cr-font-ui); }
    section { border:1px solid var(--cr-border); border-radius:var(--cr-radius-lg); background:var(--cr-surface); padding:var(--cr-space-3); display:grid; gap:var(--cr-space-2); margin-bottom:var(--cr-space-3); }
    header { display:flex; align-items:center; justify-content:space-between; gap:var(--cr-space-2); }
    h3 { margin:0; font-size:var(--cr-font-size-lg); }
    p { margin:0; font-size:var(--cr-font-size-sm); overflow-wrap:anywhere; }
    .muted { color:var(--cr-text-muted); }
    .ok { color:var(--cr-success); }
    .warning { color:var(--cr-warn); }
    .error { color:var(--cr-error); }
    .line { display:flex; align-items:center; gap:var(--cr-space-2); flex-wrap:wrap; }
    code { font-family:var(--cr-font-mono); font-size:var(--cr-font-size-xs); overflow-wrap:anywhere; background:var(--cr-bg); border:1px solid var(--cr-border); border-radius:var(--cr-radius-sm); padding:0 var(--cr-space-1); }
  `;

  constructor() {
    super();
    /** @type {any} */
    this.status = null;
    this.error = '';
    this.busy = false;
    this.copied = false;
  }

  async copyInclude() {
    if (!this.status?.includeLine) return;
    this.copied = await writeTextToClipboard(this.status.includeLine);
    if (this.copied) setTimeout(() => { this.copied = false; }, 1500);
  }

  renderInclude() {
    const state = includeState(this.status);
    if (state === 'present') return html`<p class="ok">${t('projects.ssh.includePresent')}</p>`;
    return html`<p class=${state === 'inside-block' ? 'warning' : 'muted'}>${t(state === 'inside-block' ? 'projects.ssh.includeInsideBlock' : 'projects.ssh.includeMissing')}</p>
      <div class="line"><code>${this.status.includeLine}</code>
        <cr-bar-button @click=${() => this.copyInclude()}>${this.copied ? t('projects.ssh.copied') : t('projects.ssh.copy')}</cr-bar-button></div>`;
  }

  render() {
    const s = this.status;
    const conflicts = conflictAliases(s);
    return html`<section aria-busy=${this.busy ? 'true' : 'false'}>
      <header><h3>${t('projects.ssh.title')}</h3>
        <cr-bar-button ?disabled=${this.busy} @click=${() => this.dispatchEvent(new CustomEvent('cr-ssh-config-refresh', { bubbles: true, composed: true }))}>
          ${this.busy ? t('projects.ssh.refreshing') : t('projects.ssh.refresh')}</cr-bar-button></header>
      <p class="muted">${t('projects.ssh.intro')}</p>
      ${this.error ? html`<p class="error" role="alert">${this.error}</p>` : nothing}
      ${s ? html`
        <p class="muted">${t('projects.ssh.file')}: <code>${s.displayFile}</code></p>
        ${this.renderInclude()}
        ${s.conflictCheck === 'unavailable' ? html`<p class="warning">${t('projects.ssh.conflictUnavailable')}</p>` : nothing}
        ${conflicts.length ? html`<p class="warning" role="status">${t('projects.ssh.conflictSummary', { aliases: conflicts.join(', ') })}</p>` : nothing}
      ` : nothing}
    </section>`;
  }
}

if (!customElements.get('cr-ssh-config-card')) customElements.define('cr-ssh-config-card', CrSshConfigCard);

export { CrSshConfigCard };
