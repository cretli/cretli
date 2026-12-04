/**
 * Templates for the "Security" section of a host card.
 *
 * Every field that comes from the audited server (key comments, user names,
 * process names, package names, OS strings) is rendered through
 * `serverData()`: a Lit text binding (escaped by Lit, never `unsafeHTML`)
 * inside an element marked `data-source="server"`, so the UI shows it as data
 * reported by the server, not as Cretli text. This module imports only `lit`
 * so it can be rendered in isolation by tests.
 */
import { html, nothing } from 'lit';

/** Collector results the UI knows; anything else is shown as `error`. */
export const COLLECT_RESULTS = Object.freeze([
  'ok', 'host-key-unknown', 'host-key-changed', 'rate-limited', 'timeout', 'output-too-large', 'invalid-json',
  'unsupported-schema', 'schema-invalid', 'jump-needs-audit-key', 'jump-target-not-permitted', 'target-auth-denied',
  'bastion-only', 'error',
]);

/** @param {string} result */
export function collectResultKey(result) {
  return COLLECT_RESULTS.includes(result) ? result : 'error';
}

/** @param {string} result */
export function collectTone(result) {
  if (result === 'ok') return 'success';
  if (result === 'host-key-unknown' || result === 'rate-limited' || result === 'bastion-only') return 'warning';
  return 'error';
}

/**
 * A value reported by the audited server, as plain text.
 * @param {unknown} value
 */
export function serverData(value) {
  return html`<span class="server-data" data-source="server">${String(value ?? '')}</span>`;
}

/**
 * Authorized keys of every account, one row per key.
 * @param {any} authorizedKeys - `snapshot.authorizedKeys`
 * @param {(key: string, params?: Record<string, unknown>) => string} t
 */
export function renderAuthorizedKeys(authorizedKeys, t) {
  const rows = [];
  for (const account of authorizedKeys?.accounts || []) {
    for (const file of account.files || []) {
      for (const key of file.keys || []) rows.push({ user: account.user, key });
    }
  }
  if (!rows.length) return html`<p class="muted">${t('servers.security.noKeys')}</p>`;
  return html`<ul class="keys">${rows.map(({ user, key }) => html`<li>
    ${serverData(user)} · ${serverData(key.type)} · <code>${serverData(key.fingerprint)}</code>
    ${key.comment ? html` · ${serverData(key.comment)}` : nothing}
    ${key.options?.from ? html` · from=${serverData(key.options.from)}` : nothing}
    ${key.options?.command ? html` · command=${serverData(key.options.command)}` : nothing}
  </li>`)}</ul>`;
}

/**
 * Summary of the newest stored snapshot.
 * @param {any} record - stored record `{ at, snapshot, via }` or null
 * @param {(key: string, params?: Record<string, unknown>) => string} t
 */
export function renderSnapshotSummary(record, t) {
  if (!record?.snapshot) return html`<p class="muted">${t('servers.security.noSnapshot')}</p>`;
  const s = record.snapshot;
  const at = String(record.at || '').slice(0, 16).replace('T', ' ');
  if (s.status !== 'ok') {
    return html`<p class="muted">${t('servers.security.lastSnapshot', { at })} · ${t('servers.security.unsupported')} (${serverData(s.os?.prettyName)})</p>`;
  }
  const privileged = (s.users || []).filter((u) => u.uid0 || (u.privilegedGroups || []).length);
  const listening = s.ports?.listening || [];
  return html`<div class="summary">
    <p class="muted">${t('servers.security.lastSnapshot', { at })}${record.via ? ` · ${t('servers.security.viaBastion')}` : ''}</p>
    <p>${serverData(s.os?.prettyName)} · ${serverData(s.kernel)}${s.rebootRequired ? html` · <span class="warn">${t('servers.security.rebootRequired')}</span>` : nothing}</p>
    <p>${s.updates?.status === 'ok'
      ? t('servers.security.updates', { security: s.updates.security ?? 0, all: s.updates.all ?? 0 })
      : t('servers.security.updatesUnknown')}</p>
    <p class="section-title">${t('servers.security.privilegedUsers')}</p>
    ${privileged.length ? html`<ul>${privileged.map((u) => html`<li>${serverData(u.name)} (${u.uid0 ? 'uid 0' : (u.privilegedGroups || []).map((g) => String(g)).join(', ')})</li>`)}</ul>`
      : html`<p class="muted">—</p>`}
    <p class="section-title">${t('servers.security.authorizedKeys')}</p>
    ${renderAuthorizedKeys(s.authorizedKeys, t)}
    <p class="section-title">${t('servers.security.ports')}</p>
    ${listening.length ? html`<ul>${listening.map((p) => html`<li>${serverData(`${p.proto} ${p.address}:${p.port}`)}${p.process ? html` · ${serverData(p.process)}` : nothing}</li>`)}</ul>`
      : html`<p class="muted">—</p>`}
  </div>`;
}
