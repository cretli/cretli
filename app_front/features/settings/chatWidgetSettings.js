/**
 * Settings → Chat → Chat widgets: browser-local preferences of in-chat widget cards, stored in
 * localStorage like the other chat view preferences (`chatSettingsPrefs.js`):
 * - style of settled cards (consent answered or expired): compact result line or the expanded card;
 * - the "N pending actions" shortcut above the send bar.
 * The card is added to the Chat settings section once; a missing section makes this a no-op.
 * The widget security card (chatWidgetSecuritySettings.js) and the custom widget packages card
 * (customChatWidgetsSettings.js) are mounted right after it.
 */

import { t } from '../../i18n/index.js';
import '../../components/ui/index.js';
import {
  getChatWidgetCrossWorkspaceMode,
  getChatWidgetPendingBarEnabled,
  getChatWidgetResolvedStyle,
  setChatWidgetCrossWorkspaceMode,
  setChatWidgetPendingBarEnabled,
  setChatWidgetResolvedStyle,
} from '../chat/chatSettingsPrefs.js';
import { initChatWidgetSecuritySettings } from './chatWidgetSecuritySettings.js';
import { initCustomChatWidgetsSettings } from './customChatWidgetsSettings.js';

const CARD_ID = 'chat-widget-settings-card';

/**
 * @param {ParentNode} [root]
 * @returns {HTMLElement | null} the mounted card
 */
export function initChatWidgetSettings(root = document) {
  const section = root.querySelector('section.settings-section[data-settings-tab="chat-widgets"]');
  if (!section) return null;
  const existing = section.querySelector(`#${CARD_ID}`);
  if (existing instanceof HTMLElement) return existing;

  const title = document.createElement('h3');
  title.className = 'settings-section-title';
  title.textContent = t('chatWidgets.settings.title');

  const card = document.createElement('div');
  card.id = CARD_ID;
  card.className = 'cr-card cr-settings-card';

  const styleLabel = document.createElement('label');
  styleLabel.className = 'cr-field-label';
  styleLabel.htmlFor = 'chat-widget-resolved-style';
  styleLabel.textContent = t('chatWidgets.settings.resolvedStyle');
  const styleSelect = /** @type {any} */ (document.createElement('cr-bar-select'));
  styleSelect.id = 'chat-widget-resolved-style';
  styleSelect.setAttribute('aria-label', t('chatWidgets.settings.resolvedStyle'));
  styleSelect.options = [
    { value: 'compact', label: t('chatWidgets.settings.resolvedCompact') },
    { value: 'expanded', label: t('chatWidgets.settings.resolvedExpanded') },
  ];
  styleSelect.value = getChatWidgetResolvedStyle();
  styleSelect.addEventListener('cr-change', (/** @type {any} */ event) => {
    setChatWidgetResolvedStyle(event?.detail?.value ?? styleSelect.value);
  });

  const crossLabel = document.createElement('label');
  crossLabel.className = 'cr-field-label';
  crossLabel.htmlFor = 'chat-widget-cross-workspace';
  crossLabel.textContent = t('chatWidgets.settings.crossWorkspace');
  const crossSelect = /** @type {any} */ (document.createElement('cr-bar-select'));
  crossSelect.id = 'chat-widget-cross-workspace';
  crossSelect.setAttribute('aria-label', t('chatWidgets.settings.crossWorkspace'));
  crossSelect.options = [
    { value: 'allow', label: t('chatWidgets.settings.crossWorkspaceAllow') },
    { value: 'ask', label: t('chatWidgets.settings.crossWorkspaceAsk') },
    { value: 'block', label: t('chatWidgets.settings.crossWorkspaceBlock') },
  ];
  crossSelect.value = getChatWidgetCrossWorkspaceMode();
  crossSelect.addEventListener('cr-change', (/** @type {any} */ event) => {
    setChatWidgetCrossWorkspaceMode(event?.detail?.value ?? crossSelect.value);
  });

  const barToggle = /** @type {any} */ (document.createElement('cr-checkbox'));
  barToggle.id = 'chat-widget-pending-bar';
  barToggle.checked = getChatWidgetPendingBarEnabled();
  const barText = document.createElement('span');
  barText.textContent = t('chatWidgets.settings.pendingBar');
  barToggle.appendChild(barText);
  barToggle.addEventListener('change', () => setChatWidgetPendingBarEnabled(Boolean(barToggle.checked)));

  const hint = document.createElement('p');
  hint.className = 'cr-hint';
  hint.textContent = t('chatWidgets.settings.hint');

  card.append(styleLabel, styleSelect, crossLabel, crossSelect, barToggle, hint);
  section.append(title, card);
  // Widget security (UI allowlist, revocable consents) follows the widget preferences, then the
  // custom widget packages.
  initChatWidgetSecuritySettings(root);
  initCustomChatWidgetsSettings(root);
  return card;
}
