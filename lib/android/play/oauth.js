import { randomBytes, randomUUID } from 'node:crypto';
import { digest, fail } from './vault.js';
export const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
export const CALLBACK = '/api/devices/android/play/callback';
const TOKEN = 'https://oauth2.googleapis.com/token';
const INSTALLATION_SUFFIX = '\ninstallation';

export function ownerOfScope(scope) {
  if (typeof scope !== 'string') throw fail('invalid-play-scope');
  const sep = scope.indexOf('\n');
  if (sep <= 0) throw fail('invalid-play-scope');
  return scope.slice(0, sep);
}

/** Installation-level vault scope is owner-scoped and never collides with absolute folder paths. */
export function installationScope(ownerOrScope) {
  const owner = typeof ownerOrScope === 'string' && ownerOrScope.includes('\n') ? ownerOfScope(ownerOrScope) : ownerOrScope;
  if (typeof owner !== 'string' || !owner) throw fail('invalid-play-scope');
  return owner + INSTALLATION_SUFFIX;
}

export function isInstallationScope(scope) {
  if (typeof scope !== 'string' || !scope.includes('\n')) return false;
  try { return scope === installationScope(ownerOfScope(scope)); } catch { return false; }
}

/** Explicit UUID for new writes; derived digest for legacy bags without a generation field. */
export function oauthGeneration(oauth) {
  if (!oauth) return null;
  if (typeof oauth.generation === 'string' && oauth.generation) return oauth.generation;
  return digest(`${oauth.clientId || ''}\n${oauth.clientSecret || ''}\n${oauth.redirectUri || ''}`);
}

/**
 * Effective generation of stored folder tokens. Legacy tokens without a generation field
 * remain valid for the folder's own legacy OAuth client to avoid forcing reconnect on upgrade.
 */
export function tokenGeneration(bag) {
  if (!bag?.tokens?.refresh_token) return null;
  if (typeof bag.tokens.generation === 'string' && bag.tokens.generation) return bag.tokens.generation;
  if (bag.oauth && !bag.oauth.generation) return oauthGeneration(bag.oauth);
  return null;
}

/**
 * Resolve OAuth client with folder override taking precedence over installation defaults.
 * @param {any} vault
 * @param {string} scope
 * @param {any} [folderBag]
 * @param {any} [installBag] Pre-read installation bag so callers can use one snapshot; read on demand when omitted.
 * @returns {{ value: any, source: 'own' | 'inherited' | 'none', generation: string | null }}
 */
export function resolveOAuth(vault, scope, folderBag = null, installBag = undefined) {
  const ownBag = folderBag ?? vault.read(scope);
  if (ownBag.oauth) {
    return { value: ownBag.oauth, source: 'own', generation: oauthGeneration(ownBag.oauth) };
  }
  if (!isInstallationScope(scope)) {
    const inherited = installBag === undefined ? vault.read(installationScope(scope)) : installBag;
    if (inherited?.oauth) {
      return { value: inherited.oauth, source: 'inherited', generation: oauthGeneration(inherited.oauth) };
    }
  }
  return { value: null, source: 'none', generation: null };
}

/**
 * Resolve which stored Google tokens a scope uses. A folder uses its own tokens (an explicit override);
 * without them it inherits the installation tokens, but only while it also inherits the installation client.
 * A folder with its own OAuth client and no tokens of its own is never connected through the installation.
 * An unreadable installation vault (`installBag === null`) yields no inherited tokens instead of throwing.
 * @param {any} vault
 * @param {string} scope
 * @param {any} [folderBag]
 * @param {any} [installBag]
 * @returns {{ source: 'own' | 'inherited' | 'none', scope: string, bag: any, connected: boolean, reason?: string, generation: string | null, connectionId: string | null, oauth: ReturnType<typeof resolveOAuth> }}
 */
export function resolveTokens(vault, scope, folderBag = null, installBag = undefined) {
  const ownBag = folderBag ?? vault.read(scope);
  const oauth = resolveOAuth(vault, scope, ownBag, installBag === null ? {} : installBag);
  const evaluate = (source, sourceScope, bag) => {
    const generation = tokenGeneration(bag);
    const connected = !!oauth.value && generation === oauth.generation;
    return { source, scope: sourceScope, bag, connected, ...(connected ? {} : { reason: 'oauth-config-changed' }), generation, connectionId: bag.tokens.connectionId || null, oauth };
  };
  if (ownBag.tokens?.refresh_token) return evaluate('own', scope, ownBag);
  if (oauth.source === 'inherited' && installBag !== null) {
    const inheritedBag = installBag === undefined ? vault.read(installationScope(scope)) : installBag;
    if (inheritedBag?.tokens?.refresh_token) return evaluate('inherited', installationScope(scope), inheritedBag);
  }
  return { source: 'none', scope, bag: ownBag, connected: false, generation: null, connectionId: null, oauth };
}

