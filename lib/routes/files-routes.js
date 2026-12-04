import { existsSync, readFileSync, realpathSync, statSync } from 'fs';
import path from 'path';
import { isPathInsideBase, listWorkspaceEntries, resolveExistingDir } from '../files-list.js';
import { msg } from '../messages.js';

import { getChatByIdAsync } from '../persist/chats-persist.js';
import { resolveExecutionFolderForChat } from '../execution-folder.js';
import { readChatFilePreview, resolveChatFileTarget } from '../chat-file-preview.js';

// Match the explicit folder selection supported by the filesystem and Git panels.
function filesRoot(req, ctx) {
  return typeof req.query.workspaceFolder === 'string' && req.query.workspaceFolder.trim()
    ? req.query.workspaceFolder.trim()
    : (req.query.workspaceFile ? '' : ctx.getCurrentCwd());
}

const FILE_READ_MAX = 1024 * 1024;

// Explicit MIME types keep arbitrary workspace documents out of the media endpoint.
const MEDIA_TYPES = new Map([
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'],
  ['gif', 'image/gif'], ['webp', 'image/webp'], ['avif', 'image/avif'],
  ['bmp', 'image/bmp'], ['ico', 'image/x-icon'], ['svg', 'image/svg+xml'],
  ['mp4', 'video/mp4'], ['m4v', 'video/mp4'], ['webm', 'video/webm'],
  ['ogv', 'video/ogg'], ['mov', 'video/quicktime'],
  ['mp3', 'audio/mpeg'], ['m4a', 'audio/mp4'], ['aac', 'audio/aac'],
  ['ogg', 'audio/ogg'], ['oga', 'audio/ogg'], ['opus', 'audio/ogg'],
  ['wav', 'audio/wav'], ['flac', 'audio/flac'],
  ['pdf', 'application/pdf'],
]);

function mediaMimeType(filePath) {
  return MEDIA_TYPES.get(path.extname(filePath).slice(1).toLowerCase());
}

function mediaPreviewKind(mimeType) {
  return mimeType === 'application/pdf' ? 'pdf' : mimeType.split('/')[0];
}

function mediaPreviewCsp(mimeType) {
  // Built-in browser PDF viewers do not load inside a sandboxed response; keep sandbox for SVG and other media.
  if (mimeType === 'application/pdf') return "default-src 'none'; object-src 'self'; frame-ancestors 'self'";
  return "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";
}

/** Resolve the actual file, including symlinks, within the selected folder. */
function workspaceFile(req, res, ctx) {
  const basePath = resolveExistingDir(filesRoot(req, ctx));
  if (!basePath) {
    res.status(500).json({ ok: false, error: msg(req, 'files.noWorkspace') });
    return null;
  }
  const rel = typeof req.query.path === 'string' ? req.query.path.trim() : '';
  if (!rel) {
    res.status(400).json({ ok: false, error: msg(req, 'files.missingPath') });
    return null;
  }
  const requested = path.resolve(basePath, rel);
  if (!isPathInsideBase(basePath, requested)) {
    res.status(400).json({ ok: false, error: msg(req, 'files.outsideWorkspace') });
    return null;
  }
  if (!existsSync(requested)) {
    res.status(404).json({ ok: false, error: msg(req, 'files.fileNotFound') });
    return null;
  }
  const resolved = realpathSync(requested);
  if (!isPathInsideBase(basePath, resolved)) {
    res.status(400).json({ ok: false, error: msg(req, 'files.outsideWorkspace') });
    return null;
  }
  const stat = statSync(resolved);
  if (!stat.isFile()) {
    res.status(404).json({ ok: false, error: msg(req, 'files.fileNotFound') });
    return null;
  }
  return { resolved, rel: rel.replace(/\\/g, '/'), size: stat.size };
}

/**
 * @typedef {Object} FilesRoutesContext
 * @property {() => string} getCurrentCwd
 * @property {(workspacePath: string | null) => string} [workspaceDirForAgent]
 */

/**
 * @param {string} errorCode
 * @param {import('express').Request} req
 * @returns {string}
 */
function filesErrorMessage(errorCode, req) {
  if (errorCode === 'no-workspace') return msg(req, 'files.noWorkspace');
  if (errorCode === 'outside') return msg(req, 'files.outsideWorkspace');
  if (errorCode === 'missing') return msg(req, 'files.notDirOrMissing');
  return errorCode || msg(req, 'files.notDirOrMissing');
}

/**
 * @param {import('express').Express} app
 * @param {FilesRoutesContext} ctx
 */
