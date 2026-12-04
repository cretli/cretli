/**
 * REST routes for todo image attachments. Registered from `registerTodosRoutes`, so the
 * `/api/todos` workspace-scope and todo-home guards run first and the todo is always
 * looked up inside the caller's workspace.
 *
 *   POST   /api/todos/:id/attachments          raw image body (Content-Type image/*) or JSON { base64, filename } / { attachments: [...] }
 *   GET    /api/todos/:id/attachments/:attId   the image bytes
 *   DELETE /api/todos/:id/attachments/:attId
 */
import express from 'express';
import fs from 'node:fs';
import {
  attachmentError,
  decodeAttachmentBase64,
  describeTodoAttachments,
  isValidAttachmentId,
  normalizeTodoAttachments,
  todoAttachmentFilePath,
  TODO_ATTACHMENT_MAX_BYTES,
} from '../todo-attachments.js';
import { addTodoAttachments, removeTodoAttachments } from '../todo-attachments-service.js';
import { getTodo } from '../persist/todos-store.js';

const RAW_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/*', 'application/octet-stream'];

/**
 * @param {import('express').Response} res
 * @param {any} err
 */
function sendAttachmentError(res, err) {
  const code = String(err?.code || '');
  const status = Number(err?.status)
    || (code === 'NOT_FOUND' ? 404 : code === 'CONFLICT' ? 409 : code === 'VALIDATION' ? 400 : 500);
  // body-parser reports an oversized raw body as `entity.too.large`.
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ ok: false, error: `Image too large (max ${TODO_ATTACHMENT_MAX_BYTES / 1024 / 1024} MB)`, code: 'VALIDATION' });
  }
  return res.status(status).json({
    ok: false,
    error: err?.message || 'Attachment request failed',
    code: code || 'ERROR',
    ...(code === 'CONFLICT' && err?.currentUpdatedAt ? { conflict: true, currentUpdatedAt: err.currentUpdatedAt } : {}),
  });
}

/**
 * @param {any} req
 * @returns {Array<{ buffer: Buffer, filename?: string }>}
 */
function readUploadInputs(req) {
  if (Buffer.isBuffer(req.body)) {
    const header = String(req.headers['x-filename'] || req.query?.filename || '');
    let filename = header;
    try { filename = decodeURIComponent(header); } catch { /* keep the raw header */ }
    return [{ buffer: req.body, filename }];
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const list = Array.isArray(body.attachments) ? body.attachments : [body];
  return list.map((/** @type {any} */ entry) => {
    if (!entry || typeof entry.base64 !== 'string') throw attachmentError('Missing base64 image data');
    return { buffer: decodeAttachmentBase64(entry.base64), filename: typeof entry.filename === 'string' ? entry.filename : '' };
  });
}

/**
 * @param {import('express').Express} app
 * @param {{ dataDir: string, todosCwd: (req: import('express').Request) => string }} ctx
 */
export function registerTodoAttachmentRoutes(app, ctx) {
  const rawImage = express.raw({ type: RAW_IMAGE_TYPES, limit: TODO_ATTACHMENT_MAX_BYTES });

  /** Runs the raw-image body parser in-line (one handler keeps simple app doubles working). */
  const parseRawImage = (/** @type {any} */ req, /** @type {any} */ res) => new Promise((resolve, reject) => {
    if (Buffer.isBuffer(req.body) || typeof req.on !== 'function') return resolve(undefined);
    rawImage(req, res, (/** @type {any} */ err) => (err ? reject(err) : resolve(undefined)));
  });

  app.post('/api/todos/:id/attachments', async (req, res) => {
    try {
      await parseRawImage(req, res);
      const cwd = ctx.todosCwd(req);
      const inputs = readUploadInputs(req);
      const body = Buffer.isBuffer(req.body) ? {} : (req.body || {});
      const expectedUpdatedAt = String(body.expectedUpdatedAt || body.expected_updated_at || req.headers['x-expected-updated-at'] || '');
      const result = await addTodoAttachments({
        dataDir: ctx.dataDir,
        cwd,
        todoId: req.params.id,
        inputs,
        createdBy: 'ui',
        expectedUpdatedAt,
      });
      const todo = result.item || { id: req.params.id, attachments: [] };
      const described = describeTodoAttachments(ctx.dataDir, todo);
      const addedIds = new Set(result.added.map((meta) => meta.id));
      return res.json({
        ok: true,
        todoId: req.params.id,
        updatedAt: todo.updatedAt || '',
        attachments: described,
        added: described.filter((row) => addedIds.has(row.id)),
      });
    } catch (err) {
      return sendAttachmentError(res, err);
    }
  });

  app.get('/api/todos/:id/attachments/:attId', async (req, res) => {
    try {
      const attId = String(req.params.attId || '').toLowerCase();
      if (!isValidAttachmentId(attId)) throw attachmentError('Invalid attachment id');
      const cwd = ctx.todosCwd(req);
      const todo = await getTodo(ctx.dataDir, cwd, req.params.id);
      if (!todo) throw attachmentError('Item not found', 'NOT_FOUND', 404);
      const meta = normalizeTodoAttachments(todo.attachments).find((row) => row.id === attId);
      if (!meta) throw attachmentError('Attachment not found', 'NOT_FOUND', 404);
      const filePath = todoAttachmentFilePath(ctx.dataDir, todo.id, meta);
      if (!fs.existsSync(filePath)) throw attachmentError('Attachment file is missing', 'NOT_FOUND', 404);
      res.setHeader('Cache-Control', 'private, max-age=86400');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', meta.mime);
      res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(meta.filename)}"`);
      // Files are bounded (8 MB); a plain read avoids `send`'s dotfile refusal for data dirs under a dot folder.
      return res.end(fs.readFileSync(filePath));
    } catch (err) {
      return sendAttachmentError(res, err);
    }
  });

  app.delete('/api/todos/:id/attachments/:attId', async (req, res) => {
    try {
      const cwd = ctx.todosCwd(req);
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const result = await removeTodoAttachments({
        dataDir: ctx.dataDir,
        cwd,
        todoId: req.params.id,
        ids: [String(req.params.attId || '')],
        expectedUpdatedAt: String(body.expectedUpdatedAt || body.expected_updated_at || req.query?.expectedUpdatedAt || ''),
      });
      const todo = result.item || { id: req.params.id, attachments: [] };
      return res.json({
        ok: true,
        todoId: req.params.id,
        updatedAt: todo.updatedAt || '',
        attachments: describeTodoAttachments(ctx.dataDir, todo),
        removed: result.removed.map((meta) => meta.id),
      });
    } catch (err) {
      return sendAttachmentError(res, err);
    }
  });
}
