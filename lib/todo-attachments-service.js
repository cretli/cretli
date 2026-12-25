/**
 * Store-aware add/remove flow for todo image attachments (REST + MCP share it).
 *
 * Files are written first, then the metadata is committed to the todo with a CAS on
 * `updatedAt`; a failed commit removes the files it just wrote. Removing an attachment
 * commits the metadata first and deletes the file afterwards, so a failed write never
 * leaves a todo pointing at a missing file.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  attachmentError,
  isValidAttachmentId,
  normalizeTodoAttachments,
  removeTodoAttachmentFile,
  TODO_ATTACHMENT_MAX_BYTES,
  TODO_ATTACHMENTS_MAX_PER_TODO,
  writeTodoAttachmentFile,
} from './todo-attachments.js';
import { getTodo as storeGetTodo, updateTodo as storeUpdateTodo } from './persist/todos-store.js';

const CAS_RETRIES = 3;

/**
 * @typedef {{ getTodo: typeof storeGetTodo, updateTodo: typeof storeUpdateTodo }} AttachmentTodoStore
 * @typedef {{ buffer: Buffer, filename?: string }} AttachmentInput
 */

/** @type {AttachmentTodoStore} */
const defaultStore = { getTodo: storeGetTodo, updateTodo: storeUpdateTodo };

/**
 * @param {AttachmentTodoStore} store
 * @param {string} dataDir
 * @param {string} cwd
 * @param {string} todoId
 */
async function requireTodo(store, dataDir, cwd, todoId) {
  const todo = await store.getTodo(dataDir, cwd, todoId);
  if (!todo) throw attachmentError('Item not found', 'NOT_FOUND', 404);
  return todo;
}

/** @param {string[]} names */
function summarizeNames(names) {
  const shown = names.slice(0, 5).join(', ');
  return names.length > 5 ? `${shown} (+${names.length - 5})` : shown;
}

/**
 * The attachment an earlier request with the same upload key already stored, or null.
 * The same key with other bytes is a client error, never a second copy.
 *
 * @param {any} row
 * @param {{ key: string, sha256: string } | undefined} upload
 */
function findUpload(row, upload) {
  if (!upload) return null;
  const found = normalizeTodoAttachments(row.attachments).find((meta) => meta.uploadKey === upload.key);
  if (!found) return null;
  if (found.uploadSha256 !== upload.sha256) {
    throw attachmentError('Upload key was already used with different content', 'upload-key-conflict', 409);
  }
  return found;
}

/**
 * Adds images to a todo.
 *
 * `upload` makes a single-input call idempotent: the key is stored on the attachment
 * by the same write, and a repeat returns that attachment with `replayed: true`
 * (`doc` is then null). `beforeCommit` runs synchronously right before each write
 * and may throw to veto it.
 *
 * @param {{
 *   dataDir: string, cwd: string, todoId: string, inputs: AttachmentInput[],
 *   createdBy?: string, chatId?: string, expectedUpdatedAt?: string,
 *   store?: AttachmentTodoStore, loadSharpImpl?: () => Promise<any>,
 *   upload?: { key: string, sha256: string }, beforeCommit?: () => void,
 * }} args
 * @returns {Promise<{ doc: any, item: any, added: import('./todo-attachments.js').TodoAttachmentMeta[], replayed?: boolean }>}
 */
export async function addTodoAttachments(args) {
  const store = args.store || defaultStore;
  const inputs = Array.isArray(args.inputs) ? args.inputs : [];
  if (!inputs.length) throw attachmentError('No attachments to add');
  const upload = args.upload;
  if (upload && inputs.length !== 1) throw attachmentError('An upload key covers exactly one attachment');
  let todo = await requireTodo(store, args.dataDir, args.cwd, args.todoId);
  const expected = String(args.expectedUpdatedAt || '').trim();
  if (expected && expected !== String(todo.updatedAt || '')) {
    throw Object.assign(attachmentError('Todo was updated by another request', 'CONFLICT', 409), { currentUpdatedAt: todo.updatedAt });
  }
  const assertRoom = (/** @type {any} */ row) => {
    const count = normalizeTodoAttachments(row.attachments).length;
    if (count + inputs.length > TODO_ATTACHMENTS_MAX_PER_TODO) {
      throw attachmentError(`A todo holds at most ${TODO_ATTACHMENTS_MAX_PER_TODO} attachments (has ${count})`, 'VALIDATION', 422);
    }
  };
  // Before the limit: a repeat on a full todo still succeeds.
  const replay = (/** @type {import('./todo-attachments.js').TodoAttachmentMeta} */ meta) => (
    { doc: null, item: todo, added: [meta], replayed: true }
  );
  const earlier = findUpload(todo, upload);
  if (earlier) return replay(earlier);
  assertRoom(todo);
  /** @type {import('./todo-attachments.js').TodoAttachmentMeta[]} */
  const added = [];
  try {
    for (const input of inputs) {
      const { meta } = await writeTodoAttachmentFile(args.dataDir, args.todoId, {
        buffer: input.buffer, filename: input.filename, createdBy: args.createdBy,
      }, { loadSharpImpl: args.loadSharpImpl });
      if (upload) Object.assign(meta, { uploadKey: upload.key, uploadSha256: upload.sha256 });
      added.push(meta);
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        args.beforeCommit?.();
        const doc = await store.updateTodo(args.dataDir, args.cwd, args.todoId, {
          attachments: [...normalizeTodoAttachments(todo.attachments), ...added],
          expectedUpdatedAt: String(todo.updatedAt || ''),
          appendChangelog: {
            kind: 'note',
            text: `attachments: added ${summarizeNames(added.map((m) => m.filename))}`,
            ...(args.chatId ? { chatId: args.chatId } : {}),
          },
        });
        const item = (doc?.items || []).find((/** @type {any} */ row) => row.id === args.todoId) || null;
        return { doc, item, added };
      } catch (error) {
        // An explicit CAS from the caller is final; otherwise re-read and retry a few times.
        if (/** @type {any} */ (error)?.code !== 'CONFLICT' || expected || attempt >= CAS_RETRIES - 1) throw error;
        todo = await requireTodo(store, args.dataDir, args.cwd, args.todoId);
        // A parallel request with the same key won: drop this request's file.
        const winner = findUpload(todo, upload);
        if (winner) {
          for (const meta of added) removeTodoAttachmentFile(args.dataDir, args.todoId, meta);
          return replay(winner);
        }
        assertRoom(todo);
      }
    }
  } catch (error) {
    for (const meta of added) removeTodoAttachmentFile(args.dataDir, args.todoId, meta);
    throw error;
  }
}