export function registerFilesRoutes(app, ctx) {
  app.get('/api/chats/:chatId/files/read', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    try {
      const chat = await getChatByIdAsync(req.params.chatId);
      if (!chat) return res.status(404).json({ ok: false, error: 'Chat not found' });
      const filePath = typeof req.query.path === 'string' ? req.query.path.trim() : '';
      if (!filePath) return res.status(400).json({ ok: false, error: msg(req, 'files.missingPath') });
      const base = resolveExecutionFolderForChat(chat, ctx.workspaceDirForAgent);
      if (!base) return res.status(404).json({ ok: false, error: msg(req, 'files.noWorkspace') });
      // The signed-in user may opt in to this one read; never persist a wider root.
      const result = readChatFilePreview(base, filePath, {
        allowOutsideWorkspace: req.query.allowOutsideWorkspace === '1',
        mediaTypes: MEDIA_TYPES,
      });
      if (result.error) return res.status(result.status).json({ ok: false, code: result.error, error: msg(req, result.error) });
      if (result.mediaType) return res.json({ ok: true, path: result.path, mediaType: result.mediaType, mimeType: result.mimeType });
      return res.json({ ok: true, path: result.path, content: result.content });
    } catch {
      return res.status(500).json({ ok: false, error: msg(req, 'files.readError') });
    }
  });

  app.get('/api/chats/:chatId/files/media', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    try {
      const chat = await getChatByIdAsync(req.params.chatId);
      if (!chat) return res.status(404).json({ ok: false, error: 'Chat not found' });
      const filePath = typeof req.query.path === 'string' ? req.query.path.trim() : '';
      if (!filePath) return res.status(400).json({ ok: false, error: msg(req, 'files.missingPath') });
      const base = resolveExecutionFolderForChat(chat, ctx.workspaceDirForAgent);
      if (!base) return res.status(404).json({ ok: false, error: msg(req, 'files.noWorkspace') });
      const target = resolveChatFileTarget(base, filePath, { allowOutsideWorkspace: req.query.allowOutsideWorkspace === '1' });
      if (target.error) return res.status(target.status).json({ ok: false, code: target.error, error: msg(req, target.error) });
      const mimeType = mediaMimeType(target.resolved);
      if (!mimeType) return res.status(415).json({ ok: false, error: msg(req, 'files.readError') });
      res.setHeader('Content-Type', mimeType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', mediaPreviewCsp(mimeType));
      if (req.query.download === '1') res.attachment(path.basename(target.path));
      res.sendFile(target.resolved, { cacheControl: false, dotfiles: 'allow' }, (err) => {
        if (err && !res.headersSent) res.status(err.statusCode || 500).end();
      });
    } catch {
      if (!res.headersSent) res.status(500).json({ ok: false, error: msg(req, 'files.readError') });
    }
  });
  /** Directory listing (file tree). dir = path relative to cwd (empty = root). */
  app.get('/api/files/entries', (req, res) => {
    try {
      const includeHiddenRaw = String(req.query.includeHidden || '').trim().toLowerCase();
      const includeHidden = includeHiddenRaw === '1' || includeHiddenRaw === 'true';
      const result = listWorkspaceEntries({
        basePath: filesRoot(req, ctx),
        relDir: (req.query.dir && String(req.query.dir).trim()) || '',
        includeHidden,
      });
      if (!result.ok) {
        const status = result.error === 'outside' ? 400 : 200;
        return res.status(status).json({
          ok: false,
          error: filesErrorMessage(result.error, req),
          entries: [],
        });
      }
      res.json({
        ok: true,
        root: result.root,
        dir: result.dir,
        entries: result.entries,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message, entries: [] });
    }
  });

  /** Read text (up to ~1 MB), or return metadata for a streamed media preview. */
  app.get('/api/files/read', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const file = workspaceFile(req, res, ctx);
      if (!file) return;
      const { resolved, rel, size } = file;
      const mimeType = mediaMimeType(rel);
      if (mimeType) return res.json({ ok: true, path: rel, mediaType: mediaPreviewKind(mimeType), mimeType });
      if (size > FILE_READ_MAX) {
        return res.status(413).json({ ok: false, error: msg(req, 'files.tooLargeForPreview') });
      }
      const content = readFileSync(resolved, 'utf8');
      res.json({ ok: true, path: rel.replace(/\\/g, '/'), content });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  /** sendFile streams bytes and handles HTTP Range requests for seeking. */
  app.get('/api/files/media', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'Forbidden' });
    try {
      const file = workspaceFile(req, res, ctx);
      if (!file) return;
      const mimeType = mediaMimeType(file.rel);
      if (!mimeType) return res.status(415).json({ ok: false, error: msg(req, 'files.readError') });
      res.setHeader('Content-Type', mimeType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', mediaPreviewCsp(mimeType));
      if (req.query.download === '1') res.attachment(path.basename(file.rel));
      res.sendFile(file.resolved, { cacheControl: false, dotfiles: 'allow' }, (err) => {
        if (err && !res.headersSent) res.status(err.statusCode || 500).end();
      });
    } catch {
      if (!res.headersSent) res.status(500).json({ ok: false, error: msg(req, 'files.readError') });
    }
  });
}
