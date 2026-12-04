import { isIP } from 'node:net';

export function parseSs(text) {
  return String(text).split(/\r?\n/).flatMap((line) => {
    const fields = line.trim().split(/\s+/);
    if (fields[0] !== 'LISTEN') return [];
    const match = fields[3]?.match(/^(.*):(\d+)$/);
    if (!match) return [];
    return [{ address: match[1].replace(/^\[|\]$/g, ''), port: Number(match[2]),
      pid: Number(line.match(/pid=(\d+)/)?.[1]) || null,
      command: line.match(/users:\(\("([^"]+)"/)?.[1] || null }];
  });
}

export function parsePortproxy(text) {
  return String(text).split(/\r?\n/).flatMap((line) => {
    const parts = line.trim().split(/\s+/);
    if (parts.length !== 4 || !isIP(parts[0]) || !isIP(parts[2]) || !/^\d+$/.test(parts[1]) || !/^\d+$/.test(parts[3])) return [];
    const [listenAddress, listenPort, connectAddress, connectPort] = parts;
    if (+listenPort < 1 || +listenPort > 65535 || +connectPort < 1 || +connectPort > 65535) return [];
    return [{ listenAddress, listenPort: +listenPort, connectAddress, connectPort: +connectPort }];
  });
}

/**
 * `netsh int ipv4 show excludedportrange protocol=tcp`: ports Windows (Hyper-V, WinNAT) reserved.
 * A portproxy rule on such a port is accepted but Windows never listens on it, so the LAN
 * gets a connection refusal. Rows are "<start> <end>" with an optional "*" (administered).
 * @returns {{ start: number, end: number, administered: boolean }[]}
 */
export function parseExcludedPortRanges(text) {
  return String(text).split(/\r?\n/).flatMap((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s*(\*)?$/);
    if (!match) return [];
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (start < 1 || end > 65535 || end < start) return [];
    return [{ start, end, administered: Boolean(match[3]) }];
  });
}

/**
 * @param {number} port
 * @param {{ start: number, end: number }[] | null | undefined} ranges
 */
export function findExcludedRange(port, ranges) {
  return (ranges || []).find((r) => port >= r.start && port <= r.end) || null;
}

/**
 * Rows printed by the Windows network profile query: `<ipv4>|<category>|<interface alias>`.
 * The category decides which firewall profile applies to traffic on that interface.
 * @returns {{ address: string, category: 'Public'|'Private'|'DomainAuthenticated', interfaceAlias: string }[]}
 */
export function parseNetworkProfiles(text) {
  return String(text).split(/\r?\n/).flatMap((line) => {
    const [address, category, ...alias] = line.trim().split('|');
    const known = /** @type {const} */ (['Public', 'Private', 'DomainAuthenticated']).find((c) => c === category);
    if (isIP(address) !== 4 || !known) return [];
    const interfaceAlias = alias.join('|').trim();
    return interfaceAlias ? [{ address, category: known, interfaceAlias }] : [];
  });
}

export function parseWslConfig(text) {
  const result = {};
  let section = '';
  for (const raw of String(text).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.replace(/[;#].*$/, '').trim();
    if (line.startsWith('[')) { section = line.toLowerCase(); continue; }
    if (section !== '[wsl2]') continue;
    const match = line.match(/^(networkingMode|localhostForwarding|firewall)\s*=\s*(.*?)\s*$/i);
    if (!match) continue;
    const key = { networkingmode: 'networkingMode', localhostforwarding: 'localhostForwarding', firewall: 'firewall' }[match[1].toLowerCase()];
    result[key] = key === 'networkingMode' ? match[2].toLowerCase() : /^(true|false)$/i.test(match[2]) ? match[2].toLowerCase() === 'true' : null;
  }
  return result;
}

export function parseNetworkingMode(text) {
  const mode = String(text).trim().toLowerCase();
  return ['nat', 'mirrored', 'virtioproxy', 'none'].includes(mode) ? mode : null;
}