/** One shared refresh per source vault file, across every PlayOAuth/PlayService instance in this process. */
const refreshes = new Map();

export function validateOAuthConfiguration(input) {
  const { clientId, clientSecret, redirectUri } = input;
  let uri; try { uri = new URL(redirectUri); } catch { throw fail('invalid-redirect-uri'); }
  if ((uri.protocol !== 'https:' && !(uri.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(uri.hostname))) || uri.pathname !== CALLBACK || uri.search || uri.hash || uri.username || uri.password) throw fail('invalid-redirect-uri');
  if (typeof clientId !== 'string' || !clientId.endsWith('.apps.googleusercontent.com') || typeof clientSecret !== 'string' || !clientSecret || clientSecret.length > 4096) throw fail('invalid-oauth-client');
  return { clientId, clientSecret, redirectUri: uri.href };
}

/** Same state/PKCE pattern as MCP OAuth, with a separate owner/workspace secret bag. */
export class PlayOAuth {
  /** `oauthScope`: the one Google permission this instance asks for and accepts. */
  constructor(vault, { fetcher = fetch, now = Date.now, oauthScope = SCOPE } = {}) { this.oauthScope = oauthScope; this.vault = vault; this.fetcher = fetcher; this.now = now; this.pending = new Map(); }
  resolveOAuth(scope, folderBag = null) { return resolveOAuth(this.vault, scope, folderBag); }
  configure(scope, input) {
    const next = validateOAuthConfiguration(input);
    const bag = this.vault.read(scope);
    const old = bag.oauth;
    // An identical installation client keeps its tokens and generation (same rule as import `same`).
    if (isInstallationScope(scope) && old && old.clientId === next.clientId && old.clientSecret === next.clientSecret && old.redirectUri === next.redirectUri) return;
    bag.oauth = { ...next, generation: randomUUID() };
    delete bag.tokens;
    // Clear pending only when the write succeeded or may have been committed (same rule as import).
    try { this.vault.write(scope, bag); }
    catch (error) { if (error.committed) this.clearPending(scope); throw error; }
    this.clearPending(scope);
  }
  resolveTokens(scope, folderBag = null) { return resolveTokens(this.vault, scope, folderBag); }
  clearOverride(scope) {
    if (isInstallationScope(scope)) throw fail('invalid-oauth-target');
    const bag = this.vault.read(scope);
    delete bag.oauth;
    delete bag.tokens;
    this.vault.write(scope, bag);
    this.clearPending(scope);
  }
  clearPending(scope) { for (const [state, p] of this.pending) if (p.scope === scope) this.pending.delete(state); }
  /**
   * `pending` lives in this instance's memory: start/complete/callback/configure/clearPending all go through
   * the instance owned by the routes (the MCP requests layer never calls them). Single Node process only.
   */
  start(scope, session) {
    const resolved = this.resolveOAuth(scope);
    if (!resolved.value) throw fail('oauth-not-configured');
    for (const [state, p] of this.pending) if (p.expires < this.now() || p.scope === scope) this.pending.delete(state);
    if (this.pending.size > 100) throw fail('too-many-oauth-requests', 429);
    const state = randomBytes(32).toString('base64url'), verifier = randomBytes(48).toString('base64url');
    this.pending.set(state, { scope, session, verifier, redirectUri: resolved.value.redirectUri, generation: resolved.generation, expires: this.now() + 600000 });
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    const challenge = Buffer.from(digest(verifier), 'hex').toString('base64url');
    url.search = new URLSearchParams({ client_id: resolved.value.clientId, redirect_uri: resolved.value.redirectUri, response_type: 'code', scope: this.oauthScope, access_type: 'offline', prompt: 'consent', state, code_challenge: challenge, code_challenge_method: 'S256' }).toString();
    return url.href;
  }
  async exchange(params) {
    let response;
    try { response = await this.fetcher(TOKEN, { method: 'POST', body: new URLSearchParams(params), signal: AbortSignal.timeout(15000), redirect: 'error' }); }
    catch { throw fail('google-oauth-unavailable', 502); }
    if (!response.ok) throw fail('google-oauth-rejected', 502);
    const result = await response.json();
    if (!result.access_token || !Number.isFinite(result.expires_in) || (result.scope && !result.scope.split(' ').includes(this.oauthScope))) throw fail('google-oauth-invalid-response', 502);
    return { access_token: result.access_token, refresh_token: result.refresh_token, expires: this.now() + result.expires_in * 1000 };
  }
  async callback(state, code, session, owner) {
    const p = this.pending.get(state);
    if (!p || p.session !== session || !p.scope.startsWith(owner + '\n') || p.expires < this.now()) throw fail('invalid-or-expired-oauth-state');
    this.pending.delete(state); // Consume before network I/O, including failures.
    if (typeof code !== 'string' || !code || code.length > 4096) throw fail('oauth-denied');
    const before = this.resolveOAuth(p.scope);
    if (!before.value || before.generation !== p.generation) throw fail('oauth-config-changed', 409);
    const c = before.value;
    const tokens = await this.exchange({ grant_type: 'authorization_code', client_id: c.clientId, client_secret: c.clientSecret, redirect_uri: c.redirectUri, code, code_verifier: p.verifier });
    if (!tokens.refresh_token) throw fail('offline-consent-required');
    // Re-read after network I/O so a concurrent installation/folder OAuth change rejects stale tokens.
    const bag = this.vault.read(p.scope);
    const after = this.resolveOAuth(p.scope, bag);
    if (!after.value || after.generation !== p.generation) throw fail('oauth-config-changed', 409);
    bag.tokens = { ...tokens, generation: after.generation, connectionId: randomUUID() };
    this.vault.write(p.scope, bag);
  }
  async token(scope) {
    const before = this.resolveTokens(scope);
    if (before.source === 'none') throw fail('oauth-not-connected');
    if (!before.connected) throw fail('oauth-config-changed', 409);
    if (before.bag.tokens.expires > this.now() + 60000) return before.bag.tokens.access_token;
    const key = this.vault.file(before.scope);
    let op = refreshes.get(key);
    if (!op) {
      op = this.refresh(before);
      const clear = () => { if (refreshes.get(key) === op) refreshes.delete(key); };
      op.then(clear, clear);
      refreshes.set(key, op);
    }
    await op;
    // Every caller re-resolves for ITS OWN scope: the shared result is never trusted as an access token.
    const after = this.resolveTokens(scope);
    if (after.source !== before.source || after.scope !== before.scope || !after.connected || after.generation !== before.generation || after.connectionId !== before.connectionId) {
      throw fail('oauth-config-changed', 409);
    }
    return after.bag.tokens.access_token;
  }
  /** Exchanges the refresh token and persists the result; the check and the write share one synchronous block. */
  async refresh(before) {
    const c = before.oauth.value;
    const tokens = await this.exchange({ grant_type: 'refresh_token', client_id: c.clientId, client_secret: c.clientSecret, refresh_token: before.bag.tokens.refresh_token });
    const latest = this.vault.read(before.scope);
    const after = resolveOAuth(this.vault, before.scope, latest);
    if (!after.value || after.generation !== before.oauth.generation || !latest.tokens?.refresh_token || tokenGeneration(latest) !== before.generation || (latest.tokens.connectionId || null) !== before.connectionId) {
      throw fail('oauth-config-changed', 409);
    }
    latest.tokens = { ...tokens, refresh_token: tokens.refresh_token || latest.tokens.refresh_token, generation: after.generation, ...(latest.tokens.connectionId ? { connectionId: latest.tokens.connectionId } : {}) };
    this.vault.write(before.scope, latest);
  }
  /** Removes only the tokens stored in `scope` itself (a folder never touches the installation connection). */
  async disconnect(scope, { revoke = false } = {}) {
    const bag = this.vault.read(scope), token = bag.tokens?.refresh_token;
    this.clearPending(scope);
    if (bag.tokens) { delete bag.tokens; this.vault.write(scope, bag); }
    if (!token) return { revoked: false, reason: 'nothing-to-disconnect' };
    if (!revoke) return { revoked: false };
    try { const r = await this.fetcher('https://oauth2.googleapis.com/revoke', { method: 'POST', body: new URLSearchParams({ token }), signal: AbortSignal.timeout(15000), redirect: 'error' }); return { revoked: r.ok }; }
    catch { return { revoked: false }; }
  }
}
