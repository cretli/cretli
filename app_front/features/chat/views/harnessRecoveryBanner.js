import { operatorChatActions } from '../operatorChat.js';
import { html, render } from 'lit';
import * as api from '../../../core/api/index.js';
import { accountFieldsById, readHarnessAccountSelector } from '../../accounts/newChatAccount.js';
import { t } from '../../../i18n/index.js';
import './cr-harness-recovery-card.js';
import { isChatArchived } from '../../../../lib/chat-tree.js';
import { chatRuntime } from '../state/chatRuntimeState.js';
import { cancelSourceResume, recoveryChoices } from '../harnessRecovery.js';
import { decodeNewChatModelChoice } from '../newChatModelOptions.js';
import { executeHarnessSwitch } from '../services/harnessSwitch.js';
import {
  buildCombinedModelPickerOptions, isEmbedWidgetMode, loadNewChatModelCatalogs,
  newChatUsageCheckFailed, pickerAccountOfChat, refreshNewChatUsageLimits, refreshPickerAccounts,
} from '../services/newChatHarnessState.js';

let checking;
function checkAvailability() {
  checking ??= Promise.all([loadNewChatModelCatalogs({ fromToolbar: true }), refreshNewChatUsageLimits(), refreshPickerAccounts()])
    .finally(() => { checking = null; });
  return checking;
}

export function mountHarnessRecovery(chat, parent) {
  const host = document.createElement('div');
  host.className = 'chat-harness-recovery';
  parent.append(host);
  chat._renderHarnessRecovery = () => {
    const offer = chat._harnessRecovery;
    host.hidden = !offer || offer.dismissed || isChatArchived(chat) || isEmbedWidgetMode();
    if (host.hidden) return;
    const current = () => chat._harnessRecovery === offer && !offer.dismissed && host.isConnected
      && !chat._sdkServerBusy && !chat._sdkServerQueuedCount && !isChatArchived(chat);
    const dismiss = () => {
      offer.dismissed = true;
      host.hidden = true;
    };
    let options = [];
    let selected = '';
    let archive = false;
    let pending = false;
    let loading = false;
    let message = '';
    const choices = () => newChatUsageCheckFailed ? []
      : recoveryChoices(buildCombinedModelPickerOptions(), chat.agentTransport || 'sdk', pickerAccountOfChat(chat));

    async function load() {
      loading = true;
      message = t('chat.newChecking');
      options = [];
      paint();
      try {
        await checkAvailability();
        if (!current()) return;
        options = choices().map((row) => ({
          value: row.value, label: row.label, group: row.group, groupMeters: row.groupMeters, description: row.description,
        }));
        selected = options[0]?.value || '';
        message = selected ? '' : t('chat.recoveryEmpty');
      } catch {
        message = t('chat.recoveryEmpty');
      }
      loading = false;
      if (current()) paint();
    }

    async function proceed() {
      if (!current() || pending || chatRuntime.switchHarnessInFlight || chatRuntime.activeChatId !== chat.id) return;
      pending = chatRuntime.switchHarnessInFlight = true;
      message = '';
      paint();
      try {
        await refreshNewChatUsageLimits();
        if (!current() || chatRuntime.activeChatId !== chat.id) return;
        if (!choices().some((row) => row.value === selected)) return await load();
        const target = decodeNewChatModelChoice(selected);
        const result = await executeHarnessSwitch(chat, target.harness, target.model, {
          action: archive && operatorChatActions(chat).archive ? 'archive' : 'keep', includeContext: true,
          account: target.account ? accountFieldsById(target.harness, target.account) : readHarnessAccountSelector(target.harness),
          async beforeHandoff() {
            if (!current() || chatRuntime.activeChatId !== chat.id) return false;
            try {
              await cancelSourceResume(api, chat.id);
              return current();
            } catch {
              return false;
            }
          },
        });
        if (result.ok) dismiss();
        else message = result.error || t('chat.harnessSwitchFailed');
      } catch {
        message = t('chat.harnessSwitchFailed');
      } finally {
        pending = chatRuntime.switchHarnessInFlight = false;
        if (current()) paint();
      }
    }

    function paint() {
      render(html`<cr-harness-recovery-card
        .reason=${offer.reason === 'limit' ? 'limit' : 'unavailable'}
        .options=${options} .selected=${selected} .pending=${pending} .loading=${loading} .message=${message}
        .onSelectTarget=${(value) => { selected = value; paint(); }}
        .canArchive=${operatorChatActions(chat).archive} .archive=${archive}
        .onArchiveChange=${(checked) => { archive = checked; paint(); }}
        .onContinue=${proceed} .onRefresh=${load} .onStay=${dismiss}
      ></cr-harness-recovery-card>`, host);
    }
    void load();
  };
  chat._renderHarnessRecovery();
}
