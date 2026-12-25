import { html } from 'lit';
import { serverData } from './serverSecurityView.js';

export const SEVERITIES = ['critical', 'high', 'medium', 'info'];

export function renderCounts(counts, t) {
  return html`<span class="counts">${SEVERITIES.map((severity) => html`<span data-severity=${severity}>${t(`servers.findings.${severity}`)}: ${counts?.[severity] || 0} </span>`)}</span>`;
}

export function renderSecurityDetails(data, t, acknowledge) {
  if (!data) return '';
  return html`<h3>${t('servers.findings.title')}</h3>
    <p class="muted">${t('servers.findings.inventoryHint')}</p>
    <ul>${data.findings.map((finding) => html`<li data-severity=${finding.severity}>
      <strong>${t(`servers.findings.${finding.severity}`)}</strong> · ${serverData(finding.title)} · ${t(`servers.findings.${finding.state}`)}
      <pre>${serverData(JSON.stringify(finding.details, null, 2))}</pre>
      ${finding.note ? html`<p>${serverData(finding.note)}</p>` : ''}
      ${finding.state === 'open' ? html`<cr-bar-button @click=${() => acknowledge(finding)}>${t('servers.findings.acknowledge')}</cr-bar-button>` : ''}
    </li>`)}</ul>
    <h3>${t('servers.findings.comparison')}</h3>
    ${data.comparison.beforeAt ? html`<p>${data.comparison.beforeAt} → ${data.comparison.afterAt}</p>
      <ul>${data.comparison.changes.map((change) => html`<li class="snapshot-change">${serverData(change.field)}
        <p>${t('servers.findings.before')}: ${serverData(JSON.stringify(change.before))}</p>
        <p>${t('servers.findings.after')}: ${serverData(JSON.stringify(change.after))}</p>
      </li>`)}</ul>` : html`<p class="muted">${t('servers.findings.noComparison')}</p>`}
    <h3>${t('servers.findings.grants')}</h3>
    <ul>${data.grants.map((grant) => html`<li>${serverData(grant.account)} · ${serverData(grant.fingerprint)} ·
      ${t(grant.known ? 'servers.findings.known' : 'servers.findings.unknown')} · ${t(`servers.findings.${grant.status}`)}
      <pre>${serverData(JSON.stringify(grant.options, null, 2))}</pre></li>`)}</ul>`;
}

export function renderAcknowledgeDialog(finding, note, error, busy, t, onInput, save, close) {
  return html`<cr-dialog .open=${Boolean(finding)} .heading=${t('servers.findings.acknowledge')} @cr-dialog-close=${close}>
    ${finding ? html`<p>${serverData(finding.title)}</p>` : ''}
    <cr-form-field>
      <label slot="label" for="finding-note">${t('servers.findings.note')}</label>
      <cr-bar-textarea id="finding-note" aria-label=${t('servers.findings.note')} .value=${note} @input=${onInput}></cr-bar-textarea><span slot="hint">${t('servers.findings.noteHint')}</span>
    </cr-form-field>
    ${error ? html`<p role="alert" class="message" data-tone="error">${error}</p>` : ''}
    <cr-bar-button slot="actions" ?disabled=${busy} @click=${close}>${t('servers.findings.cancel')}</cr-bar-button>
    <cr-bar-button slot="actions" variant="primary" ?disabled=${busy} @click=${save}>${t('servers.findings.acknowledge')}</cr-bar-button>
  </cr-dialog>`;
}
