import { isSdkRunFailureStatus } from '../../../lib/sdk/sdk-run-outcome.ts';
import { isModelUnavailableMessage, isUsageLimitMessage } from '../../../lib/provider-limit-messages.js';
import { isSdkCapacityError } from '../../../lib/sdk/sdk-capacity-recovery.ts';
import { decodeNewChatModelChoice } from './newChatModelOptions.js';

/** Only terminal provider failures qualify. Never scan ordinary assistant output. */
export function recoveryReason(frame) {
  const status = String(frame.status || frame.lastRunStatus || '');
  if (!isSdkRunFailureStatus(status) || /cancel/i.test(status)) return '';
  const code = String(frame.lastErrorCode || '').toLowerCase();
  const messages = [frame.lastErrorMessage, frame.result, frame.lastRunResult,
    ...(Array.isArray(frame.lastErrorMessages) ? frame.lastErrorMessages : [])]
    .filter((value) => typeof value === 'string');
  if (/(?:^|_)(?:rate_limit|quota|usage_limit|insufficient_balance)(?:_|$)/.test(code)
    || messages.some((text) => isUsageLimitMessage(text) || /quota exceeded|exceeded.*quota|rate_limit_exceeded/i.test(text))) return 'limit';
  if (/model_unavailable|model_not_found|model_capacity_exceeded|service_unavailable|overloaded_error/.test(code)
    || messages.some((text) => isModelUnavailableMessage(text) || isSdkCapacityError(text)
      || /service unavailable|provider overloaded|model (?:is )?unavailable/i.test(text))) return 'unavailable';
  return '';
}

/** Ready models on another harness, or on another account of the current one. */
export function recoveryChoices(picker, current, currentAccount = '') {
  const ready = new Set(picker?.harnesses.flatMap((row) => (row.accounts?.length
    ? row.accounts.map((account) => ({ ...account, key: `${row.id}\u0000${account.id}`, own: row.id === current && account.id === currentAccount }))
    : [{ ...row, key: `${row.id}\u0000`, own: row.id === current }]))
    .filter((row) => row.ready === true && !row.checking && !row.own).map((row) => row.key));
  return (picker?.options || []).filter((row) => {
    const choice = decodeNewChatModelChoice(row.value);
    return !row.disabled && choice && ready.has(`${choice.harness}\u0000${choice.account || ''}`);
  })
    .sort((a, b) => Number(b.favorite) - Number(a.favorite));
}

/** A scheduled retry must not start a second worker after the handoff. */
export async function cancelSourceResume(api, chatId) {
  const result = await api.getUsageLimitResumeItems();
  if (!result?.ok || !Array.isArray(result.items)) throw new Error();
  const pauses = result.items.filter((item) => item.subjectType === 'chat' && item.subjectId === chatId);
  if (pauses.some((item) => item.state === 'resuming')) throw new Error();
  for (const pause of pauses.filter((item) => item.state === 'armed')) {
    const cancelled = await api.cancelUsageLimitResume(pause.id);
    if (!cancelled?.ok || !cancelled.changed || cancelled.item?.state !== 'cancelled') throw new Error();
  }
}

export function syncHarnessRecovery(chat, frame) {
  if (frame.replay || chat.delegationParentChatId || chat.isTemporary) return;
  const busy = chat._sdkServerBusy || chat._sdkServerQueuedCount || frame.hasCurrentRun
    || frame.retry || frame.type === 'sdkPromptStarted';
  if (!busy && !frame.status && !frame.lastRunStatus) return;
  const reason = busy ? '' : recoveryReason(frame);
  if (!reason && !chat._harnessRecovery) return;
  const key = String(frame.runId || frame.lastRunId || frame.lastErrorMessage || frame.lastErrorCode || reason);
  if (!busy && chat._harnessRecovery?.key === key && isSdkRunFailureStatus(frame.lastRunStatus)) return;
  if (reason && chat._harnessRecovery?.key === key) return;
  chat._harnessRecovery = reason ? { key, reason } : null;
  chat._renderHarnessRecovery?.();
}
