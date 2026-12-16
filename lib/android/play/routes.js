import { parsePlayJson } from './body.js';
import path from 'node:path';
import { requireAuth, getSessionIdFromRequest, getHumanIdentity, verifyCsrfToken } from '../../auth.js';
import { loadSettings } from '../../persist/settings.js';
import { workspaceScopeMiddleware } from '../../workspace-scope.js';
import { PlayService } from './service.js';
import { CALLBACK, installationScope } from './oauth.js';
import { getPlayRequests } from './requests.js';
import { AutoApprove } from './auto-approve.js';
import { isBrowserAgentPageRequest } from '../../local-login.js';
import { fail } from './vault.js';
import { PlayImport } from './import.js';
import fs from 'node:fs';

export function registerPlayRoutes(app, { service = new PlayService(), readSettings = loadSettings, requests = getPlayRequests(), playImport = new PlayImport(), autoApprove = new AutoApprove({ vault: service.vault }) } = {}) {
  const access = [requireAuth, (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
    const session = getSessionIdFromRequest(req), owner = getHumanIdentity(session);
    if (!owner || req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'owner-session-required' });
    if (req.method !== 'GET' && !verifyCsrfToken(req)) return res.status(403).json({ ok: false, error: 'csrf-required' });
    req.playOwner = owner; req.playSession = session; next();
  }];
  const ownerSession = (req, res, next) => {
    const owner = getHumanIdentity(getSessionIdFromRequest(req));
    if (!owner) return res.status(403).json({ ok: false, error: 'owner-session-required' });
    if (req.method !== 'GET' && !verifyCsrfToken(req)) return res.status(403).json({ ok: false, error: 'csrf-required' });
    next();
  };
  const protectedOwnerAccess = [ownerSession, ...access];
  const scope = workspaceScopeMiddleware({ loadSettings: readSettings });
  const handle = fn => async (req, res) => {
    try { res.json({ ok: true, ...await fn(req) }); }
    catch (e) { res.status(e.status || 500).json({ ok: false, error: e.code && /^[a-z0-9-]+$/.test(e.code) ? e.code : 'play-operation-failed' }); }
  };
  const key = req => {
    const folder = req.requestScope?.folder;
    if (!folder || !path.isAbsolute(folder) || req.requestScope?.ambiguous) throw fail('explicit-workspace-folder-required');
    return req.playOwner + '\n' + path.resolve(folder);
  };
  const base = '/api/devices/android/play';
  // Body parser is bounded locally; the host's global parser may impose a smaller bound.
  const bounded = parsePlayJson;
  /** The agent-controlled Browser page never starts, finishes or drops a Google connection, nor handles OAuth state. */
  const humanBrowser = req => { if (isBrowserAgentPageRequest(req)) throw fail('owner-session-required', 403); };
  /** `target` selects the vault section; the installation section skips the workspace scope entirely. */
  const oauthTarget = req => {
    const target = req.body?.target === undefined ? 'folder' : req.body.target;
    if (target !== 'folder' && target !== 'installation') throw fail('invalid-oauth-target');
    return target;
  };
  const targetScope = (req, res, next) => {
    try { oauthTarget(req); } catch (e) { return res.status(e.status || 400).json({ ok: false, error: e.code }); }
    if (req.body?.target === 'installation') return next();
    return scope(req, res, next);
  };
  const oauthKey = req => {
    humanBrowser(req);
    return oauthTarget(req) === 'installation' ? installationScope(req.playOwner) : key(req);
  };
  app.get(CALLBACK, ...access, handle(async req => {
    humanBrowser(req);
    await service.finishOAuth(req.query.state, req.query.code, req.playSession, req.playOwner);
    return { state: 'connected', message: 'Google Play connected. Close this tab and refresh the Android panel.' };
  }));
  app.get(base + '/installation-status', ...protectedOwnerAccess, handle(req => {
    const { installationOAuth, state, connected, reason } = service.status(installationScope(req.playOwner));
    return { installationOAuth, state, connected, ...(reason ? { reason } : {}) };
  }));
  app.get(base + '/status', ...access, scope, handle(req => {
    const status = { ...service.status(key(req)), openRequest: requests.openRequest(req.requestScope.folder) };
    // With a package, the digest the agent also sees: mode, expiry, counter and a log without paths.
    const packageName = typeof req.query.packageName === 'string' ? req.query.packageName : '';
    return packageName ? { ...status, autoApprove: autoApprove.status(key(req), packageName) } : status;
  }));
  // Auto-approval of internal-track cards. Owner session + CSRF (from `access`) and never the agent-driven
  // Browser; no MCP tool and no other route writes these settings.
  const autoPackage = req => {
    const value = req.method === 'GET' ? req.query.packageName : req.body?.packageName;
    if (typeof value !== 'string' || !value) throw fail('invalid-production-package');
    return value;
  };
  app.get(base + '/auto-approve', ...protectedOwnerAccess, scope, handle(req => {
    humanBrowser(req);
    const packageName = typeof req.query.packageName === 'string' && req.query.packageName ? autoPackage(req) : '';
    return autoApprove.status(key(req), packageName, { forOwner: true });
  }));
  app.put(base + '/auto-approve', ...protectedOwnerAccess, scope, bounded, handle(req => {
    humanBrowser(req);
    return autoApprove.put(key(req), autoPackage(req), req.body?.mode);
  }));
  app.delete(base + '/auto-approve', ...protectedOwnerAccess, scope, bounded, handle(req => {
    humanBrowser(req);
    return autoApprove.clear(key(req), autoPackage(req));
  }));
  app.get(base + '/auto-approve/build-folders', ...protectedOwnerAccess, scope, handle(req => {
    humanBrowser(req);
    return autoApprove.listTrust(key(req));
  }));
  app.put(base + '/auto-approve/build-folders', ...protectedOwnerAccess, scope, bounded, handle(req => {
    humanBrowser(req);
    return autoApprove.addTrust(key(req), req.requestScope.folder, { path: req.body?.path, worktrees: req.body?.worktrees === undefined ? false : req.body.worktrees });
  }));
  app.delete(base + '/auto-approve/build-folders', ...protectedOwnerAccess, scope, bounded, handle(req => {
    humanBrowser(req);
    return autoApprove.removeTrust(key(req), { path: req.body?.path, slot: req.body?.slot });
  }));
  app.get(base + '/import/sources', ...protectedOwnerAccess, scope, handle(req => { if (isBrowserAgentPageRequest(req)) throw fail('owner-session-required', 403); return playImport.sources(); }));
  app.post(base + '/import/preview', ...protectedOwnerAccess, scope, bounded, handle(req => {
    if (isBrowserAgentPageRequest(req)) throw fail('owner-session-required', 403);
    const workspace = req.requestScope?.folder;
    return playImport.preview(req.body || {}, { owner: req.playOwner, folder: path.resolve(workspace), session: req.playSession, vault: service.vault, scope: key(req) });
  }));
  app.post(base + '/import/apply', ...protectedOwnerAccess, scope, bounded, handle(req => {
    if (isBrowserAgentPageRequest(req)) throw fail('owner-session-required', 403);
    return playImport.apply(req.body?.previewId, { owner: req.playOwner, folder: path.resolve(req.requestScope.folder), session: req.playSession, service, scope: key(req) });
  }));
  app.get(base + '/release-defaults', ...protectedOwnerAccess, scope, handle(req => {
    if (isBrowserAgentPageRequest(req)) throw fail('owner-session-required', 403);
    return getPlayReleaseDefaults(req.requestScope.folder);
  }));
  app.post(base + '/oauth/configure', ...protectedOwnerAccess, bounded, (req, res, next) => {
    if (req.body?.target === 'installation') return next();
    return scope(req, res, next);
  }, handle(async req => {
    const body = req.body || {};
    const target = body.target === undefined ? 'folder' : body.target;
    if (target !== 'folder' && target !== 'installation') throw fail('invalid-oauth-target');
    if (target === 'installation') {
      if (isBrowserAgentPageRequest(req)) throw fail('owner-session-required', 403);
      const installKey = installationScope(req.playOwner);
      return service.exclusive(installKey, () => {
        service.oauth.configure(installKey, body);
        return { state: 'configured', target: 'installation' };
      });
    }
    humanBrowser(req);
    const folderKey = key(req);
    return service.exclusive(folderKey, () => {
      service.oauth.configure(folderKey, body);
      return { state: 'configured', target: 'folder' };
    });
  }));
  app.post(base + '/oauth/reset', ...access, scope, handle(req => { humanBrowser(req); return service.exclusive(key(req), () => { service.oauth.clearOverride(key(req)); return { state: 'reset' }; }); }));
  app.post(base + '/oauth/connect', ...protectedOwnerAccess, bounded, targetScope, handle(req => ({ authorizationUrl: service.oauth.start(oauthKey(req), req.playSession) })));
  app.post(base + '/oauth/complete', ...protectedOwnerAccess, bounded, targetScope, handle(async req => {
    const completeKey = oauthKey(req);
    // The pasted state must belong to the expected section: a state of the other section is refused unused.
    await service.finishOAuthUrl(completeKey, req.body?.callbackUrl, req.playSession, req.playOwner);
    return { state: 'connected' };
  }));
  app.post(base + '/oauth/disconnect', ...protectedOwnerAccess, bounded, targetScope, handle(req => {
    if (req.body?.revoke !== undefined && typeof req.body.revoke !== 'boolean') throw fail('invalid-disconnect-options');
    const disconnectKey = oauthKey(req);
    return service.exclusive(disconnectKey, () => service.oauth.disconnect(disconnectKey, { revoke: req.body?.revoke === true }));
  }));
  app.post(base + '/signing', ...access, scope, bounded, handle(req => service.exclusive(key(req), () => { service.signing(key(req), req.body || {}); return { state: 'signing-configured' }; })));
  app.post(base + '/catalog', ...access, scope, bounded, handle(async req => ({ catalog: await service.catalog(key(req), req.body?.packageName) })));
  app.post(base + '/reconcile', ...access, scope, bounded, handle(req => service.exclusive(key(req), () => service.reconcile(key(req), req.body?.id, req.body?.confirmation))));
  app.post(base + '/prepare', ...access, scope, bounded, handle(async req => ({ release: await service.prepare(key(req), req.requestScope.folder, req.body || {}) })));
  app.post(base + '/consents/:id/renew', ...access, bounded, handle(req => {
    humanBrowser(req);
    return requests.renew(String(req.params.id), String(req.body?.chatId || ''));
  }));
  // Answer of a `play_release` chat card. A page driven by the agent Browser cannot answer it.
  app.post(base + '/consents/:id', ...access, bounded, handle(async req => {
    if (isBrowserAgentPageRequest(req)) throw fail('owner-session-required', 403);
    return requests.answer(String(req.params.id), { chatId: String(req.body?.chatId || ''), decision: req.body?.decision, owner: req.playOwner });
  }));
  app.post(base + '/submit', ...access, scope, bounded, handle(async req => ({ release: await service.submit(key(req), req.body || {}) })));
}

