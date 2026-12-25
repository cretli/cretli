/**
 * REST API of the Cretli Android companion (floating bubble, screenshots, reports).
 *
 * Human-only (owner browser session, CSRF from requireAuth):
 *   POST   /api/companion/pairing-codes        mint a one-time pairing code (shown as a QR);
 *                                              { purpose: 'assistant', profileIds } for Crejt AI
 *   GET    /api/companion/devices              list paired devices
 *   PUT    /api/companion/devices/:id/accounts { profileIds } Claude accounts of a Crejt AI phone
 *   DELETE /api/companion/devices/:id          revoke a device
 *
 * Public with its own verification:
 *   POST   /api/companion/pair                 { code, name } -> { token, device }
 *
 * Device token (`Authorization: Bearer cmp1....`, see lib/companion/companion-paths.js):
 *   GET    /api/companion/me                   the device itself
 *   GET    /api/companion/workspaces           workspaces a report may target, with icon, colour and sites
 *   GET    /api/companion/icons/:file          one project image icon as { mime, base64 }
 *   POST   /api/companion/reports              { workspaceId, title?, text, status?, context? } -> todo
 *   POST   /api/companion/reports/:todoId/attachments  { base64, filename?, attachmentKey? } one image per request
 *   POST   /api/companion/context              current screen context heartbeat
 *   GET    /api/companion/status               own recent reports and their todo status
 *
 * Details: docs/companion.md.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getHumanIdentity, getSessionIdFromRequest } from '../auth.js';
import {
  assertCompanionDeviceActive,
  createCompanionPairingCode,
  findCompanionReport,
  COMPANION_PAIRING_TTL_MS,
  listCompanionDevices,
  listCompanionReports,
  pairCompanionDevice,
  recordCompanionReport,
  revokeCompanionDevice,
  setCompanionDeviceProfiles,
} from '../companion/companion-devices.js';
import { getCompanionContext, normalizeCompanionContextInput, setCompanionContext } from '../companion/companion-context.js';
import { buildWorkspacesListWithRouteKeys } from '../workspace-registry-service.js';
import { isValidWorkspaceIconFileName, workspaceIconFile } from '../workspace-icons.js';
import { loadSettings, resolveWorkspaceAlias } from '../persist/settings.js';
import { addTodo, getTodo } from '../persist/todos-store.js';
import { resolveTodoHomeFromSettings } from '../todo-home.js';
import { decodeAttachmentBase64 } from '../todo-attachments.js';
import { addTodoAttachments } from '../todo-attachments-service.js';
import { loadSharp } from '../load-sharp.js';
import { pickCompanionWinner, resolveCompanionContext } from '../companion/companion-resolve.js';
import { resolveClaudeProfileContextById } from '../claude/claude-profile.ts';
import { getProjectStore } from '../projects/service.js';
import { isWorkspaceModelV2 } from '../projects/workspace-model.js';

/** Same input bounds as Android screenshots (lib/android/adb.js), checked before any decode. */
export const COMPANION_IMAGE_MAX_SIDE = 8192;
export const COMPANION_IMAGE_MAX_PIXELS = 16_000_000;

const TITLE_MAX = 120;
const TEXT_MAX = 8000;
const REPORT_STATUSES = new Set(['idea', 'ready']);
/** Client-chosen key that makes an attachment upload safe to retry. */
const ATTACHMENT_KEY_PATTERN = /^[A-Za-z0-9_-]{8,120}$/;
/** Optional protocol features this server offers, reported by GET /api/companion/me. */
const COMPANION_FEATURES = Object.freeze(['attachment-key']);

/** Per-device rate limit for pairing attempts and reports (simple fixed window). */
const WINDOW_MS = 60 * 1000;
const PAIR_ATTEMPTS_PER_WINDOW = 10;
const REPORTS_PER_WINDOW = 30;

/** Bound on tracked limiter keys, so the public pairing endpoint cannot grow memory per client IP. */
const MAX_WINDOW_KEYS = 2000;

/** @type {Map<string, { start: number, count: number }>} */
const windows = new Map();

