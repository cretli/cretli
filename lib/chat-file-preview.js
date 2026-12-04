import { realpathSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { isPathInsideBase } from './files-list.js';

/**
 * Resolves a chat-scoped file path (following symlinks) and enforces workspace confinement.
 * External reads require an explicit boolean opt-in (`allowOutsideWorkspace === true`).
 *
 * @param {string} basePath
 * @param {string} filePath
 * @param {{ allowOutsideWorkspace?: boolean }} [options]
 */
export function resolveChatFileTarget(basePath, filePath, { allowOutsideWorkspace = false } = {}) {
  let base;
  let resolved;
  try {
    base = realpathSync(basePath);
    resolved = realpathSync(path.resolve(base, filePath));
  } catch {
    return { status: 404, error: 'files.fileNotFound' };
  }
  const insideWorkspace = isPathInsideBase(base, resolved);
  if (!insideWorkspace && allowOutsideWorkspace !== true) return { status: 400, error: 'files.outsideWorkspace' };
  const stat = statSync(resolved);
  if (!stat.isFile()) return { status: 404, error: 'files.fileNotFound' };
  const displayPath = (insideWorkspace ? path.relative(base, resolved) : resolved).replace(/\\/g, '/');
  return { status: 200, resolved, path: displayPath, size: stat.size };
}

/**
 * Resolve symlinks before checking scope; external reads require an explicit opt-in.
 * When `mediaTypes` is provided, recognized media/PDF files return preview metadata
 * instead of attempting a UTF-8 text read.
 *
 * @param {string} basePath
 * @param {string} filePath
 * @param {{ allowOutsideWorkspace?: boolean, mediaTypes?: Map<string, string> }} [options]
 */
export function readChatFilePreview(basePath, filePath, { allowOutsideWorkspace = false, mediaTypes = null } = {}) {
  const target = resolveChatFileTarget(basePath, filePath, { allowOutsideWorkspace });
  if (target.error) return target;
  if (mediaTypes instanceof Map) {
    const ext = path.extname(target.resolved).slice(1).toLowerCase();
    const mimeType = mediaTypes.get(ext);
    if (mimeType) {
      const mediaType = mimeType === 'application/pdf' ? 'pdf' : mimeType.split('/')[0];
      return { status: 200, path: target.path, mediaType, mimeType };
    }
  }
  if (target.size > 1024 * 1024) return { status: 413, error: 'files.tooLargeForPreview' };
  const content = readFileSync(target.resolved, 'utf8');
  if (content.includes('\0')) return { status: 400, error: 'files.readError' };
  return { status: 200, path: target.path, content };
}