export function getPlayReleaseDefaults(folder) {
  let workspace; try { workspace = fs.realpathSync(folder); } catch { throw fail('workspace-folder-unavailable', 400); }
  const notesTooLong = [];
  const read = relative => {
    const candidate = path.join(workspace, relative);
    try {
      const real = fs.realpathSync(candidate); if (!real.startsWith(workspace + path.sep)) return null;
      const fd = fs.openSync(candidate, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const stat = fs.fstatSync(fd); if (!stat.isFile() || stat.size > 65536) return null;
        const chunks = []; let size = 0, bytes = Buffer.alloc(8192);
        while (size <= 65536) { const count = fs.readSync(fd, bytes, 0, Math.min(bytes.length, 65537 - size), null); if (!count) break; chunks.push(Buffer.from(bytes.subarray(0, count))); size += count; }
        return size > 65536 ? null : Buffer.concat(chunks).toString('utf8');
      } finally { fs.closeSync(fd); }
    } catch { return null; }
  };
  const gradle = read('app/build.gradle.kts') || read('app/build.gradle') || '';
  const match = gradle.match(/applicationId\s*(?:=\s*)?["']([^"']+)["']/);
  const note = lang => { const value = read(`release-notes/${lang}.txt`); if (value === null) return null; if (value.length > 500) { notesTooLong.push(lang); return null; } return value; };
  return { packageName: match?.[1] && !match[1].endsWith('.dev') ? match[1] : null, notes: { 'pl-PL': note('pl-PL'), 'en-US': note('en-US') }, notesTooLong };
}
