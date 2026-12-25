/**
 * Read-only context section of a decision card: one row per `contextSummaries` entry the server
 * resolved inside the card's workspace. Shared by the chat widget, the Decisions list and the deck.
 */
import { css, html, nothing } from 'lit';
import { t } from '../../../../i18n/index.js';

export const decisionContextStyles = css`
  .decision-context { margin: var(--cr-space-2) 0; }
  .decision-context-title { margin: 0 0 var(--cr-space-1); font-size: var(--cr-font-size-xs); font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--cr-text-muted); }
  .decision-context ul { display: flex; flex-direction: column; gap: var(--cr-space-1); margin: 0; padding: 0; list-style: none; }
  .decision-context li { min-width: 0; padding: var(--cr-space-2) var(--cr-space-3); border: 1px solid var(--cr-border); border-radius: var(--cr-radius-sm); background: var(--cr-bg); font-size: var(--cr-font-size-sm); color: var(--cr-text); overflow-wrap: anywhere; }
  .decision-context-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--cr-space-2); }
  .decision-context-type, .decision-context-status { font-size: var(--cr-font-size-xs); color: var(--cr-text-muted); }
  .decision-context a { color: var(--cr-accent); }
  .decision-context p { margin: 0; color: var(--cr-text-muted); }
`;

/** True when the card's context section already shows this resource. */
export function isInDecisionContext(card, type, id) {
  return Boolean(card?.contextSummaries?.some((entry) => entry.type === type && entry.id === id));
}

function hrefFor(entry) {
  if (entry.type === 'todo') return `/todo?todo=${encodeURIComponent(entry.id)}`;
  const chatId = entry.type === 'chat' ? entry.id : entry.chatId;
  return chatId ? `/chat?chat=${encodeURIComponent(chatId)}` : '';
}

function statusLabel(status) {
  const key = `decisions.context.status.${status}`;
  const label = t(key);
  return label === key ? status : label;
}

function renderEntry(entry) {
  const unavailable = entry.status === 'unavailable';
  const href = unavailable ? '' : hrefFor(entry);
  const title = unavailable ? t('decisions.context.unavailable') : entry.title || entry.id;
  return html`<li data-context-type=${entry.type} data-context-status=${entry.status}>
    <div class="decision-context-head">
      <span class="decision-context-type">${t(`decisions.context.type.${entry.type}`)}</span>
      ${href ? html`<a href=${href}>${title}</a>` : html`<span>${title}</span>`}
      ${unavailable ? nothing : html`<span class="decision-context-status">${statusLabel(entry.status)}</span>`}
    </div>
    ${(entry.lines || []).map((line) => html`<p>${line}</p>`)}
  </li>`;
}

/** @param {Record<string, any>} card */
export function renderDecisionContext(card) {
  const entries = card?.contextSummaries || [];
  if (!entries.length) return nothing;
  return html`<section class="decision-context" data-decision-context>
    <h4 class="decision-context-title">${t('decisions.context.title')}</h4>
    <ul>${entries.map(renderEntry)}</ul>
  </section>`;
}
