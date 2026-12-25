/**
 * Image attachments of a todo (reference screenshots for executors and reviewers).
 *
 * Files live under `<dataDir>/todo-attachments/<todoId>/<uuid>.<ext>`, deliberately
 * outside `data/uploads` (pruned by the uploads retention sweep) and outside the repo.
 * The todo record only keeps metadata (`attachments: [{ id, filename, mime, bytes,
 * width, height, createdAt, createdBy, uploadKey, uploadSha256 }]`); file paths are always derived on the
 * server from the todo id and the attachment id, never taken from a client string.
 *
 * This module has no dependency on the todos store, so `todos-persist.js` can import
 * the normalizer without an import cycle. The store-aware add/remove flow lives in
 * `todo-attachments-service.js`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadSharp } from './load-sharp.js';

/** Largest accepted input image (before processing). */
export const TODO_ATTACHMENT_MAX_BYTES = 8 * 1024 * 1024;
/** Attachments kept per todo. */
export const TODO_ATTACHMENTS_MAX_PER_TODO = 10;
/** Longest edge after processing; larger images are scaled down, smaller ones stay untouched. */
export const TODO_ATTACHMENT_MAX_DIMENSION_PX = 2560;
/** Pixel bomb guard handed to sharp. */
const TODO_ATTACHMENT_MAX_INPUT_PIXELS = 60_000_000;
const MAX_FILENAME_LEN = 120;

