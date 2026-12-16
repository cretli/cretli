/**
 * Revision-based ETag helpers for read routes that stay HTTP requests while the
 * live state itself arrives over the existing WebSocket list channel.
 *
 * The ETag is derived from a small revision key (store revision, query, scope),
 * never from the serialized body, so an unchanged resource can be answered with
 * `304 Not Modified` before the payload is loaded or stringified.
 */

import { createHash } from 'node:crypto';

/**
 * Weak ETag for a revision key. The key parts are joined with a separator that
 * cannot appear in ids or numbers, then hashed so the header stays short and
 * never leaks the raw key (paths, workspace folders).
 *
 * @param {string} prefix short resource tag, e.g. `chats`
 * @param {Array<string | number | boolean | null | undefined>} parts
 * @returns {string}
 */
export function revisionEtag(prefix, parts) {
  const key = parts.map((part) => (part === null || part === undefined ? '' : String(part))).join('\u0001');
  const hash = createHash('sha1').update(key).digest('base64url').slice(0, 22);
  return `W/"${prefix}-${hash}"`;
}

/**
 * True when one of the validators in `If-None-Match` matches `etag`. Weak
 * comparison (RFC 9110 §8.8.3.2): the `W/` prefix is ignored on both sides.
 *
 * @param {string | string[] | undefined} header
 * @param {string} etag
 * @returns {boolean}
 */
export function ifNoneMatchHits(header, etag) {
  if (!etag) return false;
  const raw = Array.isArray(header) ? header.join(',') : String(header || '');
  if (!raw.trim()) return false;
  const opaque = etag.replace(/^W\//, '');
  for (const token of raw.split(',')) {
    const value = token.trim();
    if (!value) continue;
    if (value === '*') return true;
    if (value.replace(/^W\//, '') === opaque) return true;
  }
  return false;
}

/**
 * Stamp the validator headers and answer `304` when the client already holds
 * this revision. Returns true when the response has been ended.
 *
 * Minimal response doubles used by tests and embedded callers only implement
 * `json()`; they never get a 304, the caller falls through to its normal body.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {string} etag
 * @returns {boolean}
 */
export function sendNotModifiedIfFresh(req, res, etag) {
  if (!etag || typeof res?.set !== 'function' || typeof res?.status !== 'function') return false;
  res.set('ETag', etag);
  // `no-cache` = the browser may store it but must revalidate on every use.
  res.set('Cache-Control', 'no-cache, private');
  if (!ifNoneMatchHits(req?.headers?.['if-none-match'], etag)) return false;
  res.status(304).end();
  return true;
}
