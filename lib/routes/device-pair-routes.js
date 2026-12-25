/**
 * Owner-only endpoint that mints QR pairing payloads for onboarding a new phone.
 *
 *   POST /api/auth/device-pair  -> { ok, origin, caFingerprint, code, expiresAt, ttlMs, qrPayload }
 *
 * Companion device tokens, widget tokens, MCP integration tokens, agent login
 * sessions, browser preview sessions, and agent-driven Browser pages are denied.
 */

import { getHumanIdentity, getSessionIdFromRequest, isAgentSessionRequest } from '../auth.js';
import { createDevicePairCode, formatDevicePairQrPayload } from '../device-pair-codes.js';
import { isBrowserAgentPageRequest } from '../local-login.js';
import {
  getActiveTlsCertificate,
  resolveCanonicalHttpsOriginForCertificate,
  selectPinnedCaFromChain,
} from './tls-settings-routes.js';

const MINT_RATE_LIMIT_WINDOW_MS = 60_000;
const MINT_RATE_LIMIT_MAX = 10;
const MAX_WINDOW_KEYS = 2000;

/** @type {Map<string, { start: number, count: number }>} */
const windows = new Map();

/**
 * Drop expired windows; if still full, evict the oldest entries (Map keeps insertion order).
 * @param {number} now
 * @param {number} windowMs
 */
function pruneWindows(now, windowMs) {
  for (const [key, entry] of windows) {
    if (now - entry.start >= windowMs) windows.delete(key);
  }
  for (const key of windows.keys()) {
    if (windows.size < MAX_WINDOW_KEYS) break;
    windows.delete(key);
  }
}

/**
 * @param {string} key
 * @param {number} limit
 * @param {number} windowMs
 * @param {number} now
 * @returns {boolean}
 */
function overLimit(key, limit, windowMs, now) {
  if (windows.size >= MAX_WINDOW_KEYS) pruneWindows(now, windowMs);
  const entry = windows.get(key);
  if (!entry || now - entry.start >= windowMs) {
    windows.set(key, { start: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > limit;
}

/**
 * Require an interactive human owner session (never bearer tokens, preview, or agent sessions).
 * @param {any} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
function requireHumanOwner(req, res, next) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.companionDevice || req.widgetAccess || req.mcpIntegration) {
    return res.status(403).json({ ok: false, code: 'owner-session-required', error: 'owner-session-required' });
  }
  if (isBrowserAgentPageRequest(req) || isAgentSessionRequest(req)) {
    return res.status(403).json({ ok: false, code: 'owner-session-required', error: 'owner-session-required' });
  }
  const sessionId = getSessionIdFromRequest(req) || '';
  if (!sessionId || !getHumanIdentity(sessionId)) {
    return res.status(403).json({ ok: false, code: 'owner-session-required', error: 'owner-session-required' });
  }
  return next();
}

/**
 * @param {import('express').Express} app
 * @param {{
 *   useHttps: boolean,
 *   getActiveCertificate?: () => string,
 *   now?: () => number,
 *   mintRateLimitMax?: number,
 *   mintRateLimitWindowMs?: number,
 * }} ctx
 */
export function registerDevicePairRoutes(app, ctx) {
  const getActiveCertificate = ctx.getActiveCertificate || (() => getActiveTlsCertificate(app));
  const nowFn = ctx.now || Date.now;
  const limitMax = ctx.mintRateLimitMax ?? MINT_RATE_LIMIT_MAX;
  const limitWindowMs = ctx.mintRateLimitWindowMs ?? MINT_RATE_LIMIT_WINDOW_MS;

  app.post('/api/auth/device-pair', requireHumanOwner, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const now = nowFn();
    const ip = String(req.socket?.remoteAddress || 'unknown');
    if (overLimit(`mint:${ip}`, limitMax, limitWindowMs, now)) {
      return res.status(429).json({ ok: false, code: 'rateLimited', error: 'rateLimited' });
    }
    const activePem = typeof getActiveCertificate === 'function' ? getActiveCertificate() : '';
    if (!ctx.useHttps || !activePem) {
      return res.status(409).json({ ok: false, code: 'httpsDisabled', error: 'httpsDisabled' });
    }
    const selected = selectPinnedCaFromChain(activePem);
    if (!selected) {
      return res.status(409).json({ ok: false, code: 'noCaInChain', error: 'noCaInChain' });
    }
    const resolved = resolveCanonicalHttpsOriginForCertificate(selected.leaf, req.headers?.host);
    if (!resolved.ok) {
      return res.status(409).json({ ok: false, code: 'hostNotInCertificate', error: 'hostNotInCertificate' });
    }
    let minted;
    try {
      minted = createDevicePairCode({ createdBy: 'owner', now });
    } catch (err) {
      if (/** @type {any} */ (err)?.code === 'tooManyCodes') {
        return res.status(429).json({ ok: false, code: 'tooManyCodes', error: 'tooManyCodes' });
      }
      return res.status(500).json({ ok: false, code: 'devicePairFailed', error: 'devicePairFailed' });
    }
    const qrPayload = formatDevicePairQrPayload({
      origin: resolved.origin,
      caFingerprint: selected.caFingerprint,
      code: minted.code,
    });
    return res.json({
      ok: true,
      origin: resolved.origin,
      caFingerprint: selected.caFingerprint,
      code: minted.code,
      expiresAt: minted.expiresAt,
      ttlMs: minted.ttlMs,
      qrPayload,
    });
  });
}

/** Test hook: clear in-memory mint rate-limit windows. */
export function __resetDevicePairRateLimitsForTest() {
  windows.clear();
}
