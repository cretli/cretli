/**
 * Delivers a human decision answer to the chat that asked the question as a new agent turn.
 *
 * A chat notice alone is only history: the agent that called `decision_request` has usually ended its turn
 * (the wait is capped), so without a new run nothing reacts to the answer. An idle chat gets a run right away;
 * a busy one gets a `decision` mailbox message that the idle drain delivers after the current run ends.
 */
import { getChatByIdAsync } from '../persist/chats-persist.js';
import { startChatRun } from '../chat-run-service.js';
import { normalizeSdkMode } from '../sdk/sdk-mode.ts';
import { enqueueMailboxMessage } from '../delegation-mailbox.js';
import { findMailboxByIdempotencyKey } from '../persist/delegation-mailbox-persist.js';
import { isClosedWorkspaceWatcherCycleChat } from '../persist/workspace-watchers-persist.js';

const OTHER_ANSWER_ID = '__other__';

/**
 * Short, human-readable answer used for the transcript and the history notice.
 *
 * @param {{ optionId: string, option?: { label?: string } | null, text?: string }} answer
 * @returns {string}
 */
export function formatDecisionAnswerShort({ optionId, option, text }) {
  const label = String(option?.label || '').trim();
  const free = String(text || '').trim();
  if (optionId === OTHER_ANSWER_ID || !label) return free || label || optionId;
  return free ? `${label}\n${free}` : label;
}

/**
 * Prompt for the agent: what was asked, what the human chose, and that the answer is the human's.
 *
 * @param {Record<string, any>} card
 * @param {{ optionId: string, option?: { label?: string, effect?: string } | null, text?: string }} answer
 * @returns {string}
 */
export function buildDecisionAnswerPrompt(card, { optionId, option, text }) {
  const question = String(card?.question || card?.title || '').trim();
  const free = String(text || '').trim();
  const chosen = optionId === OTHER_ANSWER_ID
    ? 'Free-text answer (none of the listed options)'
    : `${String(option?.label || optionId).trim()}${option?.effect ? ` — ${String(option.effect).trim()}` : ''}`;
  return [
    '[DECISION ANSWER]',
    `The human resolved decision card ${card?.id || ''} in Cretli.`,
    question ? `Question: ${question}` : '',
    `Chosen: ${chosen}`,
    free ? `Answer: ${free}` : '',
    'Continue the work according to this answer.',
  ].filter(Boolean).join('\n');
}

/**
 * @param {{ card: Record<string, any>, chatId: string, optionId: string, option?: Record<string, any> | null, text?: string,
 *   deps?: { startChatRun?: Function, enqueueMailboxMessage?: Function, getChat?: Function, isClosedCycleChat?: Function,
 *     findQueued?: Function } }} input
 * @returns {Promise<{ ok: boolean, delivery: string, runId?: string, error?: string }>}
 */
export async function wakeChatWithDecisionAnswer({ card, chatId, optionId, option = null, text = '', deps = {} }) {
  if (!card?.id) return { ok: false, delivery: 'failed', error: 'chat_required' };
  const answer = { optionId, option, text };
  return wakeChatWithHumanAnswer({
    chatId, requestId: `decision:${card.id}`, prompt: buildDecisionAnswerPrompt(card, answer),
    displayText: formatDecisionAnswerShort(answer), deps,
  });
}

/**
 * Starts a turn (or queues one behind the current run) that carries what the human just answered.
 * `requestId` makes the delivery replay-safe: one answer never starts two runs. `subtype` labels the turn in the
 * chat; a turn that had to wait behind a busy run is delivered through the mailbox as a plain `decision` answer.
 *
 * `queueWhenBusy: false` drops a progress note instead: the running turn already follows the work.
 *
 * @param {{ chatId: string, requestId: string, prompt: string, displayText: string, subtype?: string, queueWhenBusy?: boolean,
 *   deps?: Parameters<typeof wakeChatWithDecisionAnswer>[0]['deps'] }} input
 * @returns {Promise<{ ok: boolean, delivery: string, runId?: string, error?: string }>}
 */
export async function wakeChatWithHumanAnswer({ chatId, requestId, prompt, displayText, subtype = 'decision', queueWhenBusy = true, deps = {} }) {
  const start = deps.startChatRun || startChatRun;
  const enqueue = deps.enqueueMailboxMessage || enqueueMailboxMessage;
  const getChat = deps.getChat || getChatByIdAsync;
  const isClosedCycleChat = deps.isClosedCycleChat || isClosedWorkspaceWatcherCycleChat;
  const findQueued = deps.findQueued || findMailboxByIdempotencyKey;
  const id = String(chatId || '').trim();
  if (!id) return { ok: false, delivery: 'failed', error: 'chat_required' };
  const chat = await getChat(id);
  if (!chat) return { ok: false, delivery: 'failed', error: 'chat_not_found' };
  // A closed Watcher cycle chat must not be woken; the decision document carries the answer to the next cycle.
  if (isClosedCycleChat(id)) return { ok: false, delivery: 'skipped_cycle_closed' };
  const queue = async () => {
    if (!queueWhenBusy) return { ok: true, delivery: 'skipped_busy' };
    const res = await enqueue({
      fromChatId: requestId, toChatId: id, kind: 'decision', body: prompt, idempotencyKey: requestId,
    });
    if (!res?.ok) return { ok: false, delivery: 'failed', error: String(res?.code || res?.error || 'queue_failed') };
    const row = res.message || {};
    return row.status === 'delivered'
      ? { ok: true, delivery: 'started_run', runId: String(row.recipientRunId || row.runId || '') }
      : { ok: true, delivery: 'queued' };
  };
  // An answer that already went through the mailbox must replay there, never start a second run.
  if (findQueued(requestId)) return queue();
  try {
    const started = await start({
      chatId: id, prompt, mode: normalizeSdkMode(chat.sdkMode), requestId,
      displayText,
      origin: { kind: 'system', subtype },
    });
    if (started?.accepted === false) return queue();
    return { ok: true, delivery: 'started_run', runId: String(started?.runId || '') };
  } catch (error) {
    const code = String(/** @type {any} */ (error)?.code || '');
    if (code === 'recipient_busy') return queue();
    return { ok: false, delivery: 'failed', error: code || String(/** @type {any} */ (error)?.message || error) };
  }
}
