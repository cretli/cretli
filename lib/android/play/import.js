import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { X509Certificate } from 'node:crypto';
import { fail, digest, validatePrivatePath } from './vault.js';
import { validateOAuthConfiguration, installationScope } from './oauth.js';
import { validateSigningConfiguration } from './service.js';
import { runTool } from './build.js';

const SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const LIMITS = { oauth: 65536, config: 4096, key: 1048576 };
const sourceHash = files => digest(JSON.stringify({
  oauth: files.oauth?.toString('base64') || null,
  config: files.config?.toString('base64') || null,
  signing: files.signing ? { ...files.signing, keystore: files.signing.keystore } : null,
}));
const bagSnapshot = bag => ({ oauth: bag.oauth || null, signing: bag.signing || null, fingerprint: bag.fingerprint || null });
const targetHash = (folderBag, installBag = null) => digest(JSON.stringify(installBag !== null ? { folder: bagSnapshot(folderBag), installation: bagSnapshot(installBag) } : bagSnapshot(folderBag)));
const safeErrorCode = error => (error?.code && /^[a-z0-9-]+$/.test(error.code) ? error.code : 'play-operation-failed');
/** A 'same' client is never rewritten (idempotent; existing tokens stay valid); every other write gets a fresh generation. */
function nextOAuthValue(parsed, existing, change) {
  if (change === 'same' && existing) return existing;
  return { ...parsed, generation: randomUUID() };
}
function parseOAuth(bytes) {
  let input;
  try { input = JSON.parse(bytes.toString()); } catch { throw fail('invalid-oauth-client-file'); }
  if (!input.web) throw fail('invalid-oauth-client-file');
  const redirects = (input.web.redirect_uris || []).filter(uri => { try { return new URL(uri).pathname === '/api/devices/android/play/callback'; } catch { return false; } });
  if (redirects.length !== 1) throw fail('oauth-redirect-ambiguous');
  return validateOAuthConfiguration({ clientId: input.web.client_id, clientSecret: input.web.client_secret, redirectUri: redirects[0] });
}

