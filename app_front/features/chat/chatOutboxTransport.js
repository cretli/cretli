/**
 * HTTP side of the outbox (docs/ARCHITECTURE.md, chat operations). Every call
 * resolves `{ status, body, retryAfterMs }` and throws only on transport failure.
 */

import { cretliApiFetch } from '../../lib/cretliApiRequest.js';

/**
 * @param {string} url
 * @param {{ signal?: AbortSignal, body?: unknown, file?: Blob, headers?: Record<string, string> }} [options]
 */
async function call(url, options = {}) {
  const post = options.body !== undefined || options.file !== undefined;
  const response = await cretliApiFetch(url, {
    method: post ? 'POST' : 'GET',
    credentials: 'include',
    cache: 'no-store',
    signal: options.signal,
    ...(post ? {
      headers: options.headers || { 'Content-Type': 'application/json' },
      body: options.file || JSON.stringify(options.body),
    } : {}),
  });
  let body = null;
  try {
    body = await response.json();
  } catch (_) {
    // A non-JSON body (proxy page, cut connection) is judged by the status alone.
  }
  const retryAfter = Number(response.headers?.get('Retry-After'));
  return { status: response.status, body, retryAfterMs: retryAfter > 0 ? retryAfter * 1000 : 0 };
}

export function createChatOutboxHttpTransport() {
  return {
    /** Idempotent per `uploadId`: repeating it returns the same stored file. */
    uploadFile: (uploadId, blob, name, signal) => call('/api/upload-file', {
      signal,
      file: blob,
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Cretli-File-Name': encodeURIComponent(name),
        'X-Cretli-Upload-Id': uploadId,
      },
    }),
    getScope: (signal) => call('/api/chat-operations/scope', { signal }),
    getOperation: (operationId, signal) => call(`/api/chat-operations/${encodeURIComponent(operationId)}`, { signal }),
    createChat: (body, signal) => call('/api/chats', { body, signal }),
    sendMessage: (chatId, body, signal) => call(`/api/chats/${encodeURIComponent(chatId)}/messages`, { body, signal }),
  };
}
