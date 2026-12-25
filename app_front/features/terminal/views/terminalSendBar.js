import { mountTerminalKeys } from './terminalTools.js';
import { getTerminalReadOnly } from '../services/terminalSettings.js';
/**
 * The shared send bar of the terminal panel.
 */
import { createSendBar } from '../../sendBar/index.js';
import {
  getChatSendBarResizeObserver,
  scheduleChatSendBarReserveSync,
} from '../../chat/chatSendBarLayout.js';
import { t } from '../../../i18n/index.js';
import { setSpecialCharsBarVisibility } from '../components/specialChars.js';
import { sendSequenceToTerminalState } from '../services/inputDispatch.js';
import { findTerminal, terminalState } from '../state/terminalStore.js';

export function initTerminalSendBar() {
  const wrap = document.getElementById('terminal-send-bar-wrap');
  if (!wrap || wrap.children.length > 0) return;

  function sendToActive(text) {
    if (getTerminalReadOnly()) return false;
    const target = findTerminal(terminalState.activeId) ?? null;
    const toSend = text ? text + '\r' : '\r';
    return sendSequenceToTerminalState(target, toSend, { focus: false });
  }

  const sendBar = createSendBar({
    placeholder: t('terminal.commandPlaceholder'),
    showToggleExtra: true,
    getExtraBarWrap: () => document.getElementById('chat-extra-bar-wrap'),
    showArrows: false,
    showStop: false,
    keepInputFocus: true,
    onSend: sendToActive,
    setSpecialCharsBarVisibility,
  });
  terminalState.sendBar = sendBar;
  wrap.appendChild(sendBar.root);
  mountTerminalKeys(wrap, sendBar);
  const sendBarObserver = getChatSendBarResizeObserver();
  if (sendBarObserver) sendBarObserver.observe(wrap);
  scheduleChatSendBarReserveSync();
}

/**
 * Returns the terminal panel send bar, used to toggle multiline mode.
 * @returns {typeof terminalState.sendBar}
 */
export function getTerminalSendBar() {
  return terminalState.sendBar;
}
