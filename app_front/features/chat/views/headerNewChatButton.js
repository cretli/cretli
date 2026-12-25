/**
 * Header "+" button: a tap opens the new-chat modal, a long press (or right click / ArrowDown)
 * opens a menu of recently used harness+model pairs that create a chat at once, without the modal.
 * The button lives in the header so a new chat never needs the sidebar.
 */
import { t } from '../../../i18n/index.js';
import { initDropdown } from '../../../lib/dropdown.js';
import { resolveHarnessUiMeta } from '../../../core/harness/harnessUiRegistry.js';
import { getEnabledHarnessIds } from '../../settings/models/harnessSettings.js';
import { chatPresetsStore } from '../chatPresets.js';
import { formatModelDisplay } from '../modelDisplay.js';
import { getModelIconSrc } from '../modelIcon.js';
import { buildNewChatRecency } from '../newChatRecency.js';
import { buildQuickNewChatPresets } from '../quickNewChatPresets.js';
import { readLastNewChatExecutor } from '../services/newChatLastSelection.js';
import { hydrateNewChatHarnessCache, refreshPickerAccounts } from '../services/newChatHarnessState.js';
import { readPickerUsage } from '../services/pickerUsage.js';
import { accountDisplayName } from '../../accounts/accountsModel.js';
import { getPickerAccounts, readHarnessAccountId } from '../../accounts/newChatAccount.js';
import { weeklyUsageMeters } from '../../usage/weeklyUsage.js';
import { renderUsageMeters } from '../../../lib/usageMeters.js';
import { createQuickNewChat, isQuickNewChatInFlight } from '../services/quickNewChat.js';
import { chatRuntime, chats } from '../state/chatRuntimeState.js';
import { openNewChatModal } from './newChatModal.js';

const LONG_PRESS_MS = 480;
const LONG_PRESS_MOVE_CANCEL_PX = 10;

/**
 * A pair is offered only when its harness is enabled and, once the harness catalog is known,
 * the model is still enabled in Settings.
 * @param {{ harness: string, model: string }} preset
 */
function isPresetAllowed(preset) {
  const enabled = getEnabledHarnessIds();
  if (enabled.length && !enabled.includes(preset.harness)) return false;
  const rows = chatRuntime.chatModelSelectApi?.getModelOptionsForHarness?.(preset.harness) || [];
  return rows.length === 0 || rows.some((row) => row.value === preset.model);
}

/** @param {{ harness: string, model: string }} preset */
function describePreset(preset) {
  const rows = chatRuntime.chatModelSelectApi?.getModelOptionsForHarness?.(preset.harness, { includeDisabled: true }) || [];
  const label = rows.find((row) => row.value === preset.model)?.label || '';
  const { name, effort } = formatModelDisplay(preset.model, label);
  const harnessLabel = resolveHarnessUiMeta(preset.harness).label || preset.harness;
  return { name, effort, harnessLabel };
}

