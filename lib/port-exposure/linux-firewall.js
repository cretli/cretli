/**
 * Native Linux executor of the port exposure backend. Detects an active firewall and, when the
 * cretli-fw root helper is installed (scripts/linux-firewall/install.sh), opens and closes the
 * port through `sudo -n`. Without the helper the backend only suggests commands.
 */

import { readFile } from 'node:fs/promises';
import { BlockList, isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { existsSync, readFileSync } from 'node:fs';
import { runCommand } from '../spawn-helper.js';

export const LINUX_FIREWALL_HELPER = '/usr/local/sbin/cretli-fw';
const UFW_CONF = '/etc/ufw/ufw.conf';

function defaultRun(file, args) {
  return runCommand(file, args, { timeout: 15_000 }).then(
    ({ stdout }) => ({ ok: true, stdout: String(stdout || ''), error: '' }),
    (error) => ({ ok: false, stdout: String(error.stdout || ''), error: String(error.stderr || error.message).trim() }),
  );
}

/**
 * @param {{ run?: typeof defaultRun, exists?: (path: string) => boolean,
 *   readText?: (path: string) => string, helperPath?: string }} [deps]
 */
export function createLinuxFirewallExecutor({
  run = defaultRun,
  exists = existsSync,
  readText = (path) => readFileSync(path, 'utf8'),
  helperPath = LINUX_FIREWALL_HELPER,
} = {}) {
  const helper = (...args) => run('sudo', ['-n', helperPath, ...args]);
  return {
    async detectFirewall() {
      // `ufw status` needs root; the config file says the same and is world-readable.
      try {
        if (/^\s*ENABLED\s*=\s*yes/im.test(readText(UFW_CONF))) return 'ufw';
      } catch { /* No ufw on this host. */ }
      const firewalld = await run('firewall-cmd', ['--state']);
      return firewalld.ok && /running/i.test(firewalld.stdout) ? 'firewalld' : null;
    },
    /** True when the helper is installed and callable without a password. */
    async available() {
      return exists(helperPath) && (await helper('check')).ok;
    },
    async run({ op, port }) {
      const verb = op === 'firewall-add' ? 'add' : op === 'firewall-delete' ? 'delete' : null;
      if (!verb || !Number.isInteger(port)) return { ok: false, error: 'unsupported-op' };
      const result = await helper(verb, String(port));
      return result.ok ? { ok: true } : { ok: false, error: result.error || 'helper-failed' };
    },
    async listRules() {
      const result = await helper('list');
      if (!result.ok) throw new Error(result.error || 'helper-failed');
      const firewall = result.stdout.split('\n').map(Number).filter((n) => Number.isInteger(n) && n > 0);
      return { portproxy: [], firewall };
    },
  };
}

/** Advisory only. Never authorize a connection or expose the source list to the UI. */
export function outsideShareSources(peer, lanCidr, config) {
  const ip = String(peer || '').replace(/^::ffff:/i, '');
  if (!isIPv4(ip) || ip.startsWith('127.') || !lanCidr) return false;
  const nets = new BlockList();
  const extra = String(config).split(/\r?\n/).filter(line => line.startsWith('ALLOW_SOURCES='))
    .flatMap(line => line.slice(14).replace(/["']/g, '').split(/[ ,]+/));
  for (const cidr of [lanCidr, ...extra]) {
    const [address, bits] = cidr.split('/');
    if (!isIPv4(address) || !/^(1[6-9]|2\d|3[0-2])$/.test(bits)) continue;
    if (cidr !== lanCidr && !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address)) continue;
    nets.addSubnet(address, Number(bits));
  }
  return !nets.check(ip);
}

export async function linuxShareWarning(peer, host) {
  if (process.platform !== 'linux' || !host || !peer || !existsSync(LINUX_FIREWALL_HELPER)) return false;
  try {
    const local = Object.values(networkInterfaces()).flat().find(i => i?.address === host && i.family === 'IPv4');
    if (!local?.cidr) return false;
    const [ufw, config] = await Promise.all([readFile(UFW_CONF, 'utf8'), readFile('/etc/cretli-fw.conf', 'utf8')]);
    return /^\s*ENABLED\s*=\s*yes/im.test(ufw) && outsideShareSources(peer, local.cidr, config);
  } catch { return false; }
}
