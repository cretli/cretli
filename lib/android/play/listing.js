/**
 * Store listing (texts and graphics) through the Android Publisher edits API. Reading uses an edit that
 * is deleted again; a change is planned from the current listing, shown on an approval card and applied
 * only when both the local files and the listing on Play still match what the card showed.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { validateVersion } from './build.js';
import { fail } from './vault.js';

const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/';
const UPLOAD = 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/';
const MB = 1024 * 1024;

export const LISTING_TEXT_LIMITS = Object.freeze({ title: 30, shortDescription: 80, fullDescription: 4000 });

/** Play limits per graphic type: how many files the listing takes, their size and dimensions. */
export const LISTING_IMAGE_TYPES = Object.freeze({
  phoneScreenshots: { min: 2, max: 8, maxBytes: 8 * MB, minSide: 320, maxSide: 3840 },
  sevenInchScreenshots: { min: 1, max: 8, maxBytes: 8 * MB, minSide: 320, maxSide: 3840 },
  tenInchScreenshots: { min: 1, max: 8, maxBytes: 8 * MB, minSide: 320, maxSide: 7680 },
  featureGraphic: { min: 1, max: 1, maxBytes: 15 * MB, width: 1024, height: 500 },
  icon: { min: 1, max: 1, maxBytes: MB, width: 512, height: 512 },
});

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** @returns {{ mime: string, width: number, height: number } | null} from the PNG header or the JPEG frame marker. */
function imageInfo(bytes) {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mime: 'image/png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  for (let at = 2; at + 9 <= bytes.length;) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1];
    if (marker === 0xff) { at++; continue; }
    // SOF0..SOF15 carry the size; C4 (tables), C8 (reserved) and CC (arithmetic) do not.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { mime: 'image/jpeg', width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
    }
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  return null;
}

function readImage(file, type) {
  const limits = /** @type {Record<string, number>} */ (LISTING_IMAGE_TYPES[/** @type {keyof typeof LISTING_IMAGE_TYPES} */ (type)]);
  const name = path.basename(file);
  const reject = (code) => Object.assign(fail(code), { detail: name });
  let bytes;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > limits.maxBytes) throw reject('listing-image-too-large');
    bytes = fs.readFileSync(file);
  } catch (error) { throw error?.code === 'listing-image-too-large' ? error : reject('listing-image-unreadable'); }
  const info = imageInfo(bytes);
  if (!info) throw reject('listing-image-not-png-or-jpeg');
  const fits = limits.width
    ? info.width === limits.width && info.height === limits.height
    : Math.min(info.width, info.height) >= limits.minSide && Math.max(info.width, info.height) <= limits.maxSide;
  if (!fits) throw reject('listing-image-wrong-size');
  return { bytes, ...info, name, sha256: sha256(bytes) };
}

function requirePackage(packageName) {
  validateVersion({ packageName, versionCode: 1, versionName: 'listing' });
  return String(packageName);
}

function requireLanguage(language) {
  if (typeof language !== 'string' || !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(language)) throw fail('invalid-listing-language');
  return language;
}

/** Opens an edit of our own; the caller commits or deletes it. */
async function openEdit(service, scope, packageName) {
  const root = API + encodeURIComponent(packageName) + '/edits';
  const edit = await service.request(scope, root, 'POST', {});
  if (!/^[\w-]+$/.test(edit.id)) throw fail('invalid-google-edit', 502);
  return { id: edit.id, base: root + '/' + edit.id };
}

/** Texts of every language, plus the graphics of `language` for the requested types. */
async function snapshot(service, scope, base, language, types) {
  const listings = ((await service.request(scope, base + '/listings')).listings || []).map((item) => ({
    language: String(item.language || ''), title: String(item.title || ''), shortDescription: String(item.shortDescription || ''),
    fullDescription: String(item.fullDescription || ''), video: String(item.video || ''),
  }));
  const images = {};
  // Play refuses the image list of a language that has no listing yet.
  if (language && listings.some((item) => item.language === language)) {
    for (const type of types) {
      const list = (await service.request(scope, `${base}/listings/${language}/${type}`)).images || [];
      images[type] = list.map((image) => String(image.sha256 || image.id || ''));
    }
  }
  return { listings, images };
}

/**
 * @param {import('./service.js').PlayService} service
 * @param {string} scope
 * @param {{ packageName: string, language?: string }} input
 */
export async function readListing(service, scope, { packageName, language }) {
  requirePackage(packageName);
  if (language) requireLanguage(language);
  return service.exclusive(scope, async () => {
    const edit = await openEdit(service, scope, packageName);
    try {
      const state = await snapshot(service, scope, edit.base, language, Object.keys(LISTING_IMAGE_TYPES));
      return { packageName, listings: state.listings, ...(language ? { language, images: state.images } : {}) };
    } finally { await service.request(scope, edit.base, 'DELETE'); }
  });
}

/** Identity of the parts of the listing a change replaces, as the card showed them. */
function stateOf(state, language) {
  return sha256(JSON.stringify([state.listings.find((item) => item.language === language) || null, state.images]));
}

