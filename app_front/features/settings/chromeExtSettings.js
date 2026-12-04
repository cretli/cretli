/** Settings panel for Cretli's own Chrome extension: pairing, domains, audit, kill switch. */
import { html, render, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import '../../components/ui/index.js';
import { state, fmtDate, statusKey, refreshChromeExtSettings, pair, unpair, setKilled, addDomain, removeDomain } from './chromeExtModel.js';

export { refreshChromeExtSettings };

function paint() {
  document.querySelectorAll('.chrome-ext-settings-root').forEach((root) => {
    if (!(root instanceof HTMLElement)) return;
    const allowed = state.status?.allowedDomains || [];
    const pending = state.status?.pendingDomains || [];
    render(html`
    <div class="cr-card">
      <h3 class="cr-section-title">${t('settings.chromeExtTitle')}</h3>
      <p class="cr-hint">${t('settings.chromeExtHint')}</p>
      <p data-role="status">${t(statusKey(state.status))}${state.status?.label ? html` — ${state.status.label}` : nothing}${state.status?.lastSeenAt ? html` (${t('settings.chromeExtLastSeen', { at: fmtDate(state.status.lastSeenAt) })})` : nothing}</p>
      <div class="cr-row">
        <cr-bar-button data-role="pair" variant="primary" ?disabled=${state.busy} @click=${pair}>${t('settings.chromeExtPair')}</cr-bar-button>
        <cr-bar-button data-role="unpair" ?disabled=${state.busy || !state.status?.paired} @click=${unpair}>${t('settings.chromeExtUnpair')}</cr-bar-button>
        <cr-bar-button data-role="refresh" ?disabled=${state.busy} @click=${refreshChromeExtSettings}>${t('settings.chromeExtRefresh')}</cr-bar-button>
      </div>
      ${state.pairing ? html`
        <p data-role="pairing"><code>${state.pairing.code}</code></p>
        <p class="cr-hint">${t('settings.chromeExtPairingExpires', { at: fmtDate(state.pairing.expiresAt) })}</p>` : nothing}

      <h3 class="cr-section-title">${t('settings.chromeExtKillTitle')}</h3>
      <p class="cr-hint">${t('settings.chromeExtKillHint')}</p>
      <cr-checkbox data-role="kill" .checked=${state.status?.killed === true} ?disabled=${state.busy}
        @change=${(event) => setKilled(event.target.checked)}>${t('settings.chromeExtKillLabel')}</cr-checkbox>

      <h3 class="cr-section-title">${t('settings.chromeExtDomainsTitle')}</h3>
      <p class="cr-hint">${t('settings.chromeExtDomainsHint')}</p>
      <ul data-role="domains">
        ${allowed.length ? allowed.map((domain) => html`<li>${domain}
          <cr-bar-button data-role="remove-domain" ?disabled=${state.busy} @click=${() => removeDomain(domain)}>${t('settings.chromeExtDomainRemove')}</cr-bar-button></li>`)
          : html`<li class="cr-hint">${t('settings.chromeExtDomainsEmpty')}</li>`}
      </ul>
      ${pending.length ? html`
        <p class="cr-hint">${t('settings.chromeExtPendingHint')}</p>
        <ul data-role="pending">${pending.map((domain) => html`<li>${domain}
          <cr-bar-button data-role="approve-domain" variant="primary" ?disabled=${state.busy} @click=${() => addDomain(domain)}>${t('settings.chromeExtDomainApprove')}</cr-bar-button></li>`)}</ul>` : nothing}
      <div class="cr-row">
        <cr-bar-input data-role="domain-input" .value=${state.domainDraft} placeholder="invoices.example.com"
          @input=${(event) => { state.domainDraft = event.target.value; }}></cr-bar-input>
        <cr-bar-button data-role="add-domain" ?disabled=${state.busy} @click=${() => addDomain(state.domainDraft)}>${t('settings.chromeExtDomainAdd')}</cr-bar-button>
      </div>

      <h3 class="cr-section-title">${t('settings.chromeExtAuditTitle')}</h3>
      ${state.audit.length ? html`
        <table data-role="audit">
          <thead><tr>
            <th>${t('settings.chromeExtAuditAt')}</th><th>${t('settings.chromeExtAuditDomain')}</th>
            <th>${t('settings.chromeExtAuditFile')}</th><th>${t('settings.chromeExtAuditSize')}</th><th>${t('settings.chromeExtAuditResult')}</th>
          </tr></thead>
          <tbody>${state.audit.map((row) => html`<tr>
            <td>${fmtDate(row.at)}</td><td>${row.domain}</td><td>${row.file}</td><td>${row.size}</td><td>${row.result}</td></tr>`)}</tbody>
        </table>` : html`<p class="cr-hint" data-role="audit-empty">${t('settings.chromeExtAuditEmpty')}</p>`}
      <p class="cr-status" role="status" data-tone=${state.messageTone || nothing}>${state.message}</p>
    </div>`, root);
  });
}

state.onChange = paint;
