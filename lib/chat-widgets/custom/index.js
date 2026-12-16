/**
 * Custom widget packages as chat widgets (`custom:<id>`): discovery, the trust resolver of the
 * shared security layer, snapshots of approved versions, the enable/disable switch and the data
 * of the MCP tools and the Settings card (docs/chat-widgets.md, "Custom widgets").
 *
 * Render flow of one instance:
 * 1. `POST /api/chat-widgets/:id/sandbox-session` (lib/chat-widgets/security/consent-routes.js)
 *    asks `prepareTrust`, which reads the package of the chat's workspace (or the global one) and
 *    validates it; the trust resolver turns it into the subject `{ kind: 'custom', subject, hash }`
 *    that ALWAYS needs a consent (repository content is untrusted code);
 * 2. without a consent for that exact hash a `widget_trust` card opens in the chat;
 * 3. with one, `afterTrust` writes the snapshot from exactly the bytes that produced the hash and
 *    the session is bound to that hash;
 * 4. `POST /api/chat-widgets/:id/custom-frame` (routes.js) opens a static instance of the widget
 *    proxy that serves the snapshot only.
 */

import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../../persist/atomic-write.js';
import {
  CUSTOM_WIDGET_TYPE_PREFIX,
  checkPropsAgainstSchema,
  customWidgetIdOf,
  describeWidgetPackage,
  listWidgetPackageIds,
  loadWidgetPackage,
  manifestFromFiles,
  packageConsentSubject,
  readRegularFileBounded,
} from './package.js';
import { createWidgetSnapshotStore } from './snapshot.js';
import { widgetConsentHash } from '../security/consent.js';

export const CUSTOM_WIDGET_SETTINGS_FILE = path.join('chat-widgets', 'custom-widgets.json');

/**
 * @typedef {import('./package.js').WidgetPackage} WidgetPackage
 * @typedef {import('./package.js').ToolLookup} ToolLookup
 */

/**
 * @param {{
 *   dataDir: string,
 *   lookupTool: ToolLookup,
 *   getChat: (chatId: string) => Promise<Record<string, any> | null>,
 *   isRegisteredFolder: (folder: string) => boolean,
 *   listWorkspaceFolders?: () => string[],
 * }} options
 */
