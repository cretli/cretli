/**
 * Addresses that signed-in devices on a private network actually used to reach this
 * server. Their Host header is a proven way back (LAN or VPN), which no port or
 * firewall inspection can tell, for example on WSL2 mirrored networking.
 * In memory only: an open UI fills it again right after a restart.
 */

const MAX_ORIGINS = 16;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** True for loopback, RFC1918, CGNAT (Tailscale-like VPNs), ULA and link-local addresses. */
export function isPrivateAddress(raw) {
  const ip = String(raw || '').toLowerCase().replace(/^::ffff:/, '').replace(/^\[|\]$/g, '');
  if (ip === '::1' || ip === 'localhost') return true;
  if (/^127\./.test(ip) || /^10\./.test(ip) || /^192\.168\./.test(ip) || /^169\.254\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return true;
  return /^(fc|fd)[0-9a-f]{2}:/i.test(ip) || /^fe[89ab][0-9a-f]:/i.test(ip);
}

const isLoopback = (value) => /^(::ffff:)?127\.|^\[?::1\]?$|^localhost$|^0\.0\.0\.0$/i.test(value);

export function createRemoteOrigins({ now = Date.now } = {}) {
  /** @type {Map<string, { host: string, port: string, android: boolean, seenAt: number }>} */
  const seen = new Map();

  /** Call only for an authenticated browser request: the Host header is client input. */
  function record(req) {
    const remote = String(req?.socket?.remoteAddress || '');
    // Loopback covers local browsers and reverse proxies, whose Host proves nothing about the network.
    if (!remote || isLoopback(remote) || !isPrivateAddress(remote)) return;
    const header = String(req.headers?.host || '');
    if (!/^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(:\d{1,5})?$/i.test(header)) return;
    const split = /^(.*?)(?::(\d+))?$/.exec(header.toLowerCase());
    const host = split[1], port = split[2] || '';
    if (isLoopback(host)) return;
    const key = `${host}:${port}`;
    const android = /android/i.test(String(req.headers['user-agent'] || '')) || seen.get(key)?.android === true;
    seen.delete(key);
    seen.set(key, { host, port, android, seenAt: now() });
    while (seen.size > MAX_ORIGINS) seen.delete(seen.keys().next().value);
  }

  /** Origins on the given server port, Android devices first, newest first. */
  function list({ port, useHttps }) {
    const scheme = useHttps ? 'https' : 'http';
    const defaultPort = useHttps ? '443' : '80';
    return [...seen.values()]
      .reverse()
      .filter((row) => now() - row.seenAt <= MAX_AGE_MS && (row.port || defaultPort) === String(port))
      .sort((a, b) => Number(b.android) - Number(a.android))
      .map((row) => `${scheme}://${row.host}${row.port ? `:${row.port}` : ''}`);
  }

  return { record, list };
}

export const remoteOrigins = createRemoteOrigins();