/** Drop expired windows; if still full, drop the oldest ones (Map keeps insertion order). */
function pruneWindows(now) {
  for (const [key, entry] of windows) {
    if (now - entry.start >= WINDOW_MS) windows.delete(key);
  }
  for (const key of windows.keys()) {
    if (windows.size < MAX_WINDOW_KEYS) break;
    windows.delete(key);
  }
}

/** @param {string} key @param {number} limit */
function overLimit(key, limit, now = Date.now()) {
  if (windows.size >= MAX_WINDOW_KEYS) pruneWindows(now);
  const entry = windows.get(key);
  if (!entry || now - entry.start >= WINDOW_MS) {
    windows.set(key, { start: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > limit;
}

/** HTTP status of the todo store / attachment error codes a phone can act on. */
const STORE_ERROR_STATUS = Object.freeze({ NOT_FOUND: 404, VALIDATION: 400, CONFLICT: 409, LIMIT: 422, NO_WORKSPACE: 400 });

const COMPANION_ERROR_MESSAGES = Object.freeze({
  INVALID_CODE: 'Invalid or expired pairing code',
  INVALID_TOKEN: 'Invalid device token',
  TOO_MANY_CODES: 'Too many pending pairing codes',
  DEVICE_LIMIT: 'Device limit reached',
  NOT_FOUND: 'Resource not found',
  VALIDATION: 'Invalid request',
  CONFLICT: 'Request conflicts with existing data',
  LIMIT: 'Request limit exceeded',
  NO_WORKSPACE: 'Workspace is required',
  'workspace-required': 'Workspace is required',
  'workspace-unknown': 'Unknown workspace',
  'image-too-large': 'Image exceeds size limit',
  'upload-key-conflict': 'Attachment key was already used with different content',
});

/** @param {import('express').Response} res @param {any} err */
function sendError(res, err) {
  const status = Number(err?.status) || STORE_ERROR_STATUS[/** @type {keyof typeof STORE_ERROR_STATUS} */ (err?.code)] || 500;
  const code = typeof err?.code === 'string' && /^[A-Za-z0-9_-]+$/.test(err.code) ? err.code : 'companion-failed';
  return res.status(status).json({ ok: false, code, error: status >= 500 ? 'Phone companion request failed' : (COMPANION_ERROR_MESSAGES[code] || 'Phone companion request failed') });
}

/** Owner browser session only: no widget, MCP, agent, preview or device bearer. */
function requireOwner(req, res, next) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.companionDevice || req.widgetAccess || req.mcpIntegration) {
    return res.status(403).json({ ok: false, code: 'owner-session-required' });
  }
  if (!getHumanIdentity(getSessionIdFromRequest(req) || '')) {
    return res.status(403).json({ ok: false, code: 'owner-session-required' });
  }
  return next();
}

/** Device token with the given scope. */
function requireDevice(scope) {
  return (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    const device = req.companionDevice;
    if (!device) return res.status(401).json({ ok: false, code: 'companion-token-required' });
    if (!device.scopes.includes(scope)) return res.status(403).json({ ok: false, code: 'companion-scope-missing' });
    return next();
  };
}

/** @param {Record<string, any>} entry */
function workspaceLabel(entry) {
  if (typeof entry.label === 'string' && entry.label.trim()) return entry.label.trim();
  return path.basename(String(entry.workspaceFile || entry.id || '')).replace(/\.code-workspace$/, '') || String(entry.id || '');
}

/** A folder named like a site ("fade.example.com") holds that site. */
const SITE_FOLDER_PATTERN = /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/;

/**
 * Sites each workspace works on, by its folder names. A folder shared by several workspaces
 * belongs to the one with the fewest folders; a tie belongs to nobody.
 * @param {Array<Record<string, any>>} list client workspace rows
 * @returns {Map<string, string[]>} sites by workspace id
 */
export function workspaceSites(list) {
  /** @type {Map<string, { id: string, size: number, tied: boolean }>} */
  const owners = new Map();
  for (const entry of list) {
    const folders = (entry.folders || []).filter((folder) => folder.enabled !== false);
    for (const folder of folders) {
      const site = path.posix.basename(String(folder.resolvedPath || folder.path || '')).toLowerCase();
      if (!SITE_FOLDER_PATTERN.test(site)) continue;
      const owner = owners.get(site);
      if (owner?.id === entry.id) continue;
      if (!owner || folders.length < owner.size) owners.set(site, { id: entry.id, size: folders.length, tied: false });
      else if (folders.length === owner.size) owner.tied = true;
    }
  }
  const sites = new Map();
  for (const [site, owner] of owners) {
    if (!owner.tied) sites.set(owner.id, [...(sites.get(owner.id) || []), site]);
  }
  return sites;
}

/**
 * @param {string} workspaceId
 * @param {(input: { workspaceId: string }) => { ok: boolean, workspaceId?: string, homeFolder?: string }} resolveTodoHome
 */
function resolveHome(workspaceId, resolveTodoHome) {
  const id = String(workspaceId || '').trim();
  if (!id) throw Object.assign(new Error('workspaceId is required'), { code: 'workspace-required', status: 400 });
  const result = resolveTodoHome({ workspaceId: id });
  if (!result.ok || !result.homeFolder) {
    throw Object.assign(new Error('Unknown workspace'), { code: 'workspace-unknown', status: 400 });
  }
  return { workspaceId: result.workspaceId || id, homeFolder: path.resolve(result.homeFolder) };
}

/** @param {unknown} raw @param {number} max */
function cleanText(raw, max) {
  // Stripping control characters is the point of this pattern.
  // eslint-disable-next-line no-control-regex
  return String(raw ?? '').replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
}

/**
 * Todo body for a report: the dictated/typed text, then the screen it was made on.
 *
 * @param {string} text
 * @param {ReturnType<typeof normalizeCompanionContextInput>} context
 * @param {string} deviceName
 */
export function buildCompanionReportBody(text, context, deviceName, match = null) {
  const lines = [text || '(no description)', '', '---', `Reported from the Cretli Android app (${deviceName}).`];
  if (match?.projectName) lines.push(`Project: ${match.projectName} (matched by ${match.match} \`${match.pattern}\`)`);
  if (match?.screenNote) lines.push(`Screen hint: ${match.screenNote}`);
  if (context.packageName) lines.push(`App: ${context.packageName}`);
  if (context.url) lines.push(`URL: ${context.url}`);
  if (context.screen) lines.push(`Screen: ${context.screen}`);
  if (context.title) lines.push(`Window title: ${context.title}`);
  return lines.join('\n');
}

/**
 * Reject an image whose header declares more than the Android screenshot bounds.
 * Reads only the header (sharp metadata), so an oversized image is never decoded.
 *
 * @param {Buffer} buffer
 * @param {() => Promise<any>} loadSharpImpl
 */
export async function assertCompanionImageBounds(buffer, loadSharpImpl) {
  const sharp = await loadSharpImpl();
  if (!sharp) throw Object.assign(new Error('Image processing is unavailable'), { code: 'image-processing-unavailable', status: 503 });
  let meta;
  try {
    meta = await sharp(buffer, { failOn: 'error' }).metadata();
  } catch {
    throw Object.assign(new Error('Unreadable image'), { code: 'VALIDATION', status: 400 });
  }
  const width = Number(meta?.width) || 0;
  const height = Number(meta?.height) || 0;
  if (!width || !height) throw Object.assign(new Error('Unreadable image'), { code: 'VALIDATION', status: 400 });
  if (width > COMPANION_IMAGE_MAX_SIDE || height > COMPANION_IMAGE_MAX_SIDE || width * height > COMPANION_IMAGE_MAX_PIXELS) {
    throw Object.assign(new Error(`Image too large (max ${COMPANION_IMAGE_MAX_SIDE} px per side, ${COMPANION_IMAGE_MAX_PIXELS} pixels)`), { code: 'image-too-large', status: 413 });
  }
}

/** First line of the text, shortened, when the device sends no title. */
function deriveTitle(rawTitle, text) {
  const title = cleanText(rawTitle, TITLE_MAX).replace(/\s+/g, ' ');
  if (title) return title;
  const firstLine = (text.split('\n').find((line) => line.trim()) || '').trim().replace(/\s+/g, ' ');
  if (!firstLine) return 'Phone report';
  return firstLine.length > TITLE_MAX ? `${firstLine.slice(0, TITLE_MAX - 1)}…` : firstLine;
}

/**
 * Claude accounts a phone may use; an empty string is the login of this computer. Throws for an
 * account that does not exist or is not a Claude one.
 * @param {unknown} ids
 * @returns {string[] | null} null for a malformed list
 */
function checkedClaudeAccounts(ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 20 || !ids.every((id) => typeof id === 'string')) return null;
  const accounts = ids.map((id) => {
    const account = resolveClaudeProfileContextById(id);
    return account.legacy ? { id: '', valid: !id } : { id: account.profileId, valid: account.profileId === id };
  });
  return accounts.every((account) => account.valid) ? [...new Set(accounts.map((account) => account.id))] : null;
}

