/**
 * Image icons for workspaces. The workspace `icon` field holds either a short emoji or a
 * token `img:<hash>.<ext>` naming a content-addressed file in `<dataDir>/workspace-icons/`.
 * Uploads are sniffed by magic bytes (png, jpeg, webp only; never SVG) and downscaled to a
 * small square-ish image, so the token is stable for identical input.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadSharp } from './load-sharp.js';
import { attachmentError, sniffImageMime } from './todo-attachments.js';

/** Largest accepted upload; the stored file is much smaller after the downscale. */
export const WORKSPACE_ICON_MAX_BYTES = 4 * 1024 * 1024;
/** Longest edge of the stored icon. */
export const WORKSPACE_ICON_MAX_DIMENSION_PX = 256;
/** Upper bound for a stored file when sharp is unavailable and the bytes are kept as-is. */
const WORKSPACE_ICON_RAW_FALLBACK_MAX_BYTES = 512 * 1024;

const TOKEN_RE = /^img:([a-f0-9]{24}\.(?:png|jpg|webp))$/;
const FILE_RE = /^[a-f0-9]{24}\.(?:png|jpg|webp)$/;
const EXT_BY_MIME = Object.freeze({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' });
const MIME_BY_EXT = Object.freeze({ png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' });

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isWorkspaceImageIcon(value) {
  return typeof value === 'string' && TOKEN_RE.test(value.trim());
}

/**
 * @param {unknown} name
 * @returns {boolean}
 */
export function isValidWorkspaceIconFileName(name) {
  return typeof name === 'string' && FILE_RE.test(name);
}

/**
 * @param {string} dataDir
 * @returns {string}
 */
export function workspaceIconsDir(dataDir) {
  return path.join(dataDir, 'workspace-icons');
}

/**
 * @param {string} dataDir
 * @param {string} fileName validated with isValidWorkspaceIconFileName
 * @returns {{ filePath: string, mime: string }}
 */
export function workspaceIconFile(dataDir, fileName) {
  if (!isValidWorkspaceIconFileName(fileName)) throw attachmentError('Invalid icon name');
  const ext = /** @type {keyof typeof MIME_BY_EXT} */ (fileName.slice(fileName.lastIndexOf('.') + 1));
  return { filePath: path.join(workspaceIconsDir(dataDir), fileName), mime: MIME_BY_EXT[ext] };
}

/**
 * Validates, downscales and stores one icon image.
 *
 * @param {string} dataDir
 * @param {Buffer} buf
 * @param {{ loadSharpImpl?: () => Promise<any> }} [options]
 * @returns {Promise<{ icon: string, fileName: string, mime: string, bytes: number }>}
 */
export async function saveWorkspaceIcon(dataDir, buf, options = {}) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) throw attachmentError('Empty image');
  if (buf.length > WORKSPACE_ICON_MAX_BYTES) {
    throw attachmentError(`Image too large (max ${WORKSPACE_ICON_MAX_BYTES / 1024 / 1024} MB)`, 'VALIDATION', 413);
  }
  const sourceMime = sniffImageMime(buf);
  if (!sourceMime) throw attachmentError('Unsupported image format (png, jpeg, webp only)', 'VALIDATION', 415);

  /** @type {Buffer} */
  let data;
  /** @type {string} */
  let mime;
  const sharp = await (options.loadSharpImpl || loadSharp)();
  if (sharp) {
    try {
      // PNG keeps transparency, which launcher-style icons rely on.
      data = await sharp(buf, { failOnError: true, limitInputPixels: 64 * 1024 * 1024 })
        .rotate()
        .resize(WORKSPACE_ICON_MAX_DIMENSION_PX, WORKSPACE_ICON_MAX_DIMENSION_PX, { fit: 'inside', withoutEnlargement: true })
        .png({ compressionLevel: 9 })
        .toBuffer();
      mime = 'image/png';
    } catch {
      throw attachmentError('Could not decode the image', 'VALIDATION', 415);
    }
  } else {
    if (buf.length > WORKSPACE_ICON_RAW_FALLBACK_MAX_BYTES) {
      throw attachmentError('Image processing is unavailable; upload an icon under 512 KB', 'VALIDATION', 413);
    }
    data = buf;
    mime = sourceMime;
  }

  const ext = EXT_BY_MIME[/** @type {keyof typeof EXT_BY_MIME} */ (mime)];
  const hash = crypto.createHash('sha256').update(data).digest('hex').slice(0, 24);
  const fileName = `${hash}.${ext}`;
  const dir = workspaceIconsDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, fileName);
  if (!fs.existsSync(filePath)) {
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, filePath);
  }
  return { icon: `img:${fileName}`, fileName, mime, bytes: data.length };
}
