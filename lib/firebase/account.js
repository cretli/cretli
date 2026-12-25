// Only persist the new default after a successful read of the requested project.
export async function connectAccount(auth, check, requestCode, mode = 'auto') {
  const previous = auth.getGlobalDefaultAccount()?.tokens?.refresh_token;
  if (previous && mode !== 'reconnect') {
    // Firebase CLI sorts the requested scope list in place, even for the default grant.
    const current = await auth.getAccessToken(previous, []).catch(() => null);
    if (current?.access_token && current.access_token !== previous && await check(current.access_token)) return 'ready';
  }
  if (mode === 'test') return previous ? 'no_access' : 'signed_out';
  const { loginUrl, sessionIdPrefix, codeVerifier } = await auth.loginRemotelyStart();
  const code = await requestCode({ loginUrl, sessionIdPrefix });
  const credentials = await auth.loginRemotelyComplete(code, codeVerifier);
  if (!credentials.tokens?.refresh_token || !credentials.tokens.access_token) return 'failed';
  if (!await check(credentials.tokens.access_token)) return 'no_access';
  if (auth.getGlobalDefaultAccount()?.tokens?.refresh_token !== previous) return 'account_changed';
  auth.recordCredentials(credentials);
  return 'ready';
}
