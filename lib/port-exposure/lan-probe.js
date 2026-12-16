/**
 * TCP reachability probe of an exposed port on the LAN address. On WSL2 NAT a connection from
 * WSL to the Windows LAN IP goes through the same portproxy listener a phone would hit, so a
 * refusal here means the LAN link does not work, even when the rule is recorded.
 */

import net from 'node:net';

const DEFAULT_TIMEOUT_MS = 2000;

/**
 * @param {{ host: string, port: number, timeoutMs?: number, connect?: typeof net.connect }} target
 * `connect` is injectable so tests can simulate a refusal without depending on host networking.
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
export function probeTcp({ host, port, timeoutMs = DEFAULT_TIMEOUT_MS, connect = net.connect }) {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs, () => done({ ok: false, error: 'ETIMEDOUT' }));
    socket.once('connect', () => done({ ok: true }));
    socket.once('error', (err) => done({ ok: false, error: String(/** @type {any} */ (err)?.code || err?.message || 'error') }));
  });
}

/**
 * Prober bound to the current LAN host. Without a host there is nothing to dial: `skipped`.
 * @param {{ getHost: () => string | null, timeoutMs?: number, probe?: typeof probeTcp }} deps
 */
export function createLanProber({ getHost, timeoutMs = DEFAULT_TIMEOUT_MS, probe = probeTcp }) {
  return async (/** @type {number} */ port) => {
    const host = getHost();
    if (!host) return { ok: false, skipped: 'lan-host-unknown' };
    return probe({ host, port, timeoutMs });
  };
}
