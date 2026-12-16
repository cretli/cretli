/**
 * Temporary `ssh_config` for one key↔host test.
 *
 * Every OpenSSH call of a test reads options from a private temporary config
 * passed with `-F`, never from command-line `-o`/`-i` options: a ProxyJump
 * child process inherits `-F`, so the bastion hop gets the same strict option
 * set, while `-o`/`-i` would only apply to the target (ssh(1)). With `-F` the
 * user's `~/.ssh/config` and the system config are not read either.
 *
 * Values are checked before anything is written or run: a leading `-`, any
 * whitespace, a newline, `%` or `$` (ssh token/environment expansion), a quote or `#` would let a
 * registry value inject an option or a directive.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProjectStoreError } from './validate.js';

// eslint-disable-next-line no-control-regex
const UNSAFE_RE = /[\s$%"'#\\\u0000-\u001f\u007f]/;

/**
 * Throw `sshUnsafeValue` (400) when `value` cannot be placed in an ssh_config
 * line or an argv slot without changing its meaning.
 * @param {unknown} value
 * @param {string} field
 * @returns {string}
 */
export function assertSafeSshValue(value, field) {
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !text || text.startsWith('-') || UNSAFE_RE.test(text) || text.length > 1024) {
    throw new ProjectStoreError('sshUnsafeValue', 400, field);
  }
  return text;
}

/**
 * @typedef {{
 *   alias: string, hostname: string, port: number, user?: string,
 *   identityFile: string, knownHostsFile: string, proxyJump?: string,
 *   hostKeyProbe?: boolean,
 * }} HopBlock
 */

/**
 * One `Host` block with the full option set. `hostKeyProbe` turns the block
 * into a host-key fetch: `accept-new` into an empty temporary known_hosts file
 * and no authentication at all.
 * @param {HopBlock} hop
 * @param {string} field
 */
function hostBlock(hop, field) {
  const alias = assertSafeSshValue(hop.alias, `${field}.alias`);
  const lines = [
    `Host ${alias}`,
    `  HostName ${assertSafeSshValue(hop.hostname, `${field}.hostname`)}`,
  ];
  if (hop.user) lines.push(`  User ${assertSafeSshValue(hop.user, `${field}.user`)}`);
  const port = Number(hop.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ProjectStoreError('sshUnsafeValue', 400, `${field}.port`);
  lines.push(
    `  Port ${port}`,
    `  IdentityFile ${assertSafeSshValue(hop.identityFile, `${field}.identityFile`)}`,
    '  IdentitiesOnly yes',
    `  PreferredAuthentications ${hop.hostKeyProbe ? 'none' : 'publickey'}`,
    '  BatchMode yes',
    `  StrictHostKeyChecking ${hop.hostKeyProbe ? 'accept-new' : 'yes'}`,
    `  UserKnownHostsFile ${assertSafeSshValue(hop.knownHostsFile, `${field}.knownHostsFile`)}`,
    '  ConnectTimeout 5',
    '  ConnectionAttempts 1',
  );
  if (hop.proxyJump) lines.push(`  ProxyJump ${assertSafeSshValue(hop.proxyJump, `${field}.proxyJump`)}`);
  return lines.join('\n');
}

/**
 * Render the config text. The bastion block (when present) comes first; the
 * target block carries `ProxyJump <bastion alias>`.
 * @param {{ target: HopBlock, bastion?: HopBlock | null }} hops
 * @returns {string}
 */
export function renderTmpSshConfig({ target, bastion = null }) {
  if (bastion && bastion.alias === target.alias) throw new ProjectStoreError('sshUnsafeValue', 400, 'bastion.alias');
  const blocks = [];
  if (bastion) blocks.push(hostBlock({ ...bastion, proxyJump: '', hostKeyProbe: false }, 'bastion'));
  blocks.push(hostBlock({ ...target, proxyJump: bastion ? bastion.alias : '' }, 'target'));
  return `${blocks.join('\n\n')}\n`;
}

/**
 * Run `fn` with a fresh private temporary directory (0o700) and remove it
 * afterwards, also when `fn` throws.
 * @template T
 * @param {(dir: string) => Promise<T>} fn
 * @param {{ tmpRoot?: string }} [opts]
 * @returns {Promise<T>}
 */
export async function withPrivateTmpDir(fn, { tmpRoot } = {}) {
  const dir = fs.mkdtempSync(path.join(tmpRoot || os.tmpdir(), 'cretli-ssh-'));
  try {
    fs.chmodSync(dir, 0o700);
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Create a file with mode 0o600 that must not exist yet.
 * @param {string} file
 * @param {string} content
 */
export function writePrivateFile(file, content) {
  fs.writeFileSync(file, content, { mode: 0o600, flag: 'wx' });
  fs.chmodSync(file, 0o600);
  return file;
}
