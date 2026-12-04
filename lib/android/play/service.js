import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PlayVault, digest, fail } from './vault.js';
import { PlayOAuth } from './oauth.js';
import { buildRelease, validateVersion } from './build.js';
const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/';

export class PlayService {
  constructor({ vault = new PlayVault(), oauth = undefined, fetcher = fetch, builder = buildRelease } = {}) {
    this.vault = vault; this.oauth = oauth || new PlayOAuth(vault, { fetcher }); this.fetcher = fetcher; this.builder = builder; this.locks = new Set();
  }
  async exclusive(scope, fn) {
    if (this.locks.has(scope)) throw fail('release-busy', 409);
    this.vault.key();
    const lock = path.join(this.vault.directory, digest(scope) + '.lock');
    let fd;
    try { fd = fs.openSync(lock, 'wx', 0o600); } catch (e) { if (e.code === 'EEXIST') throw fail('release-busy-reconcile-lock', 409); throw e; }
    this.locks.add(scope);
    try { return await fn(); } finally { fs.closeSync(fd); fs.unlinkSync(lock); this.locks.delete(scope); }
  }
  status(scope) {
    try {
      const b = this.vault.read(scope);
      return { configured: !!b.oauth, connected: !!b.tokens?.refresh_token, signingConfigured: !!b.signing, fingerprint: b.fingerprint || null, release: b.release || null, redirectUri: b.oauth?.redirectUri || null };
    } catch { return { configured: false, connected: false, signingConfigured: false, state: 'needs-secret-store-configuration' }; }
  }
  signing(scope, input) {
    const { keystore, alias, storePassword, keyPassword } = input;
    if (typeof keystore !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(keystore) || keystore.length > 1400000 || Buffer.from(keystore, 'base64').length > 1048576 || typeof alias !== 'string' || !alias || alias.length > 256 || !/^[A-Za-z0-9_][A-Za-z0-9_. @-]*$/.test(alias) || typeof storePassword !== 'string' || !storePassword || typeof keyPassword !== 'string' || !keyPassword || storePassword.length > 4096 || keyPassword.length > 4096) throw fail('invalid-signing-configuration');
    const bag = this.vault.read(scope); bag.signing = { keystore, alias, storePassword, keyPassword }; this.vault.write(scope, bag);
  }
  async request(scope, url, method = 'GET', body, binary = false) {
    const token = await this.oauth.token(scope);
    let r;
    try { r = await this.fetcher(url, { method, headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' } : {}) }, body: body ? binary ? body : JSON.stringify(body) : undefined, signal: AbortSignal.timeout(binary ? 120000 : 30000), redirect: 'error' }); }
    catch { throw fail('google-request-outcome-unknown', 502); }
    if (!r.ok) throw fail('google-request-rejected-' + r.status, 502);
    if (r.status === 204 || method === 'DELETE') return {};
    return r.json();
  }
  async finishOAuth(state, code, session, owner) {
    const pending = this.oauth.pending.get(state);
    if (!pending) throw fail('invalid-or-expired-oauth-state');
    return this.exclusive(pending.scope, () => this.oauth.callback(state, code, session, owner));
  }
  async catalog(scope, packageName) {
    validateVersion({ packageName, versionCode: 1, versionName: 'catalog' });
    return this.exclusive(scope, async () => {
      const bag = this.vault.read(scope);
      if (bag.release && bag.release.state !== 'submitted') throw fail('existing-release-requires-reconciliation', 409);
      const root = API + encodeURIComponent(packageName) + '/edits';
      const edit = await this.request(scope, root, 'POST', {});
      if (!/^[\w-]+$/.test(edit.id)) throw fail('invalid-google-edit', 502);
      // Only our newly created edit is deleted; no foreign edit/review is cancelled.
      try {
        const tracks = await this.request(scope, root + '/' + edit.id + '/tracks');
        const bundles = await this.request(scope, root + '/' + edit.id + '/bundles');
        return { tracks: tracks.tracks || [], bundles: bundles.bundles || [] };
      } finally { await this.request(scope, root + '/' + edit.id, 'DELETE'); }
    });
  }
  reconcile(scope, id, confirmation) {
    const bag = this.vault.read(scope);
    if (!bag.release || bag.release.id !== id || confirmation !== 'RECONCILED IN PLAY CONSOLE') throw fail('console-reconciliation-required', 409);
    bag.history = [...(bag.history || []), { ...bag.release, archivedAt: new Date().toISOString() }];
    delete bag.release; this.vault.write(scope, bag);
    return { state: 'archived-after-user-reconciliation' };
  }
  async prepare(scope, workspace, config) {
    return this.exclusive(scope, async () => {
      validateVersion(config);
      for (const lang of ['pl-PL', 'en-US']) if (typeof config.notes?.[lang] !== 'string' || !config.notes[lang].trim() || config.notes[lang].length > 500) throw fail('release-notes-required');
      if (config.uploadCertificate && !/^(?:[a-fA-F0-9]{2}:?){32}$/.test(config.uploadCertificate)) throw fail('invalid-certificate-fingerprint');
      const bag = this.vault.read(scope);
      if (!bag.tokens?.refresh_token) throw fail('oauth-not-connected');
      if (!bag.signing) throw fail('needs-signing-configuration');
      if (bag.release && !['submitted'].includes(bag.release.state)) throw fail('existing-release-requires-reconciliation', 409);
      const built = await this.builder(workspace, config, bag.signing);
      const hash = digest(built.bytes), id = randomUUID(), file = path.join(this.vault.directory, digest(scope) + '-' + id + '.aab');
      fs.writeFileSync(file, built.bytes, { mode: 0o600, flag: 'wx' });
      // Persist before creating an edit: failures remain visible and cannot accidentally repeat a commit.
      const release = { id, hash, packageName: config.packageName, versionCode: config.versionCode, versionName: config.versionName, notes: config.notes, fingerprint: built.fingerprint, certificateCompared: !!config.uploadCertificate, target: 'production', state: 'preparing', createdAt: new Date().toISOString() };
      bag.release = release; bag.fingerprint = built.fingerprint; this.vault.write(scope, bag);
      const root = API + encodeURIComponent(config.packageName) + '/edits';
      try {
        const edit = await this.request(scope, root, 'POST', {});
        if (!/^[\w-]+$/.test(edit.id)) throw fail('invalid-google-edit', 502);
        release.editId = edit.id; release.expiryTimeSeconds = edit.expiryTimeSeconds; this.vault.write(scope, bag);
        const base = root + '/' + edit.id;
        const tracks = await this.request(scope, base + '/tracks');
        const bundles = await this.request(scope, base + '/bundles');
        const codes = [...(tracks.tracks || []).flatMap(t => (t.releases || []).flatMap(r => r.versionCodes || [])), ...(bundles.bundles || []).map(b => b.versionCode)].map(Number);
        release.tracks = tracks.tracks || [];
        if (codes.some(c => !Number.isSafeInteger(c)) || config.versionCode <= Math.max(0, ...codes)) throw fail('version-code-not-higher-than-play');
        if ((tracks.tracks || []).find(t => t.track === 'production')?.releases?.some(r => ['inProgress', 'halted', 'draft'].includes(r.status))) throw fail('production-release-needs-console-reconciliation');
        const uploaded = await this.request(scope, 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/' + encodeURIComponent(config.packageName) + '/edits/' + edit.id + '/bundles?uploadType=media', 'POST', built.bytes, true);
        if (Number(uploaded.versionCode) !== config.versionCode || (uploaded.sha256 && uploaded.sha256.toLowerCase() !== hash)) throw fail('uploaded-bundle-mismatch');
        await this.request(scope, base + '/tracks/production', 'PUT', { track: 'production', releases: [{ name: config.versionName, versionCodes: [String(config.versionCode)], status: 'completed', releaseNotes: Object.entries(config.notes).filter(([lang]) => ['pl-PL', 'en-US'].includes(lang)).map(([language, text]) => ({ language, text })) }] });
        await this.request(scope, base + ':validate', 'POST');
        release.state = 'ready';
      } catch (e) { release.state = 'preparation-failed'; release.error = e.code || 'release-preparation-failed'; throw e; }
      finally { this.vault.write(scope, bag); }
      return release;
    });
  }
  async submit(scope, confirmation) {
    return this.exclusive(scope, async () => {
      const bag = this.vault.read(scope), r = bag.release;
      if (!r || r.state !== 'ready') throw fail('release-not-ready-or-already-submitted', 409);
      if (confirmation.id !== r.id || confirmation.hash !== r.hash || confirmation.packageName !== r.packageName || confirmation.versionCode !== r.versionCode || confirmation.target !== 'production' || confirmation.confirm !== 'SUBMIT PRODUCTION') throw fail('release-confirmation-mismatch', 409);
      const file = path.join(this.vault.directory, digest(scope) + '-' + r.id + '.aab');
      if (digest(fs.readFileSync(file)) !== r.hash) throw fail('artifact-changed', 409);
      const base = API + encodeURIComponent(r.packageName) + '/edits/' + r.editId;
      await this.request(scope, base + ':validate', 'POST');
      r.state = 'submission-unknown'; this.vault.write(scope, bag); // Durable at-most-once attempt; never retry commit automatically.
      try {
        await this.request(scope, base + ':commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW', 'POST');
        r.state = 'submitted'; r.submittedAt = new Date().toISOString();
      } finally { this.vault.write(scope, bag); }
      return r;
    });
  }
}
