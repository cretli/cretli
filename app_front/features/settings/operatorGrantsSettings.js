/**
 * Settings → MCP operator → Internal operator grants (G1..G4). Server-wide, not
 * per workspace. Reads and writes the human-only `/api/operator/internal/grants`
 * routes; the server enforces each grant and audits every change.
 */

import { t, getCurrentLang } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';

export const OPERATOR_GRANTS_URL = '/api/operator/internal/grants';

const state = { data: null, auditFor: '', busy: false };

async function api(path, options = {}) {
  const headers = { Accept: 'application/json', 'Accept-Language': getCurrentLang() };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await cretliApiFetch(path, { method: options.method || 'GET', headers, credentials: 'include', body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  return { status: res.status, json: await res.json().catch(() => null) };
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'class') node.className = value;
    else node.setAttribute(key, value);
  }
  for (const child of children) if (child != null) node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  return node;
}

const when = (value) => new Date(value).toLocaleString(getCurrentLang());

function grantMeta(grant) {
  const parts = [];
  if (grant.granted && grant.grantedAt) parts.push(t('settings.mcpOperator.grantGranted', { date: when(grant.grantedAt), by: grant.grantedBy || '' }));
  else if (grant.revokedAt) parts.push(t('settings.mcpOperator.grantRevoked', { date: when(grant.revokedAt), by: grant.revokedBy || '' }));
  else parts.push(t('settings.mcpOperator.grantNever'));
  parts.push(grant.lastUsedAt ? t('settings.mcpOperator.grantLastUsed', { date: when(grant.lastUsedAt) }) : t('settings.mcpOperator.grantNotUsed'));
  return parts.join(' · ');
}

function renderAudit(rows) {
  if (!rows.length) return el('p', { class: 'cr-hint' }, [t('settings.mcpOperator.grantAuditEmpty')]);
  return el('ul', { class: 'cr-list mcp-operator-grant-audit' }, rows.map((row) => el('li', { class: 'cr-list-item' }, [
    el('span', { class: 'cr-hint' }, [when(row.createdAt)]),
    ` ${row.tool === 'operator_grants' ? row.action : `${row.action || '?'} · ${row.outcome}`}`,
    row.detail?.grant ? ` · ${row.detail.grant}` : '',
    row.detail?.reason ? ` · ${row.detail.reason}` : '',
    row.runId ? el('span', { class: 'cr-hint' }, [` · run ${row.runId.slice(0, 8)}`]) : null,
  ])));
}

function render(container) {
  if (!state.data) {
    container.replaceChildren(el('p', { class: 'cr-hint' }, [t('settings.mcpOperator.loading')]));
    return;
  }
  const cards = state.data.grants.map((grant) => el('div', { class: 'cr-card cr-settings-card mcp-operator-grant', 'data-grant': grant.id }, [
    el('cr-checkbox', { 'data-operator-grant-toggle': grant.id, ...(grant.granted ? { checked: '' } : {}), ...(state.busy ? { disabled: '' } : {}) }, [t(`settings.mcpOperator.grant_${grant.id}`)]),
    el('p', { class: 'cr-hint' }, [t(`settings.mcpOperator.grant_${grant.id}_desc`)]),
    el('span', { class: 'cr-hint' }, [grantMeta(grant)]),
    el('div', { class: 'cr-row' }, [el('cr-bar-button', { 'data-operator-grant-audit': grant.id }, [t('settings.mcpOperator.grantShowAudit')])]),
  ]));
  const auditRows = state.auditFor ? state.data.audit.filter((row) => row.detail?.grant === state.auditFor) : state.data.audit;
  container.replaceChildren(
    el('h3', { class: 'cr-section-title' }, [t('settings.mcpOperator.grantsTitle')]),
    el('p', { class: 'cr-hint' }, [t('settings.mcpOperator.grantsHint')]),
    ...cards,
    el('div', { class: 'cr-card cr-settings-card mcp-operator-locked' }, [
      el('div', { class: 'mcp-operator-lock-title' }, [el('span', { class: 'mdi mdi-lock', 'aria-hidden': 'true' }), t('settings.mcpOperator.grantsNeverTitle')]),
      el('p', { class: 'cr-hint' }, [t('settings.mcpOperator.grantsNeverHint')]),
    ]),
    el('h3', { class: 'cr-section-title' }, [`${t('settings.mcpOperator.grantAuditTitle')}${state.auditFor ? ` · ${state.auditFor}` : ''}`]),
    renderAudit(auditRows),
    el('p', { class: 'cr-status', 'data-operator-grants-status': '1', 'aria-live': 'polite' }),
  );
}

/** @param {HTMLElement} container */
export async function loadOperatorGrants(container) {
  const result = await api(OPERATOR_GRANTS_URL);
  if (!result.json?.ok) {
    container.replaceChildren(el('p', { class: 'cr-status', 'data-tone': 'error' }, [result.json?.error || t('settings.mcpOperator.grantsLoadFailed')]));
    return;
  }
  state.data = result.json;
  render(container);
}

/**
 * Renders the grants panel into `container` and wires its events once.
 *
 * @param {HTMLElement} container
 */
export function mountOperatorGrants(container) {
  if (container.dataset.operatorGrantsBound !== '1') {
    container.dataset.operatorGrantsBound = '1';
    container.addEventListener('cr-change', async (event) => {
      const target = event.target instanceof Element ? event.target.closest('[data-operator-grant-toggle]') : null;
      if (!target || state.busy) return;
      const grantId = target.getAttribute('data-operator-grant-toggle') || '';
      state.busy = true;
      const result = await api(`${OPERATOR_GRANTS_URL}/${encodeURIComponent(grantId)}`, { method: 'POST', body: { granted: /** @type {any} */ (event).detail?.checked === true } });
      state.busy = false;
      if (!result.json?.ok) {
        await loadOperatorGrants(container);
        const status = container.querySelector('[data-operator-grants-status]');
        if (status) { status.textContent = result.json?.message || result.json?.error || t('settings.mcpOperator.saveFailed'); status.setAttribute('data-tone', 'error'); }
        return;
      }
      await loadOperatorGrants(container);
    });
    container.addEventListener('click', (event) => {
      const button = event.target instanceof Element ? event.target.closest('[data-operator-grant-audit]') : null;
      if (!button) return;
      const grantId = button.getAttribute('data-operator-grant-audit') || '';
      state.auditFor = state.auditFor === grantId ? '' : grantId;
      render(container);
    });
  }
  render(container);
  void loadOperatorGrants(container);
}
