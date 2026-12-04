import { randomBytes } from 'node:crypto';
import { digest, fail } from './vault.js';
export const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
export const CALLBACK = '/api/devices/android/play/callback';
const TOKEN = 'https://oauth2.googleapis.com/token';

/** Same state/PKCE pattern as MCP OAuth, with a separate owner/workspace secret bag. */
export class PlayOAuth {
  constructor(vault, { fetcher = fetch, now = Date.now } = {}) { this.vault = vault; this.fetcher = fetcher; this.now = now; this.pending = new Map(); }
  configure(scope, input) {
    const { clientId, clientSecret, redirectUri } = input;
    let uri; try { uri = new URL(redirectUri); } catch { throw fail('invalid-redirect-uri'); }
    if ((uri.protocol !== 'https:' && !(uri.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(uri.hostname))) || uri.pathname !== CALLBACK || uri.search || uri.hash || uri.username || uri.password) throw fail('invalid-redirect-uri');
    if (typeof clientId !== 'string' || !clientId.endsWith('.apps.googleusercontent.com') || typeof clientSecret !== 'string' || !clientSecret || clientSecret.length > 4096) throw fail('invalid-oauth-client');
    const bag = this.vault.read(scope); delete bag.tokens;
    bag.oauth = { clientId, clientSecret, redirectUri: uri.href }; this.vault.write(scope, bag);
    for (const [state, p] of this.pending) if (p.scope === scope) this.pending.delete(state);
  }
  start(scope, session) {
    const bag = this.vault.read(scope); if (!bag.oauth) throw fail('oauth-not-configured');
    for (const [state, p] of this.pending) if (p.expires < this.now() || p.scope === scope) this.pending.delete(state);
    if (this.pending.size > 100) throw fail('too-many-oauth-requests', 429);
    const state = randomBytes(32).toString('base64url'), verifier = randomBytes(48).toString('base64url');
    this.pending.set(state, { scope, session, verifier, expires: this.now() + 600000 });
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    const challenge = Buffer.from(digest(verifier), 'hex').toString('base64url');
    url.search = new URLSearchParams({ client_id: bag.oauth.clientId, redirect_uri: bag.oauth.redirectUri, response_type: 'code', scope: SCOPE, access_type: 'offline', prompt: 'consent', state, code_challenge: challenge, code_challenge_method: 'S256' }).toString();
    return url.href;
  }
  async exchange(params) {
    let response;
    try { response = await this.fetcher(TOKEN, { method: 'POST', body: new URLSearchParams(params), signal: AbortSignal.timeout(15000), redirect: 'error' }); }
    catch { throw fail('google-oauth-unavailable', 502); }
    if (!response.ok) throw fail('google-oauth-rejected', 502);
    const result = await response.json();
    if (!result.access_token || !Number.isFinite(result.expires_in) || (result.scope && !result.scope.split(' ').includes(SCOPE))) throw fail('google-oauth-invalid-response', 502);
    return { access_token: result.access_token, refresh_token: result.refresh_token, expires: this.now() + result.expires_in * 1000 };
  }
  async callback(state, code, session, owner) {
    const p = this.pending.get(state);
    if (!p || p.session !== session || !p.scope.startsWith(owner + '\n') || p.expires < this.now()) throw fail('invalid-or-expired-oauth-state');
    this.pending.delete(state); // Consume before network I/O, including failures.
    if (typeof code !== 'string' || !code || code.length > 4096) throw fail('oauth-denied');
    const bag = this.vault.read(p.scope), c = bag.oauth;
    const tokens = await this.exchange({ grant_type: 'authorization_code', client_id: c.clientId, client_secret: c.clientSecret, redirect_uri: c.redirectUri, code, code_verifier: p.verifier });
    if (!tokens.refresh_token) throw fail('offline-consent-required');
    bag.tokens = tokens; this.vault.write(p.scope, bag);
  }
  async token(scope) {
    const bag = this.vault.read(scope); if (!bag.tokens?.refresh_token || !bag.oauth) throw fail('oauth-not-connected');
    if (bag.tokens.expires > this.now() + 60000) return bag.tokens.access_token;
    const c = bag.oauth;
    const tokens = await this.exchange({ grant_type: 'refresh_token', client_id: c.clientId, client_secret: c.clientSecret, refresh_token: bag.tokens.refresh_token });
    bag.tokens = { ...tokens, refresh_token: tokens.refresh_token || bag.tokens.refresh_token }; this.vault.write(scope, bag); return tokens.access_token;
  }
  async disconnect(scope) {
    const bag = this.vault.read(scope), token = bag.tokens?.refresh_token;
    for (const [state, p] of this.pending) if (p.scope === scope) this.pending.delete(state);
    delete bag.tokens; this.vault.write(scope, bag);
    if (token) {
      try { const r = await this.fetcher('https://oauth2.googleapis.com/revoke', { method: 'POST', body: new URLSearchParams({ token }), signal: AbortSignal.timeout(15000), redirect: 'error' }); return { revoked: r.ok }; }
      catch { return { revoked: false }; }
    }
    return { revoked: true };
  }
}
