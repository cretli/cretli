/**
 * REST routes for workspace image icons (see lib/workspace-icons.js).
 *
 *   POST /api/workspace-icons          raw image body (Content-Type image/*) or JSON { base64 }
 *                                      -> { ok, icon: 'img:<hash>.<ext>' } to store in the workspace `icon` field
 *   GET  /api/workspace-icons/:file    the stored image bytes
 */
import express from 'express';
import fs from 'node:fs';
import { decodeAttachmentBase64 } from '../todo-attachments.js';
import {
  isValidWorkspaceIconFileName,
  saveWorkspaceIcon,
  workspaceIconFile,
  WORKSPACE_ICON_MAX_BYTES,
} from '../workspace-icons.js';

const RAW_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/*', 'application/octet-stream'];

/**
 * @param {import('express').Response} res
 * @param {any} err
 */
function sendIconError(res, err) {
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ ok: false, error: `Image too large (max ${WORKSPACE_ICON_MAX_BYTES / 1024 / 1024} MB)`, code: 'VALIDATION' });
  }
  const code = String(err?.code || '');
  const status = Number(err?.status) || (code === 'NOT_FOUND' ? 404 : code === 'VALIDATION' ? 400 : 500);
  return res.status(status).json({ ok: false, error: err?.message || 'Workspace icon request failed', code: code || 'ERROR' });
}

/**
 * @param {import('express').Express} app
 * @param {{ dataDir: string }} ctx
 */
export function registerWorkspaceIconRoutes(app, ctx) {
  const rawImage = express.raw({ type: RAW_IMAGE_TYPES, limit: WORKSPACE_ICON_MAX_BYTES });
  const parseRawImage = (/** @type {any} */ req, /** @type {any} */ res) => new Promise((resolve, reject) => {
    if (Buffer.isBuffer(req.body) || typeof req.on !== 'function') return resolve(undefined);
    rawImage(req, res, (/** @type {any} */ err) => (err ? reject(err) : resolve(undefined)));
  });

  app.post('/api/workspace-icons', async (req, res) => {
    try {
      await parseRawImage(req, res);
      let buf;
      if (Buffer.isBuffer(req.body)) buf = req.body;
      else if (req.body && typeof req.body.base64 === 'string') buf = decodeAttachmentBase64(req.body.base64);
      else return res.status(400).json({ ok: false, error: 'Missing image data', code: 'VALIDATION' });
      const saved = await saveWorkspaceIcon(ctx.dataDir, buf);
      return res.json({ ok: true, icon: saved.icon, bytes: saved.bytes });
    } catch (err) {
      return sendIconError(res, err);
    }
  });

  app.get('/api/workspace-icons/:file', (req, res) => {
    try {
      const fileName = String(req.params.file || '').toLowerCase();
      if (!isValidWorkspaceIconFileName(fileName)) {
        return res.status(400).json({ ok: false, error: 'Invalid icon name', code: 'VALIDATION' });
      }
      const { filePath, mime } = workspaceIconFile(ctx.dataDir, fileName);
      if (!fs.existsSync(filePath)) return res.status(404).json({ ok: false, error: 'Icon not found', code: 'NOT_FOUND' });
      // Content-addressed names never change content, so the browser may keep them.
      res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', mime);
      return res.end(fs.readFileSync(filePath));
    } catch (err) {
      return sendIconError(res, err);
    }
  });
}
