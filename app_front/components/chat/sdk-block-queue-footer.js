import { css, html } from 'lit';
import { t } from '../../i18n/index.js';

/** Styles of a queued prompt card; `renderQueueFooter` draws its action row. */
export const queueFooterStyles = css`
  :host([queued]) details {
    border-bottom-left-radius: 0;
    border-bottom-right-radius: 0;
  }

  :host([queued]) .summary-main {
    flex-wrap: nowrap;
  }

  :host([queued]) .badge {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .queue-footer {
    container-type: inline-size;
    border: 1px solid var(--cr-border);
    border-top: none;
    border-radius: 0 0 var(--cr-radius-md, 6px) var(--cr-radius-md, 6px);
    background: var(--cr-surface);
  }

  .queue-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--cr-space-1);
    padding: var(--cr-space-1) var(--cr-space-2);
  }

  .queue-actions__group {
    display: flex;
    align-items: center;
    gap: var(--cr-space-1);
  }

  .queue-actions__group--manage {
    margin-inline-start: auto;
  }

  .queue-actions .action-btn {
    width: 1.75rem;
    height: 1.75rem;
    border-color: transparent;
    background: transparent;
  }

  .queue-actions .action-btn svg {
    flex: none;
    width: 1rem;
    height: 1rem;
  }

  .queue-actions .action-btn--text {
    width: auto;
    padding: 0 var(--cr-space-2);
    gap: var(--cr-space-1);
    border-color: var(--cr-border-strong);
    color: var(--cr-text);
    font: inherit;
    font-size: var(--cr-font-size-xs);
    line-height: 1;
    white-space: nowrap;
  }

  .queue-actions .action-btn:focus-visible {
    border-color: var(--cr-input-focus-border);
  }

  .queue-actions .action-btn--hold.is-held {
    color: var(--cr-warn);
    border-color: var(--cr-warn-border);
  }

  @media (hover: hover) {
    .queue-actions .action-btn:hover:not(:disabled) {
      background: var(--cr-hover);
      color: var(--cr-accent);
    }

    .queue-actions .action-btn--force:hover:not(:disabled),
    .queue-actions .action-btn--hold.is-held:hover:not(:disabled) {
      color: var(--cr-warn);
    }

    .queue-actions .action-btn--remove:hover:not(:disabled) {
      color: var(--cr-error);
    }
  }

  @media (pointer: coarse) {
    .queue-actions .action-btn {
      width: 2.25rem;
      height: 2.25rem;
    }

    .queue-actions .action-btn--text {
      width: auto;
      min-width: 2.25rem;
    }
  }

  /* Narrow card: "Send now" keeps its icon so the actions stay in one row. */
  @container (max-width: 27rem) {
    .queue-actions .action-btn--force span {
      display: none;
    }
  }
`;

const ICONS = {
  steer: 'M5 12h11.17l-4.58-4.59L13 6l7 6-7 6-1.41-1.41L16.17 13H5z',
  force: 'M13 2L3 14h7l-1 8 10-12h-7l1-8z',
  up: 'M7.41 15.41 12 10.83l4.59 4.58L18 14l-6-6-6 6z',
  down: 'M7.41 8.59 12 13.17l4.59-4.58L18 10l-6 6-6-6z',
  edit: 'M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z',
  hold: 'M6 19h4V5H6v14zm8-14v14h4V5h-4z',
  release: 'M8 5v14l11-7z',
  remove: 'M9 3v1H4v2h1v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V6h1V4h-5V3H9zm0 5h2v10H9V8zm4 0h2v10h-2V8z',
};

const icon = (name) => html`<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d=${ICONS[name]}/></svg>`;

/**
 * Action row under a queued prompt. It sits outside `<details>`, so a collapsed
 * prompt can still be sent, moved or removed.
 *
 * @param {any} block The owning `<cr-sdk-block>`.
 */
export function renderQueueFooter(block) {
  const button = (kind, iconName, title, onClick, disabled = false) => html`
    <button type="button" class="action-btn action-btn--${kind}" title=${title} aria-label=${title}
      ?disabled=${disabled} @click=${onClick}>${icon(iconName)}</button>`;
  const holdTitle = block.held ? t('sdkBlock.releaseQueued') : t('sdkBlock.holdQueued');
  return html`
    <div class="queue-footer">
      <div class="queue-actions">
        <div class="queue-actions__group">
          ${block.steerable
            ? html`<button type="button" class="action-btn action-btn--text action-btn--steer"
                title=${t('sdkBlock.steerQueuedTitle')} ?disabled=${!block.steerReady}
                @click=${block.handleSteerClick}>${icon('steer')}<span>${t('sdkBlock.steerQueued')}</span></button>`
            : null}
          <button type="button" class="action-btn action-btn--text action-btn--force"
            title=${t('sdkBlock.forceSendTitle')} aria-label=${t('sdkBlock.forceSend')}
            @click=${block.handleForceSendClick}>${icon('force')}<span>${t('sdkBlock.forceSend')}</span></button>
        </div>
        <div class="queue-actions__group queue-actions__group--manage">
          ${block.queueCanMoveUp || block.queueCanMoveDown
            ? html`
                ${button('move', 'up', t('sdkBlock.moveQueuedUp'), (event) => block.handleMoveClick(event, 'up'), !block.queueCanMoveUp)}
                ${button('move', 'down', t('sdkBlock.moveQueuedDown'), (event) => block.handleMoveClick(event, 'down'), !block.queueCanMoveDown)}`
            : null}
          ${button('edit', 'edit', t('sdkBlock.editQueued'), block.handleEditQueuedClick)}
          <button type="button" class="action-btn action-btn--hold ${block.held ? 'is-held' : ''}"
            title=${holdTitle} aria-label=${holdTitle}
            @click=${block.handleHoldClick}>${icon(block.held ? 'release' : 'hold')}</button>
          ${button('remove', 'remove', t('sdkBlock.removeFromQueue'), block.handleRemoveClick)}
        </div>
      </div>
    </div>`;
}
