import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PlayVault, digest, fail } from './vault.js';
import { PlayOAuth, resolveTokens, installationScope, isInstallationScope } from './oauth.js';
import { buildRelease, validateVersion } from './build.js';
/** Release tracks the panel can target; internal testing needs no production review. */
export const TRACKS = Object.freeze({ production: 'SUBMIT PRODUCTION', internal: 'SUBMIT INTERNAL' });
/** Tracks an already released version may be promoted to; `beta` is open testing. Nothing is built or uploaded for them. */
export const PROMOTE_TRACKS = Object.freeze(['beta']);
const NOTE_LANGUAGES = Object.freeze(['pl-PL', 'en-US']);

/**
 * Validates one promotion against a catalog read; used for the card and again inside the committing edit.
 * The version must be completed on the internal track, and only an empty draft on the target may be replaced.
 * @param {{ tracks?: any[], bundles?: any[] }} catalog
 * @param {{ track: string, versionCode: number }} input
 * @returns {{ source: any, hash: string, current: { name: string, versionCodes: string[] }[], targetState: string }}
 */
export function checkPromotion(catalog, { track, versionCode }) {
  if (!PROMOTE_TRACKS.includes(track)) throw fail('invalid-release-track');
  const releasesOf = (name) => (catalog.tracks || []).find((entry) => entry.track === name)?.releases || [];
  const code = String(versionCode);
  const source = releasesOf('internal').find((r) => r.status === 'completed' && (r.versionCodes || []).map(String).includes(code));
  const bundle = (catalog.bundles || []).find((item) => String(item.versionCode) === code);
  if (!source || !bundle) throw fail('version-not-released-internally', 409);
  // The PUT sets one bundle; a release with more would lose the others.
  if (source.versionCodes.length !== 1) throw fail('multi-bundle-release-unsupported', 409);
  const target = releasesOf(track);
  if (target.some((r) => r.status !== 'completed' && !(r.status === 'draft' && !(r.versionCodes || []).length))) throw fail(track + '-release-needs-console-reconciliation', 409);
  const codes = target.flatMap((r) => r.versionCodes || []).map(Number);
  if (codes.some((c) => !Number.isSafeInteger(c)) || versionCode <= Math.max(0, ...codes)) throw fail('version-code-not-higher-than-track', 409);
  const current = target.filter((r) => r.status === 'completed').map((r) => ({ name: String(r.name || ''), versionCodes: (r.versionCodes || []).map(String) }));
  const targetState = JSON.stringify(target.map((r) => [r.status, (r.versionCodes || []).map(String).sort()]).sort());
  return { source, hash: typeof bundle.sha256 === 'string' ? bundle.sha256 : '', current, targetState };
}
export function validateSigningConfiguration(input) {
  const { keystore, alias, storePassword, keyPassword } = input;
  if (typeof keystore !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(keystore) || keystore.length > 1400000 || Buffer.from(keystore, 'base64').length > 1048576 || typeof alias !== 'string' || !alias || alias.length > 256 || !/^[A-Za-z0-9_][A-Za-z0-9_. @-]*$/.test(alias) || typeof storePassword !== 'string' || !storePassword || typeof keyPassword !== 'string' || !keyPassword || storePassword.length > 4096 || keyPassword.length > 4096) throw fail('invalid-signing-configuration');
  return { keystore, alias, storePassword, keyPassword };
}
const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/';
/**
 * Safe summary of a rejected Google call: only allow-listed machine tokens (status enum, reason codes).
 * Free-text `message` is never kept, because Google may echo credentials in it.
 */
