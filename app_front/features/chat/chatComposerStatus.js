import '../../components/ui/cr-icon-button.js';
import { t } from '../../i18n/index.js';
import { statusIndicatorKind } from './chatStatusIndicator.js';

/** Render the chat status beside the message field. */
export function createChatComposerStatus(onOpen) {
  const root = document.createElement('cr-icon-button');
  root.className = 'chat-composer-status';
  const indicator = document.createElement('span');
  indicator.className = 'chat-composer-status-indicator';
  indicator.setAttribute('aria-hidden', 'true');
  const label = document.createElement('span');
  label.className = 'chat-composer-status-label';
  label.setAttribute('role', 'status');
  // No floating text bubble for transient states: it covered the message list
  // above the composer. The spinning indicator plus title/aria-label suffice.
  // On pointer devices hover swaps the dot for an arrow, so the button reads as "open the menu".
  const hoverArrow = document.createElement('span');
  hoverArrow.className = 'mdi mdi-chevron-up chat-composer-status-arrow';
  hoverArrow.setAttribute('aria-hidden', 'true');
  root.append(indicator, hoverArrow, label);
  root.addEventListener('click', onOpen);

  const update = (meta) => {
    if (!meta) return;
    const kind = statusIndicatorKind(meta.tone);
    if (root.dataset.statusKind !== kind) root.dataset.statusKind = kind;
    if (root.dataset.statusTone !== meta.tone) root.dataset.statusTone = meta.tone;
    const title = t('chatComposer.statusMenuTitle', { status: meta.label });
    if (root.title !== title) {
      root.title = title;
      root.setAttribute('aria-label', title);
    }
    if (label.textContent !== meta.label) label.textContent = meta.label;
  };
  update({ tone: 'connecting', label: t('status.connecting') });
  return { root, update };
}
