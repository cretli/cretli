import { msg } from '../messages.js';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, createWriteStream, unlinkSync, linkSync, copyFileSync, readFileSync, constants } from 'node:fs';

export const FILE_UPLOAD_MAX_BYTES = 16 * 1024 * 1024;
const UPLOAD_ID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const GENERIC_UPLOAD_NAME_RE = /^[a-f0-9-]{36}\.file\.[a-z0-9]{1,12}$/i;

/**
 * Storage name of a client upload ID. Derived, so a client can never aim at the
 * random name of another upload, which is visible in chat history.
 */
function clientUploadUuid(uploadId) {
  const hex = createHash('sha256').update(`client-upload:${uploadId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

/**
 * Gives a finished part file its final name without ever replacing a file.
 *
 * @returns {boolean} false when other content already holds that name
 */
function publishUpload(partPath, filePath, digest) {
  try {
    try {
      linkSync(partPath, filePath);
    } catch (error) {
      if (error.code === 'EEXIST') return sha256(readFileSync(filePath)) === digest;
      // Filesystems without hard links: an exclusive copy refuses an existing name too.
      try {
        copyFileSync(partPath, filePath, constants.COPYFILE_EXCL);
      } catch (copyError) {
        if (copyError.code === 'EEXIST') return sha256(readFileSync(filePath)) === digest;
        throw copyError;
      }
    }
    return true;
  } finally {
    unlinkSync(partPath);
  }
}

/** Never use a client name as a storage path or as an executable response type. */
export function safeUploadName(raw) {
  let name;
  try { name = decodeURIComponent(String(raw || '')); } catch { return null; }
  if (!name || name.length > 180 || (/[\\/]/.test(name) || [...name].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) || name === '.' || name === '..') return null;
  return name.replace(/[^\p{L}\p{N} ._()-]/gu, '_');
}

/** Mounted behind the same session, CSRF and widget policy as the existing uploads. */
export function registerFileUploadRoute(app, ctx) {
  app.post('/api/upload-file', (req, res) => {
    if (String(req.headers['content-type'] || '').split(';')[0] !== 'application/octet-stream') {
      return res.status(415).json({ ok: false, error: msg(req, 'uploadFile.bodyType') });
    }
    const name = safeUploadName(req.headers['x-cretli-file-name']);
    if (!name) return res.status(400).json({ ok: false, error: msg(req, 'uploadFile.name') });
    const declared = Number(req.headers['content-length']);
    if (declared > FILE_UPLOAD_MAX_BYTES) return res.status(413).json({ ok: false, error: msg(req, 'uploadFile.tooLarge') });
    const extension = path.extname(name).slice(1).toLowerCase();
    // A client-chosen ID makes a retried upload land on the same file.
    const uploadId = String(req.headers['x-cretli-upload-id'] || '');
    if (uploadId && !UPLOAD_ID_RE.test(uploadId)) {
      return res.status(400).json({ ok: false, error: msg(req, 'uploadFile.name') });
    }
    const filename = `${uploadId ? clientUploadUuid(uploadId) : randomUUID()}.file.${/^[a-z0-9]{1,12}$/.test(extension) ? extension : 'bin'}`;
    mkdirSync(ctx.uploadsDir, { recursive: true });
    const filePath = path.join(ctx.uploadsDir, filename);
    // Written aside, then published: a cut connection never leaves a partial file under the final name.
    const partPath = `${filePath}.${randomUUID()}.part`;
    const output = createWriteStream(partPath, { flags: 'wx', mode: 0o600 });
    let bytes = 0, failed = false, created = false;
    const hash = createHash('sha256');
    const fail = (status, error) => {
      if (failed) return;
      failed = true;
      req.unpipe(output);
      // Wait for open/close before unlinking: an async open must not recreate a rejected file.
      const respond = () => {
        if (!res.headersSent && !res.destroyed) res.status(status).json({ ok: false, error });
      };
      // The close listener below removes the partial file before the client sees the rejection.
      if (output.closed) respond();
      else output.once('close', respond);
      output.destroy();
      req.resume();
    };
    output.on('open', () => { created = true; });
    output.on('close', () => { if (failed && created) { try { unlinkSync(partPath); } catch { /* No partial file to remove. */ } } });
    req.on('data', (chunk) => {
      bytes += chunk.length;
      hash.update(chunk);
      if (bytes > FILE_UPLOAD_MAX_BYTES) fail(413, msg(req, 'uploadFile.tooLarge'));
    });
    req.on('aborted', () => fail(400, msg(req, 'uploadFile.aborted')));
    req.on('error', () => fail(400, msg(req, 'uploadFile.interrupted')));
    output.on('error', () => fail(500, msg(req, 'uploadFile.storage')));
    output.on('finish', () => {
      if (failed) return;
      if (!bytes) return fail(400, msg(req, 'uploadFile.empty'));
      // A body shorter than announced is a cut upload.
      if (declared > 0 && bytes !== declared) return fail(400, msg(req, 'uploadFile.aborted'));
      try {
        if (!publishUpload(partPath, filePath, hash.digest('hex'))) {
          return res.status(409).json({ ok: false, error: msg(req, 'uploadFile.conflict') });
        }
      } catch {
        return fail(500, msg(req, 'uploadFile.storage'));
      }
      res.json({ ok: true, path: path.resolve(filePath), filename, name, bytes });
    });
    req.pipe(output);
  });
}