/**
 * Removes attachments from a todo by id. Unknown ids are a NOT_FOUND error.
 *
 * @param {{
 *   dataDir: string, cwd: string, todoId: string, ids: string[], chatId?: string,
 *   expectedUpdatedAt?: string, store?: AttachmentTodoStore,
 * }} args
 * @returns {Promise<{ doc: any, item: any, removed: import('./todo-attachments.js').TodoAttachmentMeta[] }>}
 */
export async function removeTodoAttachments(args) {
  const store = args.store || defaultStore;
  const ids = [...new Set((Array.isArray(args.ids) ? args.ids : []).map((id) => String(id || '').trim().toLowerCase()))];
  if (!ids.length) throw attachmentError('No attachments to remove');
  for (const id of ids) {
    if (!isValidAttachmentId(id)) throw attachmentError(`Invalid attachment id: ${id}`);
  }
  const expected = String(args.expectedUpdatedAt || '').trim();
  for (let attempt = 0; ; attempt += 1) {
    const todo = await requireTodo(store, args.dataDir, args.cwd, args.todoId);
    if (expected && expected !== String(todo.updatedAt || '')) {
      throw Object.assign(attachmentError('Todo was updated by another request', 'CONFLICT', 409), { currentUpdatedAt: todo.updatedAt });
    }
    const current = normalizeTodoAttachments(todo.attachments);
    const removed = current.filter((meta) => ids.includes(meta.id));
    if (removed.length !== ids.length) throw attachmentError('Attachment not found', 'NOT_FOUND', 404);
    try {
      const doc = await store.updateTodo(args.dataDir, args.cwd, args.todoId, {
        attachments: current.filter((meta) => !ids.includes(meta.id)),
        expectedUpdatedAt: String(todo.updatedAt || ''),
        appendChangelog: {
          kind: 'note',
          text: `attachments: removed ${summarizeNames(removed.map((m) => m.filename))}`,
          ...(args.chatId ? { chatId: args.chatId } : {}),
        },
      });
      for (const meta of removed) removeTodoAttachmentFile(args.dataDir, args.todoId, meta);
      const item = (doc?.items || []).find((/** @type {any} */ row) => row.id === args.todoId) || null;
      return { doc, item, removed };
    } catch (error) {
      if (/** @type {any} */ (error)?.code !== 'CONFLICT' || expected || attempt >= CAS_RETRIES - 1) throw error;
    }
  }
}

/**
 * @param {string} p
 * @returns {string}
 */
function realpathOrEmpty(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return '';
  }
}

/**
 * Reads a local image an MCP caller named by path. Only files inside the caller's
 * workspace folder or the uploads folder are accepted; the check runs on the real
 * path, so a symlink pointing at `/etc/...` is refused too.
 *
 * @param {unknown} rawPath
 * @param {{ allowedRoots: string[] }} options
 * @returns {{ buffer: Buffer, filename: string, realPath: string }}
 */
export function readAttachmentSourcePath(rawPath, options) {
  const text = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!text || !path.isAbsolute(text)) throw attachmentError('Attachment path must be absolute');
  const real = realpathOrEmpty(text);
  if (!real) throw attachmentError('Attachment path not found', 'NOT_FOUND', 404);
  const roots = (options?.allowedRoots || []).map((root) => (root ? realpathOrEmpty(path.resolve(root)) : '')).filter(Boolean);
  const inside = roots.some((root) => real === root || real.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
  if (!inside) {
    throw attachmentError('Attachment path must be inside the workspace folder or the uploads folder', 'VALIDATION', 403);
  }
  const stat = fs.statSync(real);
  if (!stat.isFile()) throw attachmentError('Attachment path is not a file');
  if (stat.size > TODO_ATTACHMENT_MAX_BYTES) {
    throw attachmentError(`Image too large (max ${TODO_ATTACHMENT_MAX_BYTES / 1024 / 1024} MB)`, 'VALIDATION', 413);
  }
  return { buffer: fs.readFileSync(real), filename: path.basename(real), realPath: real };
}