/** Supported formats keyed by MIME type. */
export const TODO_ATTACHMENT_FORMATS = Object.freeze({
  'image/png': { ext: 'png', sharpFormat: 'png' },
  'image/jpeg': { ext: 'jpg', sharpFormat: 'jpeg' },
  'image/webp': { ext: 'webp', sharpFormat: 'webp' },
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Todo ids are UUIDs in practice; older/imported rows may use other safe slugs. */
const TODO_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * @typedef {{ id: string, filename: string, mime: string, bytes: number, width: number|null, height: number|null, createdAt: string, createdBy?: string, uploadKey?: string, uploadSha256?: string }} TodoAttachmentMeta
 */

/**
 * Error with a store-compatible `code` (VALIDATION / NOT_FOUND / LIMIT) and an HTTP status.
 *
 * @param {string} message
 * @param {string} code
 * @param {number} status
 * @returns {Error & { code: string, status: number }}
 */
export function attachmentError(message, code = 'VALIDATION', status = 400) {
  return Object.assign(new Error(message), { code, status });
}

/** @param {unknown} id */
export function isValidAttachmentId(id) {
  return typeof id === 'string' && UUID_RE.test(id);
}

/** @param {unknown} id */
export function isValidAttachmentTodoId(id) {
  return typeof id === 'string' && TODO_ID_RE.test(id);
}

/**
 * Detects the real image format from magic bytes; the declared MIME type is never trusted.
 *
 * @param {Buffer} buf
 * @returns {'image/png'|'image/jpeg'|'image/webp'|null}
 */
export function sniffImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/**
 * Display name only (never used as a path): basename, control characters stripped, bounded.
 *
 * @param {unknown} raw
 * @param {string} ext
 * @returns {string}
 */
export function sanitizeAttachmentFilename(raw, ext) {
  const base = path.basename(String(raw ?? '').replace(/\\/g, '/'))
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f"<>|]/g, '')
    .trim()
    .slice(0, MAX_FILENAME_LEN);
  return base || `image.${ext}`;
}

/**
 * Normalizes the persisted `attachments` array (unknown keys dropped, invalid rows skipped).
 *
 * @param {unknown} raw
 * @returns {TodoAttachmentMeta[]}
 */
export function normalizeTodoAttachments(raw) {
  if (!Array.isArray(raw)) return [];
  /** @type {TodoAttachmentMeta[]} */
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const row = /** @type {Record<string, unknown>} */ (entry);
    const id = typeof row.id === 'string' ? row.id.toLowerCase() : '';
    const mime = typeof row.mime === 'string' ? row.mime : '';
    if (!isValidAttachmentId(id) || seen.has(id) || !TODO_ATTACHMENT_FORMATS[mime]) continue;
    seen.add(id);
    const ext = TODO_ATTACHMENT_FORMATS[mime].ext;
    const dim = (/** @type {unknown} */ v) => (Number.isInteger(v) && /** @type {number} */ (v) > 0 ? /** @type {number} */ (v) : null);
    /** @type {TodoAttachmentMeta} */
    const meta = {
      id,
      filename: sanitizeAttachmentFilename(row.filename, ext),
      mime,
      bytes: Number.isInteger(row.bytes) && /** @type {number} */ (row.bytes) >= 0 ? /** @type {number} */ (row.bytes) : 0,
      width: dim(row.width),
      height: dim(row.height),
      createdAt: typeof row.createdAt === 'string' && row.createdAt ? row.createdAt : new Date(0).toISOString(),
    };
    const createdBy = typeof row.createdBy === 'string' ? row.createdBy.trim().slice(0, 200) : '';
    if (createdBy) meta.createdBy = createdBy;
    // Upload deduplication pair (companion retries); meaningless unless both are valid.
    const uploadKey = typeof row.uploadKey === 'string' ? row.uploadKey : '';
    const uploadSha256 = typeof row.uploadSha256 === 'string' ? row.uploadSha256 : '';
    if (uploadKey && uploadKey.length <= 200 && /^[0-9a-f]{64}$/.test(uploadSha256)) {
      meta.uploadKey = uploadKey;
      meta.uploadSha256 = uploadSha256;
    }
    out.push(meta);
    if (out.length >= TODO_ATTACHMENTS_MAX_PER_TODO) break;
  }
  return out;
}

/**
 * @param {string} dataDir
 * @returns {string}
 */
export function todoAttachmentsRoot(dataDir) {
  return path.join(path.resolve(dataDir), 'todo-attachments');
}

/**
 * Directory of one todo's attachments, guarded against traversal.
 *
 * @param {string} dataDir
 * @param {string} todoId
 * @returns {string}
 */
export function todoAttachmentsDir(dataDir, todoId) {
  if (!isValidAttachmentTodoId(todoId)) throw attachmentError('Invalid todo id');
  const root = todoAttachmentsRoot(dataDir);
  const dir = path.resolve(root, todoId);
  if (path.dirname(dir) !== root) throw attachmentError('Invalid todo id');
  return dir;
}

/**
 * Absolute file path of an attachment. Only UUID names and known extensions are produced.
 *
 * @param {string} dataDir
 * @param {string} todoId
 * @param {{ id: string, mime: string }} meta
 * @returns {string}
 */
export function todoAttachmentFilePath(dataDir, todoId, meta) {
  if (!isValidAttachmentId(meta?.id)) throw attachmentError('Invalid attachment id');
  const format = TODO_ATTACHMENT_FORMATS[meta.mime];
  if (!format) throw attachmentError('Unsupported attachment format');
  const dir = todoAttachmentsDir(dataDir, todoId);
  const file = path.resolve(dir, `${meta.id.toLowerCase()}.${format.ext}`);
  if (path.dirname(file) !== dir) throw attachmentError('Invalid attachment path');
  return file;
}

/**
 * Decodes a base64 string (a `data:` URL prefix is accepted).
 *
 * @param {unknown} raw
 * @returns {Buffer}
 */
export function decodeAttachmentBase64(raw) {
  let text = typeof raw === 'string' ? raw.trim() : '';
  if (text.startsWith('data:') && text.includes(',')) text = text.slice(text.indexOf(',') + 1);
  text = text.replace(/\s+/g, '');
  if (!text || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) throw attachmentError('Invalid base64 image data');
  // Reject before decoding: 4 base64 chars carry 3 bytes.
  if (Math.floor((text.length * 3) / 4) > TODO_ATTACHMENT_MAX_BYTES + 3) {
    throw attachmentError(`Image too large (max ${TODO_ATTACHMENT_MAX_BYTES / 1024 / 1024} MB)`, 'VALIDATION', 413);
  }
  return Buffer.from(text, 'base64');
}

/**
 * Validates and processes one image: magic-byte sniff, size limit, EXIF rotation, and a
 * downscale only when the longest edge exceeds the maximum. The original format is kept
 * so UI screenshots stay pixel-exact.
 *
 * @param {Buffer} buf
 * @param {{ loadSharpImpl?: () => Promise<any> }} [options]
 * @returns {Promise<{ data: Buffer, mime: string, width: number|null, height: number|null }>}
 */
export async function processAttachmentImage(buf, options = {}) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) throw attachmentError('Empty image');
  if (buf.length > TODO_ATTACHMENT_MAX_BYTES) {
    throw attachmentError(`Image too large (max ${TODO_ATTACHMENT_MAX_BYTES / 1024 / 1024} MB)`, 'VALIDATION', 413);
  }
  const mime = sniffImageMime(buf);
  if (!mime) throw attachmentError('Unsupported image format (png, jpeg, webp only)', 'VALIDATION', 415);
  const sharp = await (options.loadSharpImpl || loadSharp)();
  if (!sharp) throw attachmentError('Image processing is unavailable on this platform', 'UNAVAILABLE', 503);
  try {
    const image = sharp(buf, { failOnError: true, limitInputPixels: TODO_ATTACHMENT_MAX_INPUT_PIXELS });
    const meta = await image.metadata();
    // EXIF orientations 5..8 swap the visible width and height.
    const swap = Number(meta.orientation) >= 5;
    const width = swap ? meta.height : meta.width;
    const height = swap ? meta.width : meta.height;
    const oriented = Number(meta.orientation) > 1;
    const oversized = Math.max(Number(width) || 0, Number(height) || 0) > TODO_ATTACHMENT_MAX_DIMENSION_PX;
    if (!oriented && !oversized) {
      return { data: buf, mime, width: width || null, height: height || null };
    }
    let pipeline = sharp(buf, { failOnError: true, limitInputPixels: TODO_ATTACHMENT_MAX_INPUT_PIXELS }).rotate();
    if (oversized) {
      pipeline = pipeline.resize({
        width: TODO_ATTACHMENT_MAX_DIMENSION_PX,
        height: TODO_ATTACHMENT_MAX_DIMENSION_PX,
        fit: 'inside',
        withoutEnlargement: true,
      });
    }
    pipeline = pipeline.toFormat(TODO_ATTACHMENT_FORMATS[mime].sharpFormat);
    const result = await pipeline.toBuffer({ resolveWithObject: true });
    return { data: result.data, mime, width: result.info?.width || null, height: result.info?.height || null };
  } catch {
    throw attachmentError('Failed to process image');
  }
}

