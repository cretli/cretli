/**
 * Screenshot storage for decision cards (e.g. UI previews or A/B design variants).
 *
 * Files live under `<dataDir>/decisions/screenshots/<decisionId>/<uuid>.<ext>`.
 * Reuses the image validation/processing pipeline from `lib/todo-attachments.js`
 * (magic-byte sniffing, 8 MB cap, 2560 px max dimension, UUID filenames only).
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  TODO_ATTACHMENT_FORMATS,
  attachmentError,
  decodeAttachmentBase64,
  isValidAttachmentId,
  processAttachmentImage,
  sanitizeAttachmentFilename,
} from '../todo-attachments.js';
import { readAttachmentSourcePath } from '../todo-attachments-service.js';
import { browserScreenshotDir } from '../browser/screenshot-file.js';

export const DECISION_SCREENSHOTS_MAX = 8;
const MAX_LABEL_LEN = 120;
const MAX_CAPTION_LEN = 300;

/** @param {string} dataDir */
export function decisionScreenshotsRoot(dataDir) {
  return path.join(path.resolve(dataDir), 'decisions', 'screenshots');
}

/**
 * Directory of one decision card's screenshots, guarded against path traversal.
 *
 * @param {string} dataDir
 * @param {string} decisionId
 */
export function decisionScreenshotsDir(dataDir, decisionId) {
  if (!isValidAttachmentId(decisionId)) throw attachmentError('Invalid decision id');
  const root = decisionScreenshotsRoot(dataDir);
  const dir = path.resolve(root, decisionId.toLowerCase());
  if (path.dirname(dir) !== root) throw attachmentError('Invalid decision id');
  return dir;
}

/**
 * Safe absolute file path of one screenshot. Only UUID names and known extensions are produced.
 *
 * @param {string} dataDir
 * @param {string} decisionId
 * @param {{ id: string, mime: string }} meta
 */
export function decisionScreenshotFilePath(dataDir, decisionId, meta) {
  if (!isValidAttachmentId(meta?.id)) throw attachmentError('Invalid screenshot id');
  const format = TODO_ATTACHMENT_FORMATS[meta.mime];
  if (!format) throw attachmentError('Unsupported screenshot format');
  const dir = decisionScreenshotsDir(dataDir, decisionId);
  const file = path.resolve(dir, `${meta.id.toLowerCase()}.${format.ext}`);
  if (path.dirname(file) !== dir) throw attachmentError('Invalid screenshot path');
  return file;
}

/**
 * Same-origin REST URL for a decision screenshot.
 *
 * @param {string} decisionId
 * @param {string} shotId
 */
export function decisionScreenshotUrl(decisionId, shotId) {
  return `/api/decisions/${encodeURIComponent(decisionId)}/screenshots/${encodeURIComponent(shotId)}`;
}

/** Removes a decision's screenshot directory (best-effort cleanup on failed/deduped create). */
export function removeDecisionScreenshotsDir(dataDir, decisionId) {
  if (!isValidAttachmentId(decisionId)) return;
  try {
    fs.rmSync(decisionScreenshotsDir(dataDir, decisionId), { recursive: true, force: true });
  } catch { /* Best-effort cleanup. */ }
}

/**
 * Validates, processes and persists screenshots for a new decision card, returning
 * evidence entries ready to store in `card.evidence[]`.
 *
 * @param {string} dataDir
 * @param {string} decisionId
 * @param {Array<Record<string, any>>} screenshots
 * @param {{ workspaceFolder?: string, chatId?: string, optionIds?: string[], loadSharpImpl?: () => Promise<any> }} [options]
 */
