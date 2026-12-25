import { css, html } from 'lit';
import { t } from '../../i18n/index.js';

/**
 * Styles of the source strip on a message that came from another chat. The strip
 * sits above `<details>` so the summary row keeps a short badge and never wraps a
 * long chat title into a multi-line link.
 */
export const sourceBarStyles = css`
  :host([has-source]) details {
    border-top-left-radius: 0;
    border-top-right-radius: 0;
  }

  .source-bar {
    display: flex;
    align-items: center;
    gap: var(--cr-space-1);
    min-width: 0;
    min-height: 1.6rem;
    padding: 0 var(--cr-space-2);
    border: 1px solid var(--cr-border);
    border-bottom: none;
    border-radius: var(--cr-radius-md, 6px) var(--cr-radius-md, 6px) 0 0;
    background: var(--cr-surface);
    color: var(--cr-text-muted);
    font-family: var(--cr-font-ui);
    font-size: var(--cr-font-size-xs);
    line-height: 1.2;
    text-decoration: none;
  }

  a.source-bar {
    cursor: pointer;
  }

  .source-bar svg {
    flex: none;
    width: 0.9rem;
    height: 0.9rem;
  }

  .source-bar__prefix {
    flex: none;
    white-space: nowrap;
  }

  .source-bar__title {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    color: var(--cr-text);
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .source-bar__open {
    flex: none;
    margin-inline-start: auto;
    color: var(--cr-accent);
  }

  a.source-bar:focus-visible {
    outline: 2px solid var(--cr-accent);
    outline-offset: -2px;
  }

  @media (hover: hover) {
    a.source-bar:hover {
      background: var(--cr-hover);
    }

    a.source-bar:hover .source-bar__title {
      color: var(--cr-accent);
    }
  }

  @media (pointer: coarse) {
    .source-bar {
      min-height: 2.25rem;
    }
  }
`;

const CHAT_ICON = 'M20 2H4a2 2 0 0 0-2 2v18l4-4h14a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2m0 14H5.17L4 17.17V4h16z';
const OPEN_ICON = 'M8.59 16.59 13.17 12 8.59 7.41 10 6l6 6-6 6z';

const icon = (d, cls = '') => html`<svg class=${cls} viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d=${d}/></svg>`;

/**
 * One-line strip naming the chat a message came from. With a link it opens that
 * chat; a long title is cut with an ellipsis and stays readable in the tooltip.
 *
 * @param {any} block The owning `<cr-sdk-block>`.
 */
export function renderSourceBar(block) {
  const title = String(block.sourceTitle || '').trim();
  const href = String(block.sourceHref || '').trim();
  if (!title && !href) return null;
  const shown = title || t('sdkBlock.sourceChatUntitled');
  const tooltip = href ? t('sdkBlock.openSourceChat', { title: shown }) : shown;
  const content = html`
    ${icon(CHAT_ICON)}
    <span class="source-bar__prefix">${t('sdkBlock.sourceFrom')}</span>
    <span class="source-bar__title">${shown}</span>
    ${href ? icon(OPEN_ICON, 'source-bar__open') : null}`;
  return href
    ? html`<a class="source-bar" href=${href} title=${tooltip} aria-label=${tooltip}>${content}</a>`
    : html`<div class="source-bar" title=${tooltip}>${content}</div>`;
}