/**
 * Processes and writes one attachment file. The caller adds the returned metadata to the
 * todo and removes the file again when that write fails.
 *
 * @param {string} dataDir
 * @param {string} todoId
 * @param {{ buffer: Buffer, filename?: string, createdBy?: string }} input
 * @param {{ loadSharpImpl?: () => Promise<any>, now?: () => Date }} [options]
 * @returns {Promise<{ meta: TodoAttachmentMeta, filePath: string }>}
 */
export async function writeTodoAttachmentFile(dataDir, todoId, input, options = {}) {
  const dir = todoAttachmentsDir(dataDir, todoId);
  const processed = await processAttachmentImage(input.buffer, options);
  const id = randomUUID();
  const ext = TODO_ATTACHMENT_FORMATS[processed.mime].ext;
  /** @type {TodoAttachmentMeta} */
  const meta = {
    id,
    filename: sanitizeAttachmentFilename(input.filename, ext),
    mime: processed.mime,
    bytes: processed.data.length,
    width: processed.width,
    height: processed.height,
    createdAt: (options.now ? options.now() : new Date()).toISOString(),
  };
  const createdBy = String(input.createdBy || '').trim().slice(0, 200);
  if (createdBy) meta.createdBy = createdBy;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = todoAttachmentFilePath(dataDir, todoId, meta);
  fs.writeFileSync(filePath, processed.data, { mode: 0o600, flag: 'wx' });
  return { meta, filePath };
}

/**
 * Removes one attachment file (missing files are ignored).
 *
 * @param {string} dataDir
 * @param {string} todoId
 * @param {{ id: string, mime: string }} meta
 */
export function removeTodoAttachmentFile(dataDir, todoId, meta) {
  try {
    fs.rmSync(todoAttachmentFilePath(dataDir, todoId, meta), { force: true });
  } catch {
    // Invalid metadata never maps to a path; nothing to remove.
  }
}

/**
 * Removes the attachment directories of deleted todos. Invalid ids are skipped.
 *
 * @param {string} dataDir
 * @param {Iterable<string>} todoIds
 * @returns {number} directories removed
 */
export function removeTodoAttachmentDirs(dataDir, todoIds) {
  let removed = 0;
  for (const todoId of todoIds || []) {
    if (!isValidAttachmentTodoId(todoId)) continue;
    try {
      const dir = todoAttachmentsDir(dataDir, todoId);
      if (!fs.existsSync(dir)) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Best effort: a leftover directory is harmless and never referenced again.
    }
  }
  return removed;
}

/**
 * URL of an attachment for the REST API (relative to the Cretli origin).
 *
 * @param {string} todoId
 * @param {string} attachmentId
 * @returns {string}
 */
export function todoAttachmentUrl(todoId, attachmentId) {
  return `/api/todos/${encodeURIComponent(todoId)}/attachments/${encodeURIComponent(attachmentId)}`;
}

/**
 * Metadata plus the derived absolute path and URL (never file bytes). Used by MCP and prompts.
 *
 * @param {string} dataDir
 * @param {{ id: string, attachments?: unknown }} todo
 * @returns {Array<TodoAttachmentMeta & { path: string, url: string }>}
 */
export function describeTodoAttachments(dataDir, todo) {
  if (!todo || !isValidAttachmentTodoId(todo.id)) return [];
  return normalizeTodoAttachments(todo.attachments).map((meta) => ({
    ...meta,
    path: todoAttachmentFilePath(dataDir, todo.id, meta),
    url: todoAttachmentUrl(todo.id, meta.id),
  }));
}
