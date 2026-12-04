/**
 * Alias conflict detection for the generated ssh config.
 *
 * ssh uses the first value it finds for an option, so a user block placed
 * before the `Include` line (or a pattern such as `Host shop-*`) wins over the
 * Cretli block for the same alias. To find that, the user's config is copied
 * (0o600, private temp dir) without the Include of `cretli-*` files, and
 * `ssh -G -F <copy>` is run for each alias `A` and for a random alias `C`
 * that no config names. Without a user block both outputs are equal up to
 * the alias itself (`hostname A`, a `controlpath` built from `%h`); every
 * occurrence of `A` as a whole token is replaced by `C` before the full
 * key-value sets are compared. Any remaining difference is a conflict: a
 * changed `hostname`/`user`/`port`, or an injected `proxycommand`,
 * `remotecommand`, `identityagent`, `localcommand`…
 *
 * The result only changes the manual command shown to the human; "Connect"
 * always uses `ssh -F <file>` and never reads the user's config.
 */

import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { withPrivateTmpDir, writePrivateFile } from './ssh-tmp-config.js';
import { defaultSshRunner } from './ssh-keys.js';
import { stripCretliIncludes } from './ssh-config.js';

const SSH_G_TIMEOUT_MS = 10_000;

/**
 * `ssh -G` output as key → ordered list of values (keys like `identityfile`
 * repeat).
 * @param {string} text
 * @returns {Map<string, string[]>}
 */
export function parseSshGPairs(text) {
  /** @type {Map<string, string[]>} */
  const pairs = new Map();
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const space = line.indexOf(' ');
    const key = (space < 0 ? line : line.slice(0, space)).toLowerCase();
    const value = space < 0 ? '' : line.slice(space + 1);
    const list = pairs.get(key) || [];
    list.push(value);
    pairs.set(key, list);
  }
  return pairs;
}

/**
 * Replace `alias` by `control` where it stands as a whole token: the full
 * value or a host/path segment (bounded by characters an alias cannot hold).
 * @param {string} value
 * @param {string} alias
 * @param {string} control
 */
export function replaceAliasToken(value, alias, control) {
  const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return value.replace(new RegExp(`(^|[^A-Za-z0-9._-])${escaped}(?=$|[^A-Za-z0-9._-])`, 'g'), (_m, lead) => `${lead}${control}`);
}

/**
 * `%C` in a ControlPath is a hash over the host name, so it differs between
 * any two aliases; the hash itself is not a conflict.
 * @param {string} key
 * @param {string} value
 */
function normalizeHash(key, value) {
  return key === 'controlpath' ? value.replace(/\b[0-9a-f]{40}\b/g, '<hash>') : value;
}

/**
 * Keys whose values differ between the alias and the control output after
 * normalization (empty array = no conflict).
 * @param {string} aliasOutput
 * @param {string} controlOutput
 * @param {string} alias
 * @param {string} control
 */
export function compareSshG(aliasOutput, controlOutput, alias, control) {
  const a = parseSshGPairs(aliasOutput);
  const c = parseSshGPairs(controlOutput);
  const keys = [...new Set([...a.keys(), ...c.keys()])].sort();
  return keys.filter((key) => {
    const av = a.get(key) || [];
    const cv = c.get(key) || [];
    if (av.length !== cv.length) return true;
    return av.some((value, i) => {
      const other = normalizeHash(key, cv[i]);
      return normalizeHash(key, value) !== other && normalizeHash(key, replaceAliasToken(value, alias, control)) !== other;
    });
  });
}

/** Random alias of the same character class as registry aliases. */
export function randomControlAlias() {
  return `cretli-ctl-${randomBytes(6).toString('hex')}`;
}

/**
 * @param {{
 *   aliases: string[], userConfigText: string, homeDir: string, file: string,
 *   runner?: import('./ssh-keys.js').SshRunner, tmpRoot?: string, controlAlias?: string,
 * }} input
 * @returns {Promise<{ available: boolean, conflicts: Array<{ alias: string, keys: string[] }>, errors: string[] }>}
 */
export async function detectAliasConflicts({ aliases, userConfigText, homeDir, file, runner = defaultSshRunner, tmpRoot, controlAlias }) {
  const copy = stripCretliIncludes({ userConfigText, homeDir, file });
  let control = controlAlias || randomControlAlias();
  while (!controlAlias && copy.includes(control)) control = randomControlAlias();
  return withPrivateTmpDir(async (dir) => {
    const configCopy = writePrivateFile(path.join(dir, 'config'), copy.endsWith('\n') || !copy ? copy : `${copy}\n`);
    const run = (/** @type {string} */ alias) => runner('ssh', ['-G', '-F', configCopy, '--', alias], { timeoutMs: SSH_G_TIMEOUT_MS });
    const base = await run(control);
    if (base.code !== 0) return { available: false, conflicts: [], errors: [base.error === 'ENOENT' ? 'sshMissing' : 'sshConfigUnreadable'] };
    const conflicts = [];
    const errors = [];
    for (const alias of aliases) {
      const res = await run(alias);
      if (res.code !== 0) { errors.push(alias); continue; }
      const keys = compareSshG(res.stdout, base.stdout, alias, control);
      if (keys.length) conflicts.push({ alias, keys });
    }
    return { available: true, conflicts, errors };
  }, { tmpRoot });
}
