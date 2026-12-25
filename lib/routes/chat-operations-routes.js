/**
 * HTTP surface of the chat operation registry (browser outbox, server side).
 * `POST /api/chats` with `operationId` is wired in chats-routes.js.
 */

import {
  ChatOperationError,
  RETRY_AFTER_SECONDS,
  describeOperationScope,
  readOperationStatus,
  refusalStatus,
  runChatOperation,
  sendOperationMessage,
  toPublicOperation,
} from '../chat-operations/chat-operations-service.js';
import { updateChatOperation } from '../chat-operations/chat-operations-store.js';
import { mergeAppPointers, normalizeAppPointers } from '../chat-app-pointers.js';
import { getChatByIdAsync, updateChatAsync } from '../persist/chats-persist.js';
import { parseExplicitSdkMode } from '../sdk/sdk-mode.ts';

/**
 * @param {import('express').Response} res
 * @param {any} error
 */
export function sendOperationError(res, error) {
  if (error instanceof ChatOperationError) {
    return res.status(error.status).json({ ok: false, code: error.code, error: error.message });
  }
  return res.status(500).json({ ok: false, code: 'operation_failed', error: error?.message || String(error) });
}

/**
 * Bounds the pointers of a request before its content is hashed: a hostile value must not fail the message.
 *
 * @param {import('express').Request} req
 */
export function boundAppPointers(req) {
  if (req.body?.appPointers === undefined) return;
  const pointers = normalizeAppPointers(req.body.appPointers);
  if (pointers.length) req.body.appPointers = pointers;
  else delete req.body.appPointers;
}

/** Tries to keep the pointers of a message beside other writers of the chat, about a second in all. */
const KEEP_ATTEMPTS = 10;

/**
 * Keeps in the chat what an accepted message points at. Safe to repeat; a failure costs only the
 * metadata, never the message.
 *
 * @param {import('express').Request & Record<string, any>} req Bounded by `boundAppPointers`.
 * @param {Record<string, any>} record Operation in its current state.
 */
export async function keepAppPointers(req, record) {
  const pointers = req.body?.appPointers;
  if (record.state !== 'accepted' || !record.hasMessage || req.widgetAccess || !pointers?.length) return;
  try {
    const chat = await getChatByIdAsync(record.chatId);
    if (!chat) return;
    const at = new Date(record.createdAt).toISOString();
    // A repeated request must not move the chat up the list.
    if (JSON.stringify(mergeAppPointers(chat.appPointers, pointers, at)) === JSON.stringify(chat.appPointers)) return;
    for (let attempt = 1; ; attempt += 1) {
      try {
        await updateChatAsync(chat.id, { addAppPointers: { pointers, at } });
        return;
      } catch (error) {
        // The agent that just started writes to the same chat; the store gives up after a few tries in a row.
        if (error?.code !== 'CONFLICT' || attempt >= KEEP_ATTEMPTS) throw error;
        await new Promise((resolve) => { setTimeout(resolve, attempt * 20); });
      }
    }
  } catch (error) {
    console.warn('[chat-operations] app pointers not kept:', error?.message || error);
  }
}

/**
 * Response of a message operation in its current state. Only `accepted` is `ok`.
 */
function messageResponse(record, replayed) {
  const operation = toPublicOperation(record);
  if (record.state === 'accepted') return { status: 200, body: { ok: true, replayed, operation } };
  if (record.state === 'needs_review') {
    const error = 'The executor may or may not have received the message; check the chat before sending again.';
    return { status: 409, body: { ok: false, code: 'needs_review', error, replayed, operation } };
  }
  const error = operation.retryable
    ? 'The message was not accepted; retry later.'
    : 'The message was refused.';
  return {
    status: refusalStatus(record.errorCode),
    body: { ok: false, code: record.errorCode, error, replayed, operation },
  };
}

export function registerChatOperationRoutes(app) {
  app.get('/api/chat-operations/scope', async (req, res) => {
    try {
      return res.json({ ok: true, ...describeOperationScope(req) });
    } catch (error) {
      return sendOperationError(res, error);
    }
  });

  app.get('/api/chat-operations/:operationId', async (req, res) => {
    try {
      return res.json({ ok: true, operation: await readOperationStatus(req, req.params.operationId) });
    } catch (error) {
      return sendOperationError(res, error);
    }
  });

  app.post('/api/chats/:id/messages', async (req, res) => {
    try {
      boundAppPointers(req);
      const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
      if (!prompt) return res.status(400).json({ ok: false, code: 'prompt_required', error: 'Prompt is required.' });
      const requestedMode = req.body.mode ?? '';
      const explicitMode = parseExplicitSdkMode(requestedMode);
      if (requestedMode !== '' && !explicitMode) {
        return res.status(400).json({ ok: false, code: 'invalid_mode', error: 'mode must be agent, plan or ask.' });
      }
      const chatId = String(req.params.id);
      const result = await runChatOperation({
        req,
        kind: 'send_message',
        chatId,
        target: chatId,
        hasMessage: true,
        replay: async (record) => {
          await keepAppPointers(req, record);
          return messageResponse(record, true);
        },
        execute: async (record) => {
          const chat = await getChatByIdAsync(chatId);
          if (!chat) {
            const refused = updateChatOperation(record.principal, record.operationId, {
              state: 'rejected', errorCode: 'chat_not_found',
            });
            return messageResponse(refused, false);
          }
          const settled = await sendOperationMessage(record, {
            prompt,
            displayText: typeof req.body.displayText === 'string' ? req.body.displayText.trim() : '',
            mode: explicitMode || chat.sdkMode || 'agent',
            selectedSkillIds: Array.isArray(req.body.selectedSkillIds) ? req.body.selectedSkillIds : [],
          });
          await keepAppPointers(req, settled);
          return messageResponse(settled, false);
        },
      });
      if (!result.body.ok && result.body.operation?.retryable) res.set('Retry-After', String(RETRY_AFTER_SECONDS));
      return res.status(result.status).json(result.body);
    } catch (error) {
      return sendOperationError(res, error);
    }
  });
}
