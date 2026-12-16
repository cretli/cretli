/**
 * Keeps a registered phone reachable over `adb tcpip`: on every debugging
 * connection it checks that TCP ADB is on (switching it on otherwise) and reads
 * the phone's own LAN and VPN addresses, so a later connection over VPN works
 * without a cable or a new pairing.
 */

import { classifyIp } from '../browser/url-policy.js';
import { androidError } from './adb.js';

export const DEFAULT_TCPIP_PORT = 5555;
let linkSequence = 0;

/** @param {unknown} name interface name on the phone */
export function interfaceKind(name) {
  const value = String(name || '').toLowerCase();
  if (/^(?:tun|tap|wg|ppp|ipsec|tailscale|utun|zt)/.test(value)) return 'vpn';
  if (/^(?:wlan|eth|swlan|ap)/.test(value)) return 'lan';
  return '';
}

/**
 * Parses `ip -4 -o addr show`. Mobile data (`rmnet*`) and loopback are skipped:
 * the Cretli host cannot reach them.
 * @param {unknown} output
 * @returns {Array<{ host: string, via: 'lan'|'vpn' }>}
 */
export function parseDeviceAddresses(output) {
  const out = [];
  for (const line of String(output || '').split(/\r?\n/)) {
    const m = /^\d+:\s+([A-Za-z0-9_.-]+)(?:@\S+)?\s+inet\s+(\d{1,3}(?:\.\d{1,3}){3})\//.exec(line.trim());
    if (!m) continue;
    const via = interfaceKind(m[1]);
    if (via && !m[2].startsWith('127.') && !out.some((a) => a.host === m[2])) out.push({ host: m[2], via: /** @type {'lan'|'vpn'} */ (via) });
  }
  return out;
}

/** CGNAT range used by Tailscale-like VPNs (the guard refuses it by default). */
function isCgnat(host) {
  const [a, b] = String(host).split('.').map(Number);
  return a === 100 && b >= 64 && b <= 127 && classifyIp(host).scope === 'special';
}

/** True for an address worth storing: private, or a CGNAT address of a VPN interface. */
export function isStorableAddress({ host, via }) {
  const { scope, alwaysBlocked } = classifyIp(host);
  if (!alwaysBlocked && scope === 'private') return true;
  return via === 'vpn' && isCgnat(host);
}

/**
 * Merges freshly read addresses into the stored ones. Addresses that are not
 * visible right now (VPN switched off) are kept, so they can be tried later.
 * @param {Array<Record<string, any>>} stored
 * @param {Array<{ host: string, via: string }>} seen
 * @param {{ port: number, connectedHost?: string, at: string }} opts
 */
export function mergeEndpoints(stored, seen, { port, connectedHost = '', at }) {
  const byHost = new Map((stored || []).map((e) => [e.host, { ...e }]));
  for (const address of seen.filter(isStorableAddress)) {
    byHost.set(address.host, { lastConnectedAt: null, ...byHost.get(address.host), host: address.host, port, via: address.via });
  }
  const connected = byHost.get(connectedHost);
  if (connected) connected.lastConnectedAt = at;
  // The newest information wins when a phone collected many networks.
  return [...byHost.values()]
    .sort((a, b) => String(b.lastConnectedAt || '').localeCompare(String(a.lastConnectedAt || '')))
    .slice(0, 8);
}

/**
 * Reads identity, TCP ADB state and addresses over the live transport `serial`,
 * switching `adb tcpip` on when it is off and `enable` is set (`port` is 0 otherwise). The switch restarts adbd, so it only
 * happens when no one else holds a lease on any transport of the phone.
 * @param {{ serial: string, aliases?: string[], expectedSerialNo?: string, enable?: boolean,
 *   runner: Function, adbPath: string, leases: any }} input
 * @returns {Promise<{ serialno: string, port: number, switched: boolean, addresses: Array<{ host: string, via: 'lan'|'vpn' }> }>}
 */
export async function inspectAndEnableTcpip({ serial, aliases = [], expectedSerialNo = '', enable = true, runner, adbPath, leases }) {
  const shell = async (...args) => String(await leases.withDeviceSlot(null, () =>
    runner(adbPath, ['-s', serial, 'shell', ...args], { timeout: 8000, maxBuffer: 64 * 1024 }))).trim();
  const serialno = await shell('getprop', 'ro.serialno');
  if (expectedSerialNo && serialno !== expectedSerialNo) throw androidError('device-mismatch', 409);
  const readPort = async (prop) => {
    const n = Number(await shell('getprop', prop).catch(() => ''));
    return Number.isInteger(n) && n > 0 && n <= 65535 ? n : 0;
  };
  let port = await readPort('service.adb.tcp.port') || await readPort('persist.adb.tcp.port');
  // Read addresses first: switching TCP mode drops the transport for a moment.
  const addresses = parseDeviceAddresses(await shell('ip', '-4', '-o', 'addr', 'show').catch(() => ''));
  if (port || !enable) return { serialno, port, switched: false, addresses };

  await switchAdbMode({ serial, aliases, args: ['tcpip', String(DEFAULT_TCPIP_PORT)], runner, adbPath, leases });
  return { serialno, port: DEFAULT_TCPIP_PORT, switched: true, addresses };
}

/**
 * `adb tcpip <port>` or `adb usb`: both restart adbd, so every transport of the
 * phone is leased for the call (`device-busy` when someone else holds one).
 * @param {{ serial: string, aliases?: string[], args: string[], runner: Function, adbPath: string, leases: any }} input
 */
export async function switchAdbMode({ serial, aliases = [], args, runner, adbPath, leases }) {
  const owner = `pairing:link-${++linkSequence}`;
  const group = [...new Set([serial, ...aliases])];
  leases.acquireGroup(group, owner, { ttlMs: 30_000 });
  try {
    const out = String(await leases.withDeviceSlot(serial, () =>
      runner(adbPath, ['-s', serial, ...args], { timeout: 10000, maxBuffer: 64 * 1024 })));
    if (/\berror\b|cannot|failed/i.test(out)) throw androidError('tcpip-switch-failed');
  } finally {
    leases.releaseGroup(group, owner);
  }
}