export class PlayImport {
  constructor({ directory = process.env.CRETLI_PLAY_IMPORT_DIR, runner = runTool, now = Date.now } = {}) { this.directory = directory; this.runner = runner; this.now = now; this.previews = new Map(); }
  root() {
    if (!this.directory) throw fail('import-not-configured', 404);
    try { return validatePrivatePath(this.directory, { directory: true, errors: ['unsafe-import-directory', 'unsafe-import-directory'] }); }
    catch (error) { if (error.code === 'ENOENT') throw fail('unsafe-import-directory', 403); throw error; }
  }
  sources() {
    if (!this.directory) return { available: false, reason: 'import-not-configured' };
    let root;
    try { root = this.root(); } catch (error) { if (error.code === 'unsafe-import-directory') return { available: false, reason: error.code }; throw error; }
    const entries = fs.readdirSync(root, { withFileTypes: true });
    return { available: true, oauthFile: entries.some(entry => entry.name === 'oauth-client.json' && entry.isFile()), apps: entries.filter(entry => SLUG.test(entry.name) && entry.isDirectory()).map(entry => entry.name) };
  }
  readFile(file, limit) {
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o077) || stat.uid !== process.getuid()) throw fail('unsafe-import-file');
      if (stat.size > limit) throw fail('import-file-too-large');
      const chunks = []; let size = 0, buffer = Buffer.alloc(65536);
      while (size <= limit) { const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, limit + 1 - size), null); if (!count) break; chunks.push(Buffer.from(buffer.subarray(0, count))); size += count; }
      if (size > limit) throw fail('import-file-too-large');
      return Buffer.concat(chunks);
    } catch (error) { if (['ELOOP', 'EMLINK'].includes(error.code)) throw fail('unsafe-import-file'); throw error; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  appDir(slug) {
    if (typeof slug !== 'string' || !SLUG.test(slug)) throw fail('invalid-import-slug');
    const sources = this.sources();
    if (!sources.available) throw fail(sources.reason);
    if (!sources.apps.includes(slug)) throw fail('invalid-import-slug');
    const root = this.root(), target = path.join(root, slug), stat = fs.lstatSync(target);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) || stat.uid !== process.getuid()) throw fail('unsafe-import-directory');
    return target;
  }
  sourcesFor({ slug, oauth }) {
    const files = {};
    if (oauth) files.oauth = this.readFile(path.join(this.root(), 'oauth-client.json'), LIMITS.oauth);
    if (slug) {
      const dir = this.appDir(slug); files.config = this.readFile(path.join(dir, 'upload-key.txt'), LIMITS.config);
      const config = files.config.toString();
      const values = Object.create(null);
      for (const line of config.split(/\r?\n/)) { const at = line.indexOf('='); if (at > 0) values[line.slice(0, at)] = line.slice(at + 1); }
      const rawPath = values.keystore || 'upload.jks';
      let filename = path.basename(rawPath);
      if (rawPath.includes(path.sep)) {
        const absolute = path.resolve(dir, rawPath);
        try { if (fs.realpathSync(path.dirname(absolute)) !== fs.realpathSync(dir)) filename = 'upload.jks'; }
        catch { filename = 'upload.jks'; }
      }
      if (!/^[\w.-]+$/.test(filename)) filename = 'upload.jks';
      files.signing = { slug, alias: values.alias, storePassword: values.store_password, keyPassword: values.key_password, keystore: this.readFile(path.join(dir, filename), LIMITS.key).toString('base64') };
    }
    if (!slug && !oauth) throw fail('import-selection-required');
    return files;
  }
  async preview(selection, { owner, folder, session, vault, scope }) {
    this.prune();
    const oauthTarget = selection.oauthTarget === undefined ? 'folder' : selection.oauthTarget;
    if (oauthTarget !== 'folder' && oauthTarget !== 'installation') throw fail('invalid-oauth-target');
    const files = this.sourcesFor(selection);
    const useInstall = !!files.oauth && oauthTarget === 'installation';
    const installScope = useInstall ? installationScope(owner) : null;
    const folderTarget = vault.read(scope);
    const installTarget = installScope ? vault.read(installScope) : null;
    let oauth = null, signing = null, fingerprint = null;
    if (files.oauth) {
      parseOAuth(files.oauth);
    }
    if (files.signing) {
      const valid = validateSigningConfiguration(files.signing), dir = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'cretli-play-import-'));
      const temp = path.join(dir, 'upload.keystore');
      try {
        fs.chmodSync(dir, 0o700);
        fs.writeFileSync(temp, Buffer.from(valid.keystore, 'base64'), { mode: 0o600, flag: 'wx' });
        const cert = await this.runner('keytool', ['-exportcert', '-rfc', '-keystore', temp, '-alias', valid.alias, '-storepass:env', 'CRETLI_STORE_PASSWORD'], { env: { CRETLI_STORE_PASSWORD: valid.storePassword } });
        const parsed = new X509Certificate(cert);
        if (/CN=Android Debug/i.test(parsed.subject) || valid.alias.toLowerCase() === 'androiddebugkey') throw fail('debug-signing-key-rejected');
        fingerprint = parsed.fingerprint256;
      } catch (error) { if (error.code) throw error; throw fail('import-key-check-failed'); }
      finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }
    if (files.oauth) {
      const normalized = parseOAuth(files.oauth);
      const old = useInstall ? installTarget.oauth : folderTarget.oauth;
      oauth = {
        clientId: normalized.clientId,
        redirectUri: normalized.redirectUri,
        target: oauthTarget,
        change: !old ? 'new' : old.clientId === normalized.clientId && old.clientSecret === normalized.clientSecret && old.redirectUri === normalized.redirectUri ? 'same' : 'replace',
      };
    }
    if (files.signing) signing = { slug: selection.slug, alias: files.signing.alias, fingerprint, replacesFingerprint: folderTarget.fingerprint || null };
    const previewId = randomBytes(24).toString('base64url');
    if (this.previews.size >= 32) this.previews.delete(this.previews.keys().next().value);
    this.previews.set(previewId, {
      selection: { slug: selection.slug, oauth: !!selection.oauth, oauthTarget },
      sourceHash: sourceHash(files),
      targetHash: targetHash(folderTarget, installTarget),
      owner, folder, session, scope, installScope,
      expires: this.now() + 600000,
      oauth, signing, fingerprint,
    });
    return { previewId, oauth, signing };
  }
  prune() { for (const [id, item] of this.previews) if (item.expires < this.now()) this.previews.delete(id); }
  async apply(previewId, { owner, folder, session, service, scope }) {
    this.prune();
    const item = this.previews.get(previewId); this.previews.delete(previewId);
    if (!item || item.expires < this.now() || item.owner !== owner || item.folder !== folder || item.session !== session || item.scope !== scope) throw fail('invalid-or-expired-import-preview', 409);

    if (item.installScope && item.signing) {
      // Lock order is strictly folder -> installation to prevent deadlocks.
      return service.exclusive(scope, () => service.exclusive(item.installScope, () => {
        const files = this.sourcesFor(item.selection);
        if (sourceHash(files) !== item.sourceHash) throw fail('import-source-changed', 409);
        const folderBag = service.vault.read(scope);
        const installBag = service.vault.read(item.installScope);
        if (targetHash(folderBag, installBag) !== item.targetHash) throw fail('import-preview-stale', 409);
        installBag.oauth = nextOAuthValue(parseOAuth(files.oauth), installBag.oauth, item.oauth.change);
        // A replaced installation client invalidates the installation tokens (generation changed).
        if (item.oauth.change !== 'same') delete installBag.tokens;
        folderBag.signing = validateSigningConfiguration(files.signing);
        folderBag.fingerprint = item.fingerprint;

        // Write installation first, then folder; each vault stays independently valid.
        let oauthPart;
        try {
          if (item.oauth.change !== 'same') service.vault.write(item.installScope, installBag);
          oauthPart = { status: 'imported', target: 'installation' };
          if (item.oauth.change !== 'same') service.oauth.clearPending(item.installScope);
        } catch (error) {
          if (!error.committed) throw error;
          if (item.oauth.change !== 'same') service.oauth.clearPending(item.installScope);
          oauthPart = { status: 'write-unconfirmed', error: 'secret-store-write-unconfirmed', committed: true, target: 'installation' };
        }

        let signingPart;
        let signingApplied = item.signing;
        try {
          service.vault.write(scope, folderBag);
          signingPart = { status: 'imported', target: 'folder' };
        } catch (error) {
          if (error.committed) {
            signingPart = { status: 'write-unconfirmed', error: 'secret-store-write-unconfirmed', committed: true, target: 'folder' };
          } else {
            signingPart = { status: 'failed', error: safeErrorCode(error), target: 'folder' };
            signingApplied = null;
          }
        }

        const isFullSuccess = oauthPart.status === 'imported' && signingPart.status === 'imported';
        return {
          state: isFullSuccess ? 'imported' : 'partial',
          parts: { oauth: oauthPart, signing: signingPart },
          oauth: item.oauth,
          signing: signingApplied,
        };
      }));
    }

    if (item.installScope) {
      return service.exclusive(item.installScope, () => {
        const files = this.sourcesFor(item.selection);
        if (sourceHash(files) !== item.sourceHash) throw fail('import-source-changed', 409);
        const folderBag = service.vault.read(scope);
        const installBag = service.vault.read(item.installScope);
        if (targetHash(folderBag, installBag) !== item.targetHash) throw fail('import-preview-stale', 409);
        installBag.oauth = nextOAuthValue(parseOAuth(files.oauth), installBag.oauth, item.oauth.change);
        if (item.oauth.change !== 'same') {
          delete installBag.tokens;
          try { service.vault.write(item.installScope, installBag); }
          catch (error) { if (error.committed) service.oauth.clearPending(item.installScope); throw error; }
          service.oauth.clearPending(item.installScope);
        }
        return {
          state: 'imported',
          parts: { oauth: { status: 'imported', target: 'installation' } },
          oauth: item.oauth,
          signing: null,
        };
      });
    }

    return service.exclusive(scope, () => {
      const files = this.sourcesFor(item.selection);
      if (sourceHash(files) !== item.sourceHash) throw fail('import-source-changed', 409);
      const bag = service.vault.read(scope);
      if (targetHash(bag) !== item.targetHash) throw fail('import-preview-stale', 409);
      if (item.oauth && item.oauth.change !== 'same') delete bag.tokens;
      if (item.oauth) bag.oauth = nextOAuthValue(parseOAuth(files.oauth), bag.oauth, item.oauth.change);
      if (item.signing) bag.signing = validateSigningConfiguration(files.signing);
      if (item.fingerprint) bag.fingerprint = item.fingerprint;
      try { service.vault.write(scope, bag); }
      catch (error) { if (error.committed && item.oauth && item.oauth.change !== 'same') service.oauth.clearPending(scope); throw error; }
      if (item.oauth && item.oauth.change !== 'same') service.oauth.clearPending(scope);
      return { state: 'imported', oauth: item.oauth, signing: item.signing };
    });
  }
}