/**
 * Validates one change against the files and the current listing.
 * @param {import('./service.js').PlayService} service
 * @param {string} scope
 * @param {{ packageName: string, language: string, texts?: Record<string, string | undefined>, images?: Record<string, string[]> }} input
 *   `images` holds absolute file paths per graphic type; each listed type is replaced as a whole, in this order.
 */
export async function planListing(service, scope, { packageName, language, texts = {}, images = {} }) {
  requirePackage(packageName);
  requireLanguage(language);
  const fields = {};
  for (const [field, value] of Object.entries(texts)) {
    if (value === undefined) continue;
    if (!Object.hasOwn(LISTING_TEXT_LIMITS, field)) throw fail('invalid-listing-field');
    const limit = LISTING_TEXT_LIMITS[/** @type {keyof typeof LISTING_TEXT_LIMITS} */ (field)];
    if (typeof value !== 'string' || !value.trim() || [...value].length > limit) throw Object.assign(fail('listing-text-invalid'), { detail: `${field}: 1-${limit}` });
    fields[field] = value;
  }
  const files = [];
  for (const [type, list] of Object.entries(images)) {
    if (!Object.hasOwn(LISTING_IMAGE_TYPES, type)) throw fail('invalid-listing-image-type');
    const limits = LISTING_IMAGE_TYPES[/** @type {keyof typeof LISTING_IMAGE_TYPES} */ (type)];
    if (!Array.isArray(list) || list.length < limits.min || list.length > limits.max) throw Object.assign(fail('listing-image-count'), { detail: `${type}: ${limits.min}-${limits.max}` });
    const read = list.map((file) => {
      const { bytes: _bytes, ...image } = readImage(file, type);
      return { ...image, path: file };
    });
    files.push({ type, files: read });
  }
  if (!files.length && !Object.keys(fields).length) throw fail('listing-nothing-to-change');

  const types = files.map((item) => item.type);
  const current = await service.exclusive(scope, async () => {
    const edit = await openEdit(service, scope, packageName);
    try { return await snapshot(service, scope, edit.base, language, types); }
    finally { await service.request(scope, edit.base, 'DELETE'); }
  });
  const existing = current.listings.find((item) => item.language === language);
  if (!existing && Object.keys(LISTING_TEXT_LIMITS).some((field) => !fields[field])) throw fail('listing-new-language-needs-all-texts');
  return {
    packageName, language, fields, files,
    newLanguage: !existing,
    replaces: Object.fromEntries(types.map((type) => [type, current.images[type]?.length || 0])),
    state: stateOf(current, language),
  };
}

/**
 * Applies an approved plan in one edit and sends it for review. Nothing changes on Play unless the
 * final commit succeeds; a change already in review is never cancelled.
 * @param {import('./service.js').PlayService} service
 * @param {string} scope
 * @param {Awaited<ReturnType<typeof planListing>>} plan
 */
export async function applyListing(service, scope, { packageName, language, fields, files, newLanguage, state }) {
  const uploads = files.map(({ type, files: list }) => ({
    type,
    images: list.map((approved) => {
      const image = readImage(approved.path, type);
      if (image.sha256 !== approved.sha256) throw fail('listing-file-changed-since-approval', 409);
      return image;
    }),
  }));
  return service.exclusive(scope, async () => {
    const edit = await openEdit(service, scope, packageName);
    let committing = false;
    try {
      const current = await snapshot(service, scope, edit.base, language, files.map((item) => item.type));
      if (stateOf(current, language) !== state) throw fail('listing-changed-since-approval', 409);
      const listing = `${edit.base}/listings/${language}`;
      if (Object.keys(fields).length) await service.request(scope, listing, newLanguage ? 'PUT' : 'PATCH', { language, ...fields });
      for (const { type, images } of uploads) {
        await service.request(scope, `${listing}/${type}`, 'DELETE');
        const target = `${UPLOAD}${encodeURIComponent(packageName)}/edits/${edit.id}/listings/${language}/${type}?uploadType=media`;
        for (const image of images) {
          const uploaded = (await service.request(scope, target, 'POST', image.bytes, image.mime)).image;
          if (uploaded?.sha256 && uploaded.sha256.toLowerCase() !== image.sha256) throw fail('uploaded-image-mismatch', 502);
        }
      }
      await service.request(scope, edit.base + ':validate', 'POST');
      committing = true;
      await service.request(scope, edit.base + ':commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW', 'POST');
      return { state: 'submitted', packageName, language, texts: Object.keys(fields), images: Object.fromEntries(uploads.map((item) => [item.type, item.images.length])) };
    } catch (error) {
      // Only our own uncommitted edit is removed; the listing stays as it was.
      if (!committing) await service.request(scope, edit.base, 'DELETE').catch(() => {});
      if (committing && /FAILED_PRECONDITION/.test(String(error?.detail || ''))) throw fail('changes-already-in-review', 409);
      throw error;
    }
  });
}
