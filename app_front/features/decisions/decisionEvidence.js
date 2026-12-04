import { css, html } from 'lit';
import { t } from '../../i18n/index.js';

/** Same-origin http(s) link or '' (evidence comes from producers, so foreign or script URLs are dropped). */
export function safeLink(value) {
  // An empty value would resolve to the app origin itself, which is not evidence.
  if (!String(value ?? '').trim()) return '';
  try {
    const url = new URL(String(value), location.origin);
    return url.origin === location.origin && /^https?:$/.test(url.protocol) ? url.href : '';
  } catch { return ''; }
}

/** Evidence entry styles; every host that renders evidence (list card, deck, backlog review) adds them. */
export const decisionEvidenceStyles = css`
  .evidence { overflow-wrap:anywhere; font-size:var(--cr-font-size-sm); padding:var(--cr-space-2) 0; border-top:1px solid var(--cr-border); }
  .evidence:first-of-type { border-top:0; }
  .evidence-head { display:flex; flex-wrap:wrap; align-items:baseline; gap:var(--cr-space-2); }
  .evidence-kind { font-weight:600; }
  .evidence-ref { font-family:var(--cr-font-mono); font-size:var(--cr-font-size-xs); color:var(--cr-text-muted); overflow-wrap:anywhere; }
  .evidence-note { margin:var(--cr-space-1) 0 0; color:var(--cr-text); white-space:pre-wrap; }
  .evidence-fields { display:grid; grid-template-columns:max-content minmax(0, 1fr); gap:0.1rem var(--cr-space-2); margin:var(--cr-space-1) 0 0; }
  .evidence-fields dt { color:var(--cr-text-muted); }
  .evidence-fields dd { margin:0; overflow-wrap:anywhere; }
  .evidence img { max-width:100%; height:auto; border-radius:var(--cr-radius-sm); }
  .evidence a { color:var(--cr-accent); text-decoration:none; }
  .evidence a:hover { text-decoration:underline; }
`;

const SHOWN_KEYS = ['label', 'type', 'kind', 'ref', 'note', 'url', 'chatUrl', 'screenshotUrl', 'imageUrl', 'screenshot', 'summary', 'diffStat', 'verdict', 'verify'];

/** `todo:<id>` / `chat:<id>` refs become in-app links; anything else stays plain text. */
function refLink(ref) {
  const match = /^(todo|chat):([\w-]+)$/.exec(String(ref || ''));
  if (!match) return '';
  return match[1] === 'todo' ? `/todo?todo=${encodeURIComponent(match[2])}` : `/chat?chat=${encodeURIComponent(match[2])}`;
}

const fieldValue = (value) => (value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value));

/**
 * One evidence entry of a decision card (shared by the list and the backlog review card). The shared
 * `{ kind, ref, note }` shape reads as a heading line plus the note; other fields become a key/value
 * list instead of a raw JSON dump.
 *
 * @param {any} item
 */
export function renderEvidence(item) {
  if (typeof item === 'string') return html`<div class="evidence"><p class="evidence-note">${item}</p></div>`;
  const link = safeLink(item?.url || item?.chatUrl || item?.screenshotUrl || item?.imageUrl || item?.screenshot || '');
  const image = link && (/screenshot|image/i.test(String(item?.type || item?.kind || '')) || item?.screenshotUrl || item?.imageUrl || item?.screenshot);
  const detail = item && typeof item === 'object' ? Object.entries(item).filter(([key, value]) => !SHOWN_KEYS.includes(key) && value !== undefined && value !== null && value !== '') : [];
  const ref = item?.ref ? String(item.ref) : '';
  const refHref = refLink(ref);
  return html`<div class="evidence" data-evidence-kind=${item?.kind || item?.type || ''}>
    <div class="evidence-head"><span class="evidence-kind">${item?.label || item?.kind || item?.type || t('decisions.evidence')}</span>
      ${ref ? (refHref ? html`<a class="evidence-ref" href=${refHref}>${ref}</a>` : html`<span class="evidence-ref">${ref}</span>`) : ''}</div>
    ${item?.note ? html`<p class="evidence-note">${item.note}</p>` : ''}
    ${item?.summary ? html`<p class="evidence-note">${item.summary}</p>` : ''}
    ${item?.diffStat ? html`<p class="evidence-note">${fieldValue(item.diffStat)}</p>` : ''}
    ${item?.verdict ? html`<p class="evidence-note">${item.verdict}</p>` : ''}
    ${item?.verify ? html`<p class="evidence-note">${fieldValue(item.verify)}</p>` : ''}
    ${detail.length ? html`<dl class="evidence-fields">${detail.map(([key, value]) => html`<dt>${key}</dt><dd>${fieldValue(value)}</dd>`)}</dl>` : ''}
    ${link ? html`<a href=${link} target="_blank" rel="noopener noreferrer">${t('decisions.openEvidence')}</a>` : ''}
    ${image ? html`<img src=${link} alt=${t('decisions.screenshot')}>` : ''}
  </div>`;
}