export function initHeaderNewChatButton() {
  const button = document.getElementById('header-new-chat-btn');
  const menu = document.getElementById('header-new-chat-menu');
  const list = document.getElementById('header-new-chat-items');
  if (!(button instanceof HTMLElement) || !menu || !list) return;

  const dropdown = initDropdown({
    triggerEl: button,
    floatingEl: menu,
    compact: true,
    placement: 'bottom-end',
    offsetPx: 6,
    viewportPadding: 8,
    minWidthPx: 240,
    maxHeightPx: 360,
    onOpen: () => button.setAttribute('aria-expanded', 'true'),
    onClose: () => button.setAttribute('aria-expanded', 'false'),
  });

  function readPresets() {
    hydrateNewChatHarnessCache();
    return buildQuickNewChatPresets({
      lastExecutor: readLastNewChatExecutor(),
      recentModels: buildNewChatRecency(chats).model,
      favorites: chatPresetsStore.getPresets(),
      isAllowed: isPresetAllowed,
    });
  }

  /**
   * @param {HTMLElement} row
   * @param {string} iconSrc model logo URL; empty renders a generic icon
   * @param {string} title
   * @param {string} meta
   * @param {import('../../usage/weeklyUsage.js').UsageMeter[]} [meters]
   */
  function fillRow(row, iconSrc, title, meta, meters = []) {
    if (iconSrc) {
      const img = document.createElement('img');
      img.className = 'header-new-chat-icon';
      img.src = iconSrc;
      img.alt = '';
      row.appendChild(img);
    } else {
      const icon = document.createElement('span');
      icon.className = 'header-new-chat-icon mdi mdi-tune-variant';
      icon.setAttribute('aria-hidden', 'true');
      row.appendChild(icon);
    }
    const text = document.createElement('span');
    text.className = 'header-new-chat-text';
    const titleEl = document.createElement('span');
    titleEl.className = 'header-new-chat-title';
    titleEl.textContent = title;
    text.appendChild(titleEl);
    if (meta) {
      const metaEl = document.createElement('span');
      metaEl.className = 'header-new-chat-meta';
      metaEl.textContent = meta;
      text.appendChild(metaEl);
    }
    if (meters.length) text.insertAdjacentHTML('beforeend', renderUsageMeters(meters));
    row.appendChild(text);
  }

  function render(presets) {
    list.replaceChildren();
    // One row per account when accounts are listed separately, like in the model pickers.
    const rows = presets.flatMap((preset) => {
      const accounts = getPickerAccounts(preset.harness);
      return accounts.length
        ? accounts.map((profile) => ({ ...preset, account: profile.id, accountName: accountDisplayName(profile) }))
        : [{ ...preset, account: '', accountName: '' }];
    });
    for (const preset of rows) {
      const { name, effort, harnessLabel } = describePreset(preset);
      const row = document.createElement('li');
      row.className = 'chat-list-item header-new-chat-item';
      row.setAttribute('role', 'menuitem');
      row.tabIndex = -1;
      fillRow(row, getModelIconSrc(preset.model, preset.harness), name, [harnessLabel, preset.accountName, effort].filter(Boolean).join(' · '),
        weeklyUsageMeters(readPickerUsage(preset.harness, preset.account || readHarnessAccountId(preset.harness)).planLimits, preset.harness, t));
      row.addEventListener('click', () => {
        if (isQuickNewChatInFlight()) return;
        dropdown.close();
        void createQuickNewChat(preset, {
          onMissingLocation: () => openNewChatModal({ harness: preset.harness }),
        });
      });
      list.appendChild(row);
    }
    const more = document.createElement('li');
    more.className = 'chat-list-item header-new-chat-item header-new-chat-more';
    more.setAttribute('role', 'menuitem');
    more.tabIndex = -1;
    fillRow(more, '', t('chat.quickNewMore'), '');
    more.addEventListener('click', () => {
      dropdown.close();
      openNewChatModal();
    });
    list.appendChild(more);
  }

  /** Repaint with fresh accounts and usage, but never under a keyboard user's focus. */
  function refreshOpenMenu() {
    void refreshPickerAccounts(() => {
      if (dropdown.isOpen() && !list.contains(document.activeElement)) render(readPresets());
    });
  }

  /** Opens the quick menu; without any recent pair it falls back to the modal. */
  function openMenu() {
    const presets = readPresets();
    if (!presets.length) {
      openNewChatModal();
      return;
    }
    render(presets);
    dropdown.open();
    refreshOpenMenu();
  }

  // Long press: a timer armed on pointerdown, cancelled by movement or an early release.
  let pressTimer = 0;
  let pressX = 0;
  let pressY = 0;
  let suppressNextClick = false;

  function cancelPress() {
    if (pressTimer) clearTimeout(pressTimer);
    pressTimer = 0;
  }

  button.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    cancelPress();
    suppressNextClick = false;
    pressX = event.clientX;
    pressY = event.clientY;
    pressTimer = window.setTimeout(() => {
      pressTimer = 0;
      suppressNextClick = true;
      try {
        navigator.vibrate?.(12);
      } catch (_) {}
      openMenu();
    }, LONG_PRESS_MS);
  });
  button.addEventListener('pointermove', (event) => {
    if (!pressTimer) return;
    if (Math.hypot(event.clientX - pressX, event.clientY - pressY) > LONG_PRESS_MOVE_CANCEL_PX) cancelPress();
  });
  for (const type of ['pointerup', 'pointercancel', 'pointerleave']) button.addEventListener(type, cancelPress);

  // Right click on desktop; on touch browsers the long press may also fire it.
  button.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    cancelPress();
    // No flag here: a desktop right click is not followed by a click event.
    if (!dropdown.isOpen()) openMenu();
  });

  button.addEventListener('click', (event) => {
    if (suppressNextClick) {
      // The click that ends a long press must not also open the modal.
      suppressNextClick = false;
      event.preventDefault();
      return;
    }
    if (dropdown.isOpen()) {
      dropdown.close();
      return;
    }
    openNewChatModal();
  });

  // ArrowDown on the focused button opens the menu (initDropdown also moves focus into it).
  button.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown' || dropdown.isOpen()) return;
    render(readPresets());
    refreshOpenMenu();
  }, { capture: true });
}