async function googleErrorText(response) {
  try {
    const { error } = await response.json();
    const status = typeof error?.status === 'string' && /^[A-Z][A-Z_]{0,39}$/.test(error.status) ? error.status : '';
    const reasons = (error?.errors || []).map((item) => item?.reason).filter((reason) => typeof reason === 'string' && /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(reason)).slice(0, 5);
    return [status, ...reasons].filter(Boolean).join(' | ');
  } catch { return ''; }
}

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
  /**
   * @param {string} scope
   * @returns {{ configured: boolean, connected: boolean, reason?: string, tokenSource: 'own' | 'inherited' | 'none', installationConnected: boolean, oauthSource: 'own' | 'inherited' | 'none', clientId: string | null, redirectUri: string | null, installationOAuth: { clientId: string, redirectUri: string } | null, signingConfigured: boolean, fingerprint?: string | null, release?: any, state?: string }}
   */
  status(scope) {
    try {
      const b = this.vault.read(scope);
      // One snapshot per call; an unreadable installation vault must not hide the folder's own state.
      let installBag = null, installationUnavailable = false;
      if (isInstallationScope(scope)) installBag = b;
      else {
        try { installBag = this.vault.read(installationScope(scope)); } catch { installationUnavailable = true; }
      }
      const tokens = resolveTokens(this.vault, scope, b, installBag);
      const resolved = tokens.oauth;
      const installationConnected = isInstallationScope(scope) ? tokens.connected : !!installBag && resolveTokens(this.vault, installationScope(scope), installBag, installBag).connected;
      return {
        configured: !!resolved.value,
        connected: tokens.connected,
        ...(tokens.reason ? { reason: tokens.reason } : {}),
        tokenSource: tokens.source,
        installationConnected,
        ...(installationUnavailable ? { installationUnavailable: true } : {}),
        oauthSource: resolved.source,
        clientId: resolved.value?.clientId || null,
        redirectUri: resolved.value?.redirectUri || null,
        installationOAuth: installBag?.oauth ? { clientId: installBag.oauth.clientId, redirectUri: installBag.oauth.redirectUri } : null,
        signingConfigured: !!b.signing,
        fingerprint: b.fingerprint || null,
        release: b.release || null,
      };
    } catch {
      return {
        configured: false,
        connected: false,
        tokenSource: 'none',
        installationConnected: false,
        oauthSource: 'none',
        clientId: null,
        redirectUri: null,
        installationOAuth: null,
        signingConfigured: false,
        state: 'needs-secret-store-configuration',
      };
    }
  }
  signing(scope, input) {
    const bag = this.vault.read(scope); bag.signing = validateSigningConfiguration(input); this.vault.write(scope, bag);
  }
  async request(scope, url, method = 'GET', body, binary = false) {
    const token = await this.oauth.token(scope);
    let r;
    try { r = await this.fetcher(url, { method, headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': binary ? (typeof binary === 'string' ? binary : 'application/octet-stream') : 'application/json' } : {}) }, body: body ? binary ? body : JSON.stringify(body) : undefined, signal: AbortSignal.timeout(binary ? 120000 : 30000), redirect: 'error' }); }
    catch { throw fail('google-request-outcome-unknown', 502); }
    if (!r.ok) {
      // The error body is Google's text only; request headers and bodies are never logged.
      const detail = `${method} ${new URL(url).pathname}: ${(await googleErrorText(r)) || 'no error details'}`;
      // Free-text Google messages are neither logged nor stored (they can echo credentials).
      console.warn(`[cretli] play request rejected (${r.status}) ${method} ${new URL(url).pathname}`);
      throw Object.assign(fail('google-request-rejected-' + r.status, 502), { detail });
    }
    if (r.status === 204 || method === 'DELETE') return {};
    return r.json();
  }
  async finishOAuthUrl(scope, raw, session, owner) {
    if (typeof raw !== 'string' || raw.length > 16384 || !URL.canParse(raw)) throw fail('invalid-oauth-url');
    const url = new URL(raw);
    const params = url.searchParams;
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.hash || params.has('error') ||
        params.getAll('state').length !== 1 || params.getAll('code').length !== 1 ||
        !params.get('code')?.trim() || params.get('code').length > 4096) throw fail('invalid-oauth-url');
    const state = params.get('state');
    const pending = this.oauth.pending.get(state);
    // Wrong state, foreign session, other section (folder vs installation) and expiry share one opaque code and
    // never consume the state. The host is ignored on purpose: a phone reaches Cretli under another address.
    if (!pending || pending.scope !== scope || pending.session !== session || pending.expires < this.oauth.now()) throw fail('invalid-or-expired-oauth-state');
    if (url.pathname !== new URL(pending.redirectUri).pathname) throw fail('invalid-oauth-url');
    return this.finishOAuth(state, params.get('code'), session, owner);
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
  /**
   * `verifySource` runs AFTER the build (the sources must not have changed while it ran);
   * `verifyBeforeSpawn` runs inside the builder, after its last `await` and immediately before `gradlew` is
   * spawned, so the approved wrapper, HEAD and clean tree are re-checked with no asynchronous gap.
   * @param {{ verifySource?: () => void, verifyBeforeSpawn?: () => void }} [options]
   */
  async prepare(scope, workspace, config, options = {}) {
    const { verifySource, verifyBeforeSpawn } = options;
    return this.exclusive(scope, async () => {
      validateVersion(config);
      const track = config.track === undefined ? 'production' : config.track;
      if (!Object.hasOwn(TRACKS, track)) throw fail('invalid-release-track');
      for (const lang of ['pl-PL', 'en-US']) if (typeof config.notes?.[lang] !== 'string' || !config.notes[lang].trim() || config.notes[lang].length > 500) throw fail('release-notes-required');
      if (config.uploadCertificate && !/^(?:[a-fA-F0-9]{2}:?){32}$/.test(config.uploadCertificate)) throw fail('invalid-certificate-fingerprint');
      const bag = this.vault.read(scope);
      const tokens = resolveTokens(this.vault, scope, bag);
      if (tokens.source === 'none') throw fail('oauth-not-connected');
      if (!tokens.connected) throw fail('oauth-config-changed', 409);
      if (!bag.signing) throw fail('needs-signing-configuration');
      if (bag.release && !['submitted'].includes(bag.release.state)) throw fail('existing-release-requires-reconciliation', 409);
      const built = await this.builder(workspace, config, bag.signing, { verifyBeforeSpawn });
      verifySource?.();
      const hash = digest(built.bytes), id = randomUUID(), file = path.join(this.vault.directory, digest(scope) + '-' + id + '.aab');
      fs.writeFileSync(file, built.bytes, { mode: 0o600, flag: 'wx' });
      // Persist before creating an edit: failures remain visible and cannot accidentally repeat a commit.
      const release = { id, hash, packageName: config.packageName, versionCode: config.versionCode, versionName: config.versionName, notes: config.notes, fingerprint: built.fingerprint, certificateCompared: !!config.uploadCertificate, target: track, commits: config.commits || [], state: 'preparing', createdAt: new Date().toISOString() };
      // Re-read under the folder lock on every write: request() may have refreshed the token meanwhile,
      // and only the release journal and fingerprint belong to this operation.
      const save = () => { const current = this.vault.read(scope); current.release = release; current.fingerprint = built.fingerprint; this.vault.write(scope, current); };
      save();
      const root = API + encodeURIComponent(config.packageName) + '/edits';
      try {
        const edit = await this.request(scope, root, 'POST', {});
        if (!/^[\w-]+$/.test(edit.id)) throw fail('invalid-google-edit', 502);
        release.editId = edit.id; release.expiryTimeSeconds = edit.expiryTimeSeconds; save();
        const base = root + '/' + edit.id;
        const tracks = await this.request(scope, base + '/tracks');
        const bundles = await this.request(scope, base + '/bundles');
        const codes = [...(tracks.tracks || []).flatMap(t => (t.releases || []).flatMap(r => r.versionCodes || [])), ...(bundles.bundles || []).map(b => b.versionCode)].map(Number);
        release.tracks = tracks.tracks || [];
        if (codes.some(c => !Number.isSafeInteger(c)) || config.versionCode <= Math.max(0, ...codes)) throw fail('version-code-not-higher-than-play');
        if ((tracks.tracks || []).find(t => t.track === track)?.releases?.some(r => ['inProgress', 'halted', 'draft'].includes(r.status))) throw fail(track + '-release-needs-console-reconciliation');
        const uploaded = await this.request(scope, 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/' + encodeURIComponent(config.packageName) + '/edits/' + edit.id + '/bundles?uploadType=media', 'POST', built.bytes, true);
        if (Number(uploaded.versionCode) !== config.versionCode || (uploaded.sha256 && uploaded.sha256.toLowerCase() !== hash)) throw fail('uploaded-bundle-mismatch');
        await this.request(scope, base + '/tracks/' + track, 'PUT', { track, releases: [{ name: config.versionName, versionCodes: [String(config.versionCode)], status: 'completed', releaseNotes: Object.entries(config.notes).filter(([lang]) => ['pl-PL', 'en-US'].includes(lang)).map(([language, text]) => ({ language, text })) }] });
        await this.request(scope, base + ':validate', 'POST');
        release.state = 'ready';
      } catch (e) { release.state = 'preparation-failed'; release.error = e.code || 'release-preparation-failed'; if (e.detail) release.errorDetail = e.detail; throw e; }
      finally { save(); }
      return release;
    });
  }
  /**
   * Publishes the draft release already on a track. The caller passes the version codes the human
   * saw; a draft that changed since then is refused. Retrying after an unknown commit is safe: a
   * published draft is no longer found.
   */
  async publishDraft(scope, { packageName, track, versionCodes }) {
    validateVersion({ packageName, versionCode: 1, versionName: 'draft' });
    if (!Object.hasOwn(TRACKS, track)) throw fail('invalid-release-track');
    return this.exclusive(scope, async () => {
      const bag = this.vault.read(scope);
      if (bag.release && bag.release.state !== 'submitted') throw fail('existing-release-requires-reconciliation', 409);
      const root = API + encodeURIComponent(packageName) + '/edits';
      const edit = await this.request(scope, root, 'POST', {});
      if (!/^[\w-]+$/.test(edit.id)) throw fail('invalid-google-edit', 502);
      const base = root + '/' + edit.id;
      let committing = false;
      try {
        const tracks = await this.request(scope, base + '/tracks');
        const releases = (tracks.tracks || []).find(t => t.track === track)?.releases || [];
        if (releases.some(r => ['inProgress', 'halted'].includes(r.status))) throw fail(track + '-release-needs-console-reconciliation', 409);
        const draft = releases.find(r => r.status === 'draft');
        const codes = list => (list || []).map(String).sort().join(',');
        if (!draft || codes(draft.versionCodes) !== codes(versionCodes)) throw fail('draft-changed', 409);
        await this.request(scope, base + '/tracks/' + track, 'PUT', { track, releases: [{ ...draft, status: 'completed' }] });
        await this.request(scope, base + ':validate', 'POST');
        committing = true;
        await this.request(scope, base + ':commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW', 'POST');
        return { state: 'submitted', packageName, track, versionCodes: draft.versionCodes.map(String) };
      } catch (error) {
        // Only our own uncommitted edit is removed; the draft stays on the track.
        if (!committing) await this.request(scope, base, 'DELETE').catch(() => {});
        throw error;
      }
    });
  }
  /**
   * Releases a version that is already on the internal track to another testing track. `targetState` and
   * `hash` are what the human saw on the card; a track or bundle that changed since then is refused.
   * Retrying after an unknown commit is safe: the version is then no longer higher than the track's.
   */
  async promote(scope, { packageName, versionCode, versionName, track, notes, targetState, hash }) {
    validateVersion({ packageName, versionCode, versionName });
    if (!PROMOTE_TRACKS.includes(track)) throw fail('invalid-release-track');
    for (const lang of NOTE_LANGUAGES) if (typeof notes?.[lang] !== 'string' || !notes[lang].trim() || notes[lang].length > 500) throw fail('release-notes-required');
    return this.exclusive(scope, async () => {
      const bag = this.vault.read(scope);
      if (bag.release && bag.release.state !== 'submitted') throw fail('existing-release-requires-reconciliation', 409);
      const root = API + encodeURIComponent(packageName) + '/edits';
      const edit = await this.request(scope, root, 'POST', {});
      if (!/^[\w-]+$/.test(edit.id)) throw fail('invalid-google-edit', 502);
      const base = root + '/' + edit.id;
      let committing = false;
      try {
        const tracks = await this.request(scope, base + '/tracks');
        const bundles = await this.request(scope, base + '/bundles');
        const checked = checkPromotion({ tracks: tracks.tracks, bundles: bundles.bundles }, { track, versionCode });
        if (checked.targetState !== targetState || checked.hash !== hash) throw fail('track-changed-since-approval', 409);
        await this.request(scope, base + '/tracks/' + track, 'PUT', { track, releases: [{ name: versionName, versionCodes: [String(versionCode)], status: 'completed', releaseNotes: NOTE_LANGUAGES.map((language) => ({ language, text: notes[language] })) }] });
        await this.request(scope, base + ':validate', 'POST');
        committing = true;
        await this.request(scope, base + ':commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW', 'POST');
        return { state: 'submitted', packageName, track, versionCode, versionName };
      } catch (error) {
        // Only our own uncommitted edit is removed; the track stays as it was.
        if (!committing) await this.request(scope, base, 'DELETE').catch(() => {});
        throw error;
      }
    });
  }
  async submit(scope, confirmation) {
    return this.exclusive(scope, async () => {
      const bag = this.vault.read(scope), r = bag.release;
      if (!r || r.state !== 'ready') throw fail('release-not-ready-or-already-submitted', 409);
      if (confirmation.id !== r.id || confirmation.hash !== r.hash || confirmation.packageName !== r.packageName || confirmation.versionCode !== r.versionCode || confirmation.target !== r.target || confirmation.confirm !== TRACKS[r.target]) throw fail('release-confirmation-mismatch', 409);
      const file = path.join(this.vault.directory, digest(scope) + '-' + r.id + '.aab');
      if (digest(fs.readFileSync(file)) !== r.hash) throw fail('artifact-changed', 409);
      const base = API + encodeURIComponent(r.packageName) + '/edits/' + r.editId;
      await this.request(scope, base + ':validate', 'POST');
      // Re-read before each write: request() may have refreshed the token; only the release is ours.
      const save = () => { const current = this.vault.read(scope); current.release = r; this.vault.write(scope, current); };
      r.state = 'submission-unknown'; save(); // Durable at-most-once attempt; never retry commit automatically.
      try {
        await this.request(scope, base + ':commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW', 'POST');
        r.state = 'submitted'; r.submittedAt = new Date().toISOString();
      } finally { save(); }
      return r;
    });
  }
}