export async function saveDecisionScreenshots(dataDir, decisionId, screenshots, options = {}) {
  if (!Array.isArray(screenshots) || screenshots.length === 0) return [];
  if (screenshots.length > DECISION_SCREENSHOTS_MAX) {
    throw attachmentError(`A decision card accepts at most ${DECISION_SCREENSHOTS_MAX} screenshots`, 'VALIDATION', 422);
  }
  const allowedRoots = [
    options.workspaceFolder ? path.resolve(options.workspaceFolder) : '',
    path.join(path.resolve(dataDir), 'uploads'),
    path.join(path.resolve(dataDir), 'chat-media'),
    options.chatId ? browserScreenshotDir(options.chatId) : '',
  ].filter(Boolean);
  const validOptionIds = Array.isArray(options.optionIds) ? new Set(options.optionIds) : null;
  const dir = decisionScreenshotsDir(dataDir, decisionId);
  /** @type {Array<Record<string, any>>} */
  const evidence = [];
  try {
    for (let i = 0; i < screenshots.length; i += 1) {
      const entry = screenshots[i];
      if (!entry || typeof entry !== 'object') throw attachmentError(`screenshots[${i}] must be an object`);
      const hasPath = typeof entry.path === 'string' && entry.path.trim() !== '';
      const hasBase64 = typeof entry.base64 === 'string' && entry.base64.trim() !== '';
      if (hasPath === hasBase64) throw attachmentError(`screenshots[${i}] needs exactly one of path or base64`);
      const rawOptionId = String(entry.optionId ?? entry.option_id ?? '').trim();
      if (rawOptionId && validOptionIds && !validOptionIds.has(rawOptionId)) {
        throw attachmentError(`screenshots[${i}].option_id "${rawOptionId}" does not match any option`);
      }
      let buffer;
      let fallbackName = '';
      if (hasPath) {
        const read = readAttachmentSourcePath(entry.path, { allowedRoots });
        buffer = read.buffer;
        fallbackName = read.filename;
      } else {
        buffer = decodeAttachmentBase64(entry.base64);
      }
      const processed = await processAttachmentImage(buffer, { loadSharpImpl: options.loadSharpImpl });
      const id = randomUUID();
      const ext = TODO_ATTACHMENT_FORMATS[processed.mime].ext;
      const filename = sanitizeAttachmentFilename(entry.filename || fallbackName, ext);
      const label = String(entry.label ?? '').trim().slice(0, MAX_LABEL_LEN) || filename;
      const note = String(entry.caption ?? entry.note ?? '').trim().slice(0, MAX_CAPTION_LEN);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const filePath = decisionScreenshotFilePath(dataDir, decisionId, { id, mime: processed.mime });
      fs.writeFileSync(filePath, processed.data, { mode: 0o600, flag: 'wx' });
      evidence.push({
        kind: 'screenshot',
        id,
        label,
        ...(note ? { note } : {}),
        screenshotUrl: decisionScreenshotUrl(decisionId, id),
        mime: processed.mime,
        filename,
        bytes: processed.data.length,
        width: processed.width,
        height: processed.height,
        ...(rawOptionId ? { optionId: rawOptionId } : {}),
      });
    }
    return evidence;
  } catch (error) {
    removeDecisionScreenshotsDir(dataDir, decisionId);
    throw error;
  }
}

/**
 * Resolves a stored screenshot on a decision card for `GET /api/decisions/:id/screenshots/:shotId`.
 *
 * @param {string} dataDir
 * @param {Record<string, any>} card
 * @param {string} rawShotId
 */
export function resolveDecisionScreenshotFile(dataDir, card, rawShotId) {
  const shotId = String(rawShotId || '').toLowerCase();
  if (!isValidAttachmentId(shotId)) throw attachmentError('Invalid screenshot id');
  const entry = (Array.isArray(card?.evidence) ? card.evidence : []).find(
    (item) => item && typeof item === 'object' && item.kind === 'screenshot' && String(item.id || '').toLowerCase() === shotId,
  );
  if (!entry || !TODO_ATTACHMENT_FORMATS[entry.mime]) {
    throw attachmentError('Screenshot not found', 'NOT_FOUND', 404);
  }
  const filePath = decisionScreenshotFilePath(dataDir, card.id, { id: shotId, mime: entry.mime });
  if (!fs.existsSync(filePath)) throw attachmentError('Screenshot file is missing', 'NOT_FOUND', 404);
  const ext = TODO_ATTACHMENT_FORMATS[entry.mime].ext;
  return { filePath, mime: entry.mime, filename: sanitizeAttachmentFilename(entry.filename || entry.label, ext) };
}
