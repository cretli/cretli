/**
 * Quick new chat from the header "+" menu: creates a plain chat with a chosen harness+model in
 * the current workspace without opening the new-chat modal.
 *
 * Readiness is not checked here on purpose: `POST /api/chats` verifies the harness and its
 * error is shown to the user, like a create from the modal.
 */
import * as api from '../../../core/api/index.js';
import { t } from '../../../i18n/index.js';
import { crAlert } from '../../../lib/crDialogs.js';
import { normalizeSdkMode } from '../../../../lib/sdk/sdk-mode.ts';
import { normalizeSdkUiMode } from '../../../../lib/sdk/sdk-ui-mode.ts';
import { normalizeModelValue, saveLastSelectedHarness, saveLastSelectedModel } from '../chatSettingsPrefs.js';
import { writeLocalStorageSafe } from '../chatLocalStorage.js';
import { chatRuntime } from '../state/chatRuntimeState.js';
import { adoptCreatedChat, attachWidgetHostPinToCreatePayload } from './chatCreation.js';
import { notifyWidgetParentPagePinChanged, syncWidgetPinUrlUi } from './chatWidgetPin.js';
import { resolveChatCreationWorkspaceContext } from './chatWorkspaceContext.js';
import { LAST_NEW_CHAT_EXECUTOR_KEY } from './newChatLastSelection.js';
import { isEmbedWidgetMode, normalizeNewChatHarness } from './newChatHarnessState.js';
import { accountFieldsById, autoAccountFields } from '../../accounts/newChatAccount.js';

let quickCreateInFlight = false;

/** Whether a quick create request is still running (a second tap must not create a twin). */
export function isQuickNewChatInFlight() {
  return quickCreateInFlight;
}

/**
 * @param {{ harness: string, model: string, account?: string }} preset `account` pins the chat to
 *   that account; without it the least used account or the harness default is used
 * @param {{ onMissingLocation?: () => void }} [options] called when there is no workspace or
 *   folder to create in; the caller usually opens the full modal then.
 * @returns {Promise<object | null>} the adopted chat, or null when nothing was created
 */
export async function createQuickNewChat(preset, options = {}) {
  if (quickCreateInFlight) return null;
  const harness = normalizeNewChatHarness(preset?.harness);
  const model = normalizeModelValue(preset?.model);
  const ctx = resolveChatCreationWorkspaceContext();
  if (!ctx.workspaceFile || !ctx.workspaceFolder) {
    options.onMissingLocation?.();
    return null;
  }
  const account = preset?.account ? accountFieldsById(harness, preset.account) : {};
  // Never create the chat on the default account when the picked one is gone.
  if (preset?.account && !account.credentialProfileId) {
    void crAlert(t('accounts.error.unavailable'));
    return null;
  }
  quickCreateInFlight = true;
  chatRuntime.selectedModel = model;
  // The runtime field is typed with the legacy three-harness union; every transport is valid here.
  chatRuntime.selectedHarness = /** @type {any} */ (harness);
  saveLastSelectedModel(model);
  saveLastSelectedHarness(harness);
  writeLocalStorageSafe(LAST_NEW_CHAT_EXECUTOR_KEY, JSON.stringify({ harness, model }), 'newChatLastExecutor');
  /** @type {Record<string, unknown>} */
  const payload = {
    workspaceFile: ctx.workspaceFile,
    workspaceFolder: ctx.workspaceFolder,
    model,
    agentTransport: harness,
    ...account,
    sdkMode: 'agent',
    sdkUiMode: 'compact',
  };
  try {
    if (!preset?.account && !isEmbedWidgetMode()) Object.assign(payload, await autoAccountFields(harness));
    await attachWidgetHostPinToCreatePayload(payload);
    const data = await api.postChat(payload);
    if (!data?.ok || !data.chat) {
      void crAlert(t('chat.createFailed', { detail: data?.error || t('chat.unknownError') }));
      return null;
    }
    const chat = data.chat;
    chat.agentTransport = normalizeNewChatHarness(chat.agentTransport);
    chat.sdkMode = normalizeSdkMode(chat.sdkMode);
    chat.sdkUiMode = normalizeSdkUiMode(chat.sdkUiMode);
    const live = adoptCreatedChat(chat);
    syncWidgetPinUrlUi(live);
    notifyWidgetParentPagePinChanged();
    // The next frame lets the selected pane lay out; a hidden input cannot take focus.
    requestAnimationFrame(() => /** @type {any} */ (live)?.pane?._sendBar?.focusInput?.());
    return live;
  } catch {
    void crAlert(t('chat.serverConnectionError'));
    return null;
  } finally {
    quickCreateInFlight = false;
  }
}