/**
 * @param {import('express').Express} app
 * @param {{
 *   dataDir: string,
 *   readSettings?: () => Record<string, any>,
 *   resolveTodoHome?: (input: { workspaceId: string }) => { ok: boolean, workspaceId?: string, homeFolder?: string },
 *   loadSharpImpl?: () => Promise<any>,
 *   listProjects?: () => any[],
 * }} ctx
 */
export function registerCompanionRoutes(app, ctx) {
  const readSettings = ctx.readSettings || loadSettings;
  const loadSharpImpl = ctx.loadSharpImpl || loadSharp;
  const listProjects = ctx.listProjects || (() => getProjectStore(ctx.dataDir).list());
  const resolveTodoHome = ctx.resolveTodoHome || ((input) => resolveTodoHomeFromSettings(input, readSettings()));

  // ---- Human side --------------------------------------------------------

  app.post('/api/companion/pairing-codes', requireOwner, (req, res) => {
    try {
      const { purpose, profileIds } = req.body || {};
      const accounts = purpose === 'assistant' ? checkedClaudeAccounts(profileIds) : null;
      if (purpose !== undefined && !accounts) return res.status(400).json({ ok: false, code: 'VALIDATION' });
      const pairing = createCompanionPairingCode({ createdBy: 'owner', assistant: accounts && { profileIds: accounts } });
      return res.json({ ok: true, ...pairing, ttlMs: COMPANION_PAIRING_TTL_MS });
    } catch (err) {
      return sendError(res, err);
    }
  });

  app.get('/api/companion/devices', requireOwner, (_req, res) => {
    return res.json({ ok: true, devices: listCompanionDevices() });
  });

  app.put('/api/companion/devices/:id/accounts', requireOwner, (req, res) => {
    try {
      const accounts = checkedClaudeAccounts(req.body?.profileIds);
      if (!accounts) return res.status(400).json({ ok: false, code: 'VALIDATION' });
      return res.json({ ok: true, device: setCompanionDeviceProfiles(String(req.params.id || ''), accounts) });
    } catch (err) {
      return sendError(res, err);
    }
  });

  app.delete('/api/companion/devices/:id', requireOwner, (req, res) => {
    try {
      return res.json({ ok: true, device: revokeCompanionDevice(String(req.params.id || '')) });
    } catch (err) {
      return sendError(res, err);
    }
  });

  // ---- Pairing (public, single-use code) ---------------------------------

  app.post('/api/companion/pair', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const ip = String(req.socket?.remoteAddress || 'unknown');
    if (overLimit(`pair:${ip}`, PAIR_ATTEMPTS_PER_WINDOW)) {
      return res.status(429).json({ ok: false, code: 'rate-limited' });
    }
    try {
      const body = req.body || {};
      return res.json({ ok: true, ...pairCompanionDevice({ code: body.code, name: body.name }) });
    } catch (err) {
      return sendError(res, err);
    }
  });

  // ---- Device side -------------------------------------------------------

  app.get('/api/companion/me', requireDevice('status:read'), (req, res) => {
    const device = req.companionDevice;
    return res.json({ ok: true, device: { id: device.deviceId, name: device.name, scopes: device.scopes }, features: COMPANION_FEATURES });
  });

  app.get('/api/companion/workspaces', requireDevice('todo:create'), (_req, res) => {
    // A copy: building the list may add missing route keys, which only the panel stores.
    const { list } = buildWorkspacesListWithRouteKeys(structuredClone(readSettings()));
    const sites = workspaceSites(list);
    const workspaces = list.map((entry) => ({
      id: entry.id,
      label: String(entry.name || '').trim() || workspaceLabel(entry),
      icon: String(entry.icon || ''),
      color: String(entry.color || ''),
      routeKey: String(entry.workspaceKey || ''),
      sites: sites.get(entry.id) || [],
    }));
    return res.json({ ok: true, workspaces });
  });

  app.get('/api/companion/icons/:file', requireDevice('todo:create'), (req, res) => {
    const fileName = String(req.params.file || '').toLowerCase();
    if (!isValidWorkspaceIconFileName(fileName)) return res.status(400).json({ ok: false, code: 'VALIDATION' });
    try {
      const { filePath, mime } = workspaceIconFile(ctx.dataDir, fileName);
      return res.json({ ok: true, mime, base64: fs.readFileSync(filePath).toString('base64') });
    } catch {
      return res.status(404).json({ ok: false, code: 'NOT_FOUND' });
    }
  });

  /** @param {import('../companion/companion-resolve.js').CompanionMatch} m */
  function publicMatch(m) {
    return {
      projectId: m.projectId, projectName: m.projectName, match: m.match, score: m.score,
      workspaceId: m.workspaceId, screenNote: m.screenNote,
    };
  }

  /** @param {ReturnType<typeof normalizeCompanionContextInput>} context */
  function resolveMatches(context) {
    if (!context.packageName && !context.url) return [];
    try {
      const settings = readSettings();
      const v2 = isWorkspaceModelV2(ctx.dataDir);
      const workspaceModel = { v2, settings, ...(v2 ? { resolveAlias: resolveWorkspaceAlias } : {}) };
      return resolveCompanionContext({ projects: listProjects(), settings, context, workspaceModel });
    } catch {
      // A broken project registry must not block a report with an explicit workspace.
      return [];
    }
  }

  app.get('/api/companion/resolve', requireDevice('todo:create'), (req, res) => {
    const context = normalizeCompanionContextInput({
      packageName: req.query?.packageName, url: req.query?.url, screen: req.query?.screen,
    });
    const matches = resolveMatches(context);
    const { winner, reason } = pickCompanionWinner(matches);
    // `best` is set only when a report would be routed there without asking.
    return res.json({ ok: true, best: winner ? publicMatch(winner) : null, reason, matches: matches.map(publicMatch) });
  });

  app.post('/api/companion/reports', requireDevice('todo:create'), async (req, res) => {
    const device = req.companionDevice;
    if (overLimit(`report:${device.deviceId}`, REPORTS_PER_WINDOW)) {
      return res.status(429).json({ ok: false, code: 'rate-limited' });
    }
    try {
      const body = req.body || {};
      const text = cleanText(body.text, TEXT_MAX);
      const context = normalizeCompanionContextInput(body.context && typeof body.context === 'object' ? body.context : {});
      const matches = resolveMatches(context);
      const explicitWorkspace = String(body.workspaceId || '').trim();
      // An explicit workspace wins; otherwise only an unambiguous best match may route the report.
      const { winner, reason } = pickCompanionWinner(matches);
      if (!explicitWorkspace && !winner) {
        return res.status(reason === 'ambiguous' ? 409 : 400).json({
          ok: false,
          code: reason === 'ambiguous' ? 'project-ambiguous' : 'workspace-required',
          reason,
          matches: matches.map(publicMatch),
        });
      }
      const { workspaceId, homeFolder } = resolveHome(explicitWorkspace || winner?.workspaceId || '', resolveTodoHome);
      const match = winner && winner.workspaceId === workspaceId
        ? winner
        : matches.find((m) => m.workspaceId === workspaceId) || null;
      const status = REPORT_STATUSES.has(String(body.status)) ? String(body.status) : 'idea';
      assertCompanionDeviceActive(device.deviceId);
      const data = await addTodo(ctx.dataDir, homeFolder, {
        title: deriveTitle(body.title, text),
        body: buildCompanionReportBody(text, context, device.name, match),
        status,
        strictStatus: true,
        idempotencyKey: typeof body.idempotencyKey === 'string' ? `companion:${device.deviceId}:${body.idempotencyKey.slice(0, 120)}` : undefined,
      });
      const todoId = String(data?.item?.id || '');
      if (!todoId) throw new Error('Todo was not created');
      recordCompanionReport({ todoId, workspaceId, homeFolder, deviceId: device.deviceId });
      return res.json({
        ok: true, todoId, workspaceId, status: data.item.status, replayed: data.replayed === true,
        ...(match ? { projectId: match.projectId, projectName: match.projectName } : {}),
      });
    } catch (err) {
      return sendError(res, err);
    }
  });

  app.post('/api/companion/reports/:todoId/attachments', requireDevice('capture:upload'), async (req, res) => {
    const device = req.companionDevice;
    const todoId = String(req.params.todoId || '');
    const report = findCompanionReport(todoId, device.deviceId);
    // Unknown and foreign todos answer the same, so a device cannot probe todo ids.
    if (!report) return res.status(404).json({ ok: false, code: 'NOT_FOUND' });
    try {
      const body = req.body || {};
      const key = body.attachmentKey;
      if (key != null && !(typeof key === 'string' && ATTACHMENT_KEY_PATTERN.test(key))) {
        throw Object.assign(new Error('Invalid attachmentKey'), { code: 'VALIDATION', status: 400 });
      }
      const buffer = decodeAttachmentBase64(body.base64);
      await assertCompanionImageBounds(buffer, loadSharpImpl);
      const filename = cleanText(body.filename, 120) || 'companion-screenshot.png';
      const result = await addTodoAttachments({
        dataDir: ctx.dataDir,
        cwd: report.homeFolder,
        todoId,
        inputs: [{ buffer, filename }],
        createdBy: `companion:${device.deviceId}`,
        loadSharpImpl,
        // Scoped to the device; the hash covers the bytes as received, before image processing.
        ...(key != null ? { upload: { key: `${device.deviceId}:${key}`, sha256: createHash('sha256').update(buffer).digest('hex') } } : {}),
        beforeCommit: () => assertCompanionDeviceActive(device.deviceId),
      });
      return res.json({
        ok: true, todoId, attachments: result.added.map((meta) => ({ id: meta.id, filename: meta.filename })),
        ...(key != null ? { replayed: result.replayed === true } : {}),
      });
    } catch (err) {
      return sendError(res, err);
    }
  });

  app.post('/api/companion/context', requireDevice('context:write'), (req, res) => {
    const device = req.companionDevice;
    const context = setCompanionContext(device.deviceId, req.body && typeof req.body === 'object' ? req.body : {});
    return res.json({ ok: true, context });
  });

  app.get('/api/companion/status', requireDevice('status:read'), async (req, res) => {
    const device = req.companionDevice;
    try {
      const reports = [];
      for (const report of listCompanionReports(device.deviceId, 20)) {
        const todo = await getTodo(ctx.dataDir, report.homeFolder, report.todoId).catch(() => null);
        reports.push({
          todoId: report.todoId,
          workspaceId: report.workspaceId,
          createdAt: report.createdAt,
          title: todo ? String(todo.title || '') : '',
          status: todo ? String(todo.status || '') : 'deleted',
        });
      }
      return res.json({ ok: true, context: getCompanionContext(device.deviceId), reports });
    } catch (err) {
      return sendError(res, err);
    }
  });
}

/** Test hook. */
export function __resetCompanionRateLimitsForTest() {
  windows.clear();
}

/** Test hook: the limiter itself. */
export function __companionOverLimitForTest(key, limit, now) {
  return overLimit(key, limit, now);
}

/** Test hook: number of tracked limiter keys. */
export function __companionRateLimitKeyCountForTest() {
  return windows.size;
}