export function createCustomWidgetService(options) {
  const dataDir = path.resolve(options.dataDir);
  const snapshots = createWidgetSnapshotStore({ dataDir });
  const settingsFile = path.join(dataDir, CUSTOM_WIDGET_SETTINGS_FILE);

  /** @returns {string[]} disabled package subjects */
  function readDisabled() {
    try {
      const stat = fs.lstatSync(settingsFile);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) return [];
      const parsed = JSON.parse(readRegularFileBounded(settingsFile, 1024 * 1024).toString('utf8'));
      return Array.isArray(parsed?.disabled) ? parsed.disabled.filter((entry) => typeof entry === 'string').slice(0, 1000) : [];
    } catch {
      return [];
    }
  }

  /** @param {string} subject */
  const isEnabled = (subject) => !readDisabled().includes(subject);

  /**
   * @param {string} subject
   * @param {boolean} enabled
   */
  function setEnabled(subject, enabled) {
    const disabled = readDisabled().filter((entry) => entry !== subject);
    if (!enabled) disabled.push(subject);
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    writeJsonAtomic(settingsFile, { version: 1, disabled });
    return enabled;
  }

  /**
   * Workspace folder of a chat when it is a registered workspace; '' otherwise.
   * @param {string} chatId
   */
  async function workspaceOfChat(chatId) {
    let chat = null;
    try { chat = await options.getChat(chatId); } catch { chat = null; }
    const folder = typeof chat?.workspaceFolder === 'string' ? chat.workspaceFolder.trim() : '';
    return folder && options.isRegisteredFolder(folder) ? path.resolve(folder) : '';
  }

  /**
   * The package a `custom:<id>` type names for a workspace: the workspace's own package first,
   * then the user's global one. A missing package yields the error of the workspace lookup.
   * @param {string} id
   * @param {string} workspaceDir
   * @returns {WidgetPackage}
   */
  function resolvePackage(id, workspaceDir) {
    const local = workspaceDir ? loadWidgetPackage({ scope: 'workspace', base: workspaceDir, id, lookupTool: options.lookupTool }) : null;
    if (local && !(local.errors.length === 1 && local.errors[0].code === 'package_not_found')) return local;
    const global = loadWidgetPackage({ scope: 'global', base: dataDir, id, lookupTool: options.lookupTool });
    if (global.errors.length === 1 && global.errors[0].code === 'package_not_found' && local) return local;
    return global;
  }

  /**
   * Package of one widget instance (by its chat's workspace).
   * @param {Record<string, any>} item
   * @returns {Promise<WidgetPackage | null>}
   */
  async function packageForItem(item) {
    const id = customWidgetIdOf(item?.type);
    if (!id) return null;
    return resolvePackage(id, await workspaceOfChat(String(item.chatId || '')));
  }

  /**
   * Hook of the sandbox-session route: resolves the package before the (synchronous) trust gate.
   * @param {Record<string, any>} item
   */
  async function prepareTrust(item) {
    const pkg = await packageForItem(item);
    return pkg ? { customPackage: pkg, customWorkspaceDir: await workspaceOfChat(String(item.chatId || '')) } : {};
  }

  /**
   * Trust resolver of `custom:<id>` (registered on the widget security layer).
   * @param {Record<string, any>} item
   * @param {{ resourceHash?: string, context?: Record<string, any> }} input
   * @returns {import('../security/index.js').TrustResolution}
   */
  function resolveTrust(item, input) {
    const pkg = /** @type {WidgetPackage | undefined} */ (input?.context?.customPackage);
    if (!pkg) return { ok: false, status: 'error', code: 'widget_package_unavailable', httpStatus: 409 };
    if (!pkg.ok || !pkg.manifest) return { ok: false, status: 'invalid_package', code: pkg.errors[0]?.code || 'widget_package_invalid', httpStatus: 200 };
    if (!isEnabled(pkg.subject)) return { ok: false, status: 'disabled', httpStatus: 200 };
    const workspaceDir = String(input?.context?.customWorkspaceDir || '');
    if (pkg.scope === 'global' && !workspaceDir) return { ok: false, status: 'error', code: 'widget_workspace_unavailable', httpStatus: 409 };
    const consentSubject = packageConsentSubject(pkg, workspaceDir);
    return {
      ok: true,
      subject: {
        kind: 'custom',
        subject: consentSubject,
        resourceHash: pkg.hash,
        htmlBytes: pkg.entryBytes,
        label: pkg.manifest.title,
        resourceUri: `${CUSTOM_WIDGET_TYPE_PREFIX}${pkg.id} (${pkg.scope})`,
        requiresAllowlist: false,
        // Repository code is untrusted: every package version needs the human's consent.
        alwaysConsent: true,
        csp: pkg.manifest.csp,
        permissions: [],
        tools: pkg.manifest.tools,
        // `subject` is the consent subject; `enableSubject` the Settings toggle (a global package is one toggle for every workspace).
        sessionData: { packageId: pkg.id, packageHash: pkg.hash, subject: consentSubject, enableSubject: pkg.subject },
      },
    };
  }

  /**
   * Hook after an allowed trust decision: snapshot the exact bytes that were hashed.
   * @param {Record<string, any>} item
   * @param {Record<string, any>} context
   */
  function afterTrust(item, context) {
    const pkg = /** @type {WidgetPackage | undefined} */ (context?.customPackage);
    if (!customWidgetIdOf(item?.type) || !pkg?.ok) return;
    snapshots.write(pkg.hash, pkg.files);
  }

  /**
   * Validated manifest of an approved snapshot (never the working directory).
   * @param {{ packageHash: string, id: string }} input
   */
  function readApprovedManifest({ packageHash, id }) {
    const snapshot = snapshots.read(packageHash);
    if (!snapshot) return null;
    const files = [...snapshot.files.entries()].map(([file, bytes]) => ({ path: file, bytes }));
    const { manifest } = manifestFromFiles(files, id, options.lookupTool);
    return manifest;
  }

  /**
   * Files and entry of an approved snapshot for the frame proxy.
   * @param {{ packageHash: string, id: string }} input
   */
  function readApprovedFrame({ packageHash, id }) {
    const snapshot = snapshots.read(packageHash);
    if (!snapshot) return null;
    const manifest = readApprovedManifest({ packageHash, id });
    if (!manifest) return null;
    return { files: snapshot.files, manifest };
  }

  /**
   * Packages visible to a workspace (its own and the global ones), with their state.
   * @param {{ workspaceDir?: string, consentsList?: () => any[] }} input
   */
  function list({ workspaceDir = '', consentsList } = {}) {
    const consents = typeof consentsList === 'function' ? consentsList() : [];
    /** @param {WidgetPackage} pkg */
    const currentConsentHash = (pkg) => widgetConsentHash({ resourceHash: pkg.hash, csp: pkg.manifest?.csp ?? null, permissions: [] });
    /** @param {WidgetPackage} pkg */
    const row = (pkg) => {
      const consentSubject = packageConsentSubject(pkg, workspaceDir);
      // Several versions may hold a decision: prefer the one of the current hash, else the newest listed.
      const consents_ = (/** @type {string} */ subject) => consents.filter((entry) => entry.kind === 'custom' && entry.subject === subject);
      const consent = consents_(consentSubject).find((entry) => entry.hash === currentConsentHash(pkg)) || consents_(consentSubject)[0] || null;
      const toolsConsent = consents_(`${consentSubject} tools`).find((entry) => entry.hash === currentConsentHash(pkg)) || consents_(`${consentSubject} tools`)[0] || null;
      return {
        ...describeWidgetPackage(pkg),
        subject: pkg.subject,
        enabled: isEnabled(pkg.subject),
        // `current`: the recorded decision is for this exact version (a changed package asks again).
        consent: consent ? { id: consent.id, decision: consent.decision, current: pkg.ok && consent.hash === currentConsentHash(pkg) } : null,
        toolsConsent: toolsConsent ? { id: toolsConsent.id, decision: toolsConsent.decision } : null,
        approved: snapshots.has(pkg.hash),
      };
    };
    const rows = [];
    if (workspaceDir) {
      for (const id of listWidgetPackageIds('workspace', workspaceDir)) rows.push(row(loadWidgetPackage({ scope: 'workspace', base: workspaceDir, id, lookupTool: options.lookupTool })));
    }
    for (const id of listWidgetPackageIds('global', dataDir)) rows.push(row(loadWidgetPackage({ scope: 'global', base: dataDir, id, lookupTool: options.lookupTool })));
    return rows;
  }

  /**
   * Checks `widget_show` props of a `custom:<id>` type for a workspace.
   * @param {string} type
   * @param {unknown} props
   * @param {string} workspaceDir
   * @returns {{ ok: true, pkg: WidgetPackage } | { ok: false, message: string }}
   */
  function checkShow(type, props, workspaceDir) {
    const id = customWidgetIdOf(type);
    if (!id) return { ok: false, message: 'custom widget types are "custom:<id>" with a lowercase id' };
    const pkg = resolvePackage(id, workspaceDir);
    if (!pkg.ok || !pkg.manifest) {
      return { ok: false, message: `widget package "${id}" is not valid: ${pkg.errors.map((entry) => `${entry.code}${entry.path ? ` (${entry.path})` : ''}`).join(', ')}. Run widget_validate { id: "${id}" }.` };
    }
    if (!isEnabled(pkg.subject)) return { ok: false, message: `widget package "${id}" is disabled in Settings → Chat → Custom widgets.` };
    const problem = checkPropsAgainstSchema(pkg.manifest.propsSchema, props);
    if (problem) return { ok: false, message: `widget package "${id}": ${problem}` };
    return { ok: true, pkg };
  }

  return Object.freeze({
    snapshots,
    workspaceOfChat,
    resolvePackage,
    packageForItem,
    prepareTrust,
    resolveTrust,
    afterTrust,
    readApprovedManifest,
    readApprovedFrame,
    isEnabled,
    setEnabled,
    list,
    checkShow,
  });
}

/** @type {ReturnType<typeof createCustomWidgetService> | null} */
let shared = null;

/** Process-wide service set by the route registration (MCP widget tools read it). */
export function getCustomWidgetService() {
  return shared;
}

/** @param {ReturnType<typeof createCustomWidgetService> | null} service */
export function setCustomWidgetService(service) {
  shared = service || null;
}
