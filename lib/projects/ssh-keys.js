/**
 * SSH key inventory and the key record store (`data/ssh-keys.json`).
 *
 * Cretli never opens a private key file. The inventory reads only public data:
 * `ssh-keygen -lf <file>.pub` and the `.pub` text for keys on disk, and
 * `ssh-add -L` for keys loaded in an agent (including the Bitwarden agent). A
 * private key without a `.pub` sibling is only reported by name, with an
 * instruction for the human. Host suggestions come from `ssh -G <alias>` for
 * the aliases of `~/.ssh/config` and from unhashed `known_hosts` entries.
 *
 * The only files Cretli writes under `~/.ssh` are `cretli-keys/<fp>.pub`
 * (public keys of agent keys, so `IdentityFile` can pick one agent key) and
 * `cretli-known_hosts` (host keys confirmed by a human). The user's
 * `~/.ssh/known_hosts` is never written.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { resolveDataPath } from '../runtime-paths.js';
import { ProjectStoreError, ALIAS_RE, HOSTNAME_RE, USER_RE } from './validate.js';
import { assertSafeSshValue, withPrivateTmpDir, writePrivateFile } from './ssh-tmp-config.js';

export const SSH_KEYS_FILE_NAME = 'ssh-keys.json';
export const CRETLI_KNOWN_HOSTS = 'cretli-known_hosts';
export const CRETLI_KEYS_DIR = 'cretli-keys';
export const KEY_LOCATION_KINDS = Object.freeze(['file', 'agent', 'bitwarden', 'external']);
const FILE_VERSION = 1;
const SHA256_FP_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;
const PUBLIC_KEY_RE = /^(ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-nistp(?:256|384|521)|sk-(?:ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)\s+([A-Za-z0-9+/]+={0,3})(?:\s+(.*))?$/;
/** Files in `~/.ssh` that are never keys. */
const NON_KEY_NAMES = new Set([
  'config', 'known_hosts', 'known_hosts.old', 'authorized_keys', 'authorized_keys2', 'environment', 'rc',
  CRETLI_KNOWN_HOSTS, `${CRETLI_KNOWN_HOSTS}.old`,
]);
const ITEM_NAME_MAX = 200;
const RUN_TIMEOUT_MS = 15_000;

/**
 * @typedef {{ code: number | null, stdout: string, stderr: string, timedOut?: boolean, error?: string }} RunResult
 * @typedef {(command: string, args: string[], opts?: { timeoutMs?: number }) => Promise<RunResult>} SshRunner
 */

/**
 * Default runner: `execFile` with an argv array, never a shell; stdin closed.
 * @type {SshRunner}
 */
export function defaultSshRunner(command, args, { timeoutMs = RUN_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const child = execFile(command, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const anyErr = /** @type {any} */ (err);
      resolve({
        code: anyErr ? (typeof anyErr.code === 'number' ? anyErr.code : null) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        timedOut: Boolean(anyErr?.killed && anyErr?.signal),
        ...(anyErr && typeof anyErr.code === 'string' ? { error: anyErr.code } : {}),
      });
    });
    child.stdin?.end();
  });
}

/**
 * SHA256 fingerprint (`ssh-keygen -l` format) of a base64 key blob.
 * @param {string} blob
 */
export function fingerprintOfBlob(blob) {
  return `SHA256:${createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/, '')}`;
}

/**
 * File name for `~/.ssh/cretli-keys/`: the SHA256 digest as hex, so a
 * fingerprint containing `/` or `+` never becomes a path separator.
 * @param {string} fingerprint
 */
export function cretliKeyFileName(fingerprint) {
  if (!SHA256_FP_RE.test(String(fingerprint || ''))) throw new ProjectStoreError('sshKeyUnknown', 400, 'fingerprint');
  return `${Buffer.from(fingerprint.slice('SHA256:'.length), 'base64').toString('hex')}.pub`;
}

/**
 * Parse one line of `ssh-keygen -l` output: `256 SHA256:… comment (ED25519)`.
 * @param {string} line
 */
export function parseKeygenLine(line) {
  const m = /^(\d+)\s+(SHA256:[A-Za-z0-9+/]{43})\s+(.*?)\s*\(([A-Z0-9-]+)\)\s*$/.exec(String(line || '').trim());
  if (!m) return null;
  const comment = m[3] === 'no comment' ? '' : m[3];
  return { bits: Number(m[1]), fingerprint: m[2], comment, type: m[4] };
}

/**
 * Parse an OpenSSH public key line (`.pub` file or `ssh-add -L`).
 * @param {string} line
 */
export function parsePublicKeyLine(line) {
  const m = PUBLIC_KEY_RE.exec(String(line || '').trim());
  if (!m) return null;
  return { keyType: m[1], blob: m[2], comment: (m[3] || '').trim(), publicKey: `${m[1]} ${m[2]}` };
}

/**
 * Paths used by the inventory; everything is injectable for tests.
 * @param {{ homeDir?: string }} [opts]
 */
export function sshPaths({ homeDir } = {}) {
  const sshDir = path.join(homeDir || os.homedir(), '.ssh');
  return {
    sshDir,
    config: path.join(sshDir, 'config'),
    knownHosts: path.join(sshDir, 'known_hosts'),
    cretliKnownHosts: path.join(sshDir, CRETLI_KNOWN_HOSTS),
    cretliKeysDir: path.join(sshDir, CRETLI_KEYS_DIR),
  };
}

/**
 * Store of key records. One record per (fingerprint, instance): the same key
 * may live on another machine (or the Windows side of WSL) as another record.
 * @param {{ dataDir?: string }} [opts]
 */
export function createSshKeyStore({ dataDir } = {}) {
  const file = path.join(dataDir || resolveDataPath(), SSH_KEYS_FILE_NAME);

  function storageError() { return new ProjectStoreError('sshKeyStorageUnavailable', 503); }

  /** @returns {any[]} */
  function list() {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (/** @type {any} */ (err)?.code === 'ENOENT') return [];
      throw storageError();
    }
    let doc;
    try { doc = JSON.parse(raw); } catch { throw storageError(); }
    if (!doc || !Array.isArray(doc.keys)) throw storageError();
    try { fs.chmodSync(file, 0o600); } catch { /* Best effort on read-only mounts. */ }
    return doc.keys;
  }

  /** @param {any[]} keys */
  function write(keys) {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(temporary, `${JSON.stringify({ version: FILE_VERSION, keys }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, file);
    } catch {
      try { fs.unlinkSync(temporary); } catch { /* May not exist. */ }
      throw storageError();
    }
  }

  return {
    file,
    list,
    putManaged(record, previousFingerprint, at) {
      const keys = list();
      if (previousFingerprint) {
        const old = keys.find((key) => key.fingerprint === previousFingerprint && key.location?.instance === record.location.instance);
        if (old) old.retiredAt = at;
      }
      keys.push(record);
      write(keys);
    },
    /**
     * Merge the keys seen by one inventory run of `instance`. Records of other
     * instances are untouched; records of this instance not seen now keep
     * their old `lastSeen`.
     * @param {string} instance
     * @param {Array<{ fingerprint: string, type: string, bits?: number, comment: string, publicKey: string, location: any }>} seen
     * @param {string} now
     */
    merge(instance, seen, now) {
      const keys = list();
      for (const key of seen) {
        const index = keys.findIndex((k) => k.fingerprint === key.fingerprint && k.location?.instance === instance);
        const old = index >= 0 ? keys[index] : null;
        // A key found on disk wins over the agent copy; a human-set bitwarden/external kind is kept.
        let location = { ...key.location, instance };
        if (old && key.location.kind === 'agent' && old.location?.kind !== 'agent') location = old.location;
        const record = {
          ...old,
          fingerprint: key.fingerprint,
          type: key.type,
          ...(key.bits ? { bits: key.bits } : {}),
          comment: key.comment,
          publicKey: key.publicKey,
          location,
          firstSeen: old?.firstSeen || now,
          lastSeen: now,
        };
        if (index >= 0) keys[index] = record;
        else keys.push(record);
      }
      write(keys);
      return keys;
    },
    /**
     * Human edit of a non-file key location (agent ↔ bitwarden ↔ external, item name).
     * @param {string} instance
     * @param {string} fingerprint
     * @param {unknown} input
     */
    updateLocation(instance, fingerprint, input) {
      const keys = list();
      const index = keys.findIndex((k) => k.fingerprint === fingerprint && k.location?.instance === instance);
      if (index < 0) throw new ProjectStoreError('sshKeyUnknown', 404, 'fingerprint');
      const body = /** @type {any} */ (input && typeof input === 'object' ? input : {});
      const kind = String(body.kind || '');
      if (!['agent', 'bitwarden', 'external'].includes(kind) || keys[index].location.kind === 'file') {
        throw new ProjectStoreError('projectInvalid', 400, 'location.kind');
      }
      const itemName = String(body.itemName || '').trim();
      // eslint-disable-next-line no-control-regex
      if (itemName.length > ITEM_NAME_MAX || /[\u0000-\u001f\u007f]/.test(itemName)) throw new ProjectStoreError('projectInvalid', 400, 'location.itemName');
      keys[index] = { ...keys[index], location: { kind, ...(itemName ? { itemName } : {}), instance } };
      write(keys);
      return keys[index];
    },
  };
}

/**
 * Host aliases declared in `~/.ssh/config` (no wildcards or negations).
 * @param {string} text
 */
export function parseConfigAliases(text) {
  const aliases = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const m = /^\s*Host(?:\s*=\s*|\s+)(.+)$/i.exec(raw);
    if (!m) continue;
    for (const name of m[1].split(/\s+/)) {
      if (name && ALIAS_RE.test(name) && !aliases.includes(name)) aliases.push(name);
    }
  }
  return aliases;
}

/**
 * `ssh -G` output (lowercase `key value` lines).
 * @param {string} text
 * @param {string} homeDir
 */
export function parseSshG(text, homeDir) {
  /** @type {{ hostname: string, user: string, port: number, identityFiles: string[], proxyJump: string }} */
  const out = { hostname: '', user: '', port: 22, identityFiles: [], proxyJump: '' };
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^(\S+)\s+(.*)$/.exec(line.trim());
    if (!m) continue;
    const [, key, value] = m;
    if (key === 'hostname') out.hostname = value;
    else if (key === 'user') out.user = value;
    else if (key === 'port') out.port = Number(value) || 22;
    else if (key === 'identityfile') out.identityFiles.push(value.replace(/^~(?=\/)/, homeDir));
    else if (key === 'proxyjump' && value !== 'none') out.proxyJump = value;
  }
  return out;
}

/**
 * Unhashed host names of a known_hosts file plus the count of hashed entries.
 * @param {string} text
 */
export function parseKnownHostsNames(text) {
  /** @type {Array<{ hostname: string, port: number }>} */
  const hosts = [];
  let hashed = 0;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('@')) continue;
    const field = line.split(/\s+/)[0];
    if (field.startsWith('|1|')) { hashed += 1; continue; }
    for (const pattern of field.split(',')) {
      const bracket = /^\[([^\]]+)\]:(\d+)$/.exec(pattern);
      const hostname = bracket ? bracket[1] : pattern;
      const port = bracket ? Number(bracket[2]) : 22;
      if (!HOSTNAME_RE.test(hostname) || /[*?!]/.test(hostname)) continue;
      if (!hosts.some((h) => h.hostname === hostname && h.port === port)) hosts.push({ hostname, port });
    }
  }
  return { hosts, hashed };
}

/**
 * known_hosts host field for an endpoint.
 * @param {string} hostname
 * @param {number} port
 */
export function knownHostsPattern(hostname, port) {
  return Number(port) === 22 ? hostname : `[${hostname}]:${port}`;
}

/**
 * Inventory and helper-file service bound to one HOME, data dir and runner.
 * @param {{ homeDir?: string, dataDir?: string, tmpRoot?: string, runner?: SshRunner, instance?: string, now?: () => Date, fsApi?: typeof fs }} [opts]
 */
export function createSshKeyInventory({ homeDir, dataDir, tmpRoot, runner = defaultSshRunner, instance, now = () => new Date(), fsApi = fs } = {}) {
  const home = homeDir || os.homedir();
  const paths = sshPaths({ homeDir: home });
  const keyStore = createSshKeyStore({ dataDir });
  const instanceName = instance || os.hostname();

  /** @param {string} file */
  function readOptional(file) {
    try { return fsApi.readFileSync(file, 'utf8'); } catch { return ''; }
  }

  /** Keys currently loaded in the agent (empty when there is no agent). */
  async function agentKeys() {
    const res = await runner('ssh-add', ['-L']);
    if (res.code !== 0) return { available: res.code === 1, keys: [] };
    const keys = res.stdout.split(/\r?\n/).map(parsePublicKeyLine).filter(Boolean)
      .map((k) => ({ .../** @type {any} */ (k), fingerprint: fingerprintOfBlob(/** @type {any} */ (k).blob) }));
    return { available: true, keys };
  }

  /**
   * Fingerprint, bits and type for agent keys: `ssh-keygen -lf` over a
   * temporary file holding only their public lines.
   * @param {any[]} keys
   */
  async function describeAgentKeys(keys) {
    if (!keys.length) return [];
    return withPrivateTmpDir(async (dir) => {
      const file = writePrivateFile(path.join(dir, 'agent.pub'), `${keys.map((k) => `${k.publicKey} ${k.comment}`.trim()).join('\n')}\n`);
      const res = await runner('ssh-keygen', ['-lf', file]);
      const described = new Map(res.stdout.split(/\r?\n/).map(parseKeygenLine).filter(Boolean).map((d) => [/** @type {any} */ (d).fingerprint, d]));
      return keys.map((k) => {
        const d = /** @type {any} */ (described.get(k.fingerprint));
        return {
          fingerprint: k.fingerprint,
          type: d?.type || k.keyType,
          ...(d?.bits ? { bits: d.bits } : {}),
          comment: k.comment,
          publicKey: k.publicKey,
          location: { kind: 'agent' },
        };
      });
    }, { tmpRoot });
  }

  /** Scan `~/.ssh`: public key files and private keys without a `.pub` sibling. */
  async function fileKeys() {
    let entries = [];
    try { entries = fsApi.readdirSync(paths.sshDir, { withFileTypes: true }); } catch { return { keys: [], privateWithoutPub: [] }; }
    const names = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));
    const keys = [];
    const privateWithoutPub = [];
    for (const name of [...names].sort()) {
      if (name.endsWith('.pub')) {
        const pubPath = path.join(paths.sshDir, name);
        const res = await runner('ssh-keygen', ['-lf', pubPath]);
        const d = res.code === 0 ? parseKeygenLine(res.stdout.split(/\r?\n/)[0]) : null;
        const pub = parsePublicKeyLine(readOptional(pubPath).split(/\r?\n/)[0]);
        if (!d || !pub || fingerprintOfBlob(pub.blob) !== d.fingerprint) continue;
        const privatePath = pubPath.slice(0, -'.pub'.length);
        keys.push({
          fingerprint: d.fingerprint, type: d.type, bits: d.bits, comment: d.comment, publicKey: pub.publicKey,
          location: { kind: 'file', path: privatePath, hasPrivate: names.has(name.slice(0, -'.pub'.length)) },
        });
        continue;
      }
      if (NON_KEY_NAMES.has(name) || name.endsWith('.old') || names.has(`${name}.pub`)) continue;
      // Name-based guess only: the file itself is never opened.
      if (/^id_/.test(name) || /\.(?:pem|key)$/.test(name)) privateWithoutPub.push(name);
    }
    return { keys, privateWithoutPub };
  }

  /** Host suggestions from `~/.ssh/config` (via `ssh -G`) and unhashed known_hosts. */
  async function hostSuggestions() {
    const aliases = parseConfigAliases(readOptional(paths.config));
    const fromConfig = [];
    for (const alias of aliases) {
      const res = await runner('ssh', ['-G', '--', alias]);
      if (res.code !== 0) continue;
      const g = parseSshG(res.stdout, home);
      if (!HOSTNAME_RE.test(g.hostname) || (g.user && !USER_RE.test(g.user))) continue;
      fromConfig.push({ source: 'config', alias, hostname: g.hostname, port: g.port, user: g.user, identityFiles: g.identityFiles, proxyJump: g.proxyJump });
    }
    const known = parseKnownHostsNames(readOptional(paths.knownHosts));
    const fromKnownHosts = known.hosts
      .filter((h) => !fromConfig.some((c) => c.hostname === h.hostname && c.port === h.port))
      .map((h) => ({ source: 'known_hosts', ...h }));
    return { hosts: [...fromConfig, ...fromKnownHosts], hashedKnownHosts: known.hashed };
  }

  return {
    paths,
    keyStore,
    instance: instanceName,
    agentKeys,
    hostSuggestions,
    /** Full inventory; merges the seen keys into `data/ssh-keys.json`. */
    async refresh() {
      const files = await fileKeys();
      const agent = await agentKeys();
      const agentRecords = await describeAgentKeys(agent.keys.filter((k) => !files.keys.some((f) => f.fingerprint === k.fingerprint)));
      const seen = [...files.keys.map(({ location: { hasPrivate: _h, ...location }, ...rest }) => ({ ...rest, location })), ...agentRecords];
      const keys = keyStore.merge(instanceName, seen, now().toISOString());
      const suggestions = await hostSuggestions();
      return {
        instance: instanceName,
        keys,
        inAgent: agent.keys.map((k) => k.fingerprint),
        agentAvailable: agent.available,
        privateWithoutPub: files.privateWithoutPub,
        missingPrivate: files.keys.filter((k) => !k.location.hasPrivate).map((k) => k.fingerprint),
        suggestions,
      };
    },
    /**
     * Write `~/.ssh/cretli-keys/<hex>.pub` for one key (directory 0o700, file 0o600).
     * @param {{ fingerprint: string, publicKey: string, comment?: string }} key
     */
    ensureCretliKeyFile(key) {
      const pub = parsePublicKeyLine(key.publicKey);
      if (!pub || fingerprintOfBlob(pub.blob) !== key.fingerprint) throw new ProjectStoreError('sshKeyUnknown', 400, 'publicKey');
      fs.mkdirSync(paths.cretliKeysDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(paths.cretliKeysDir, 0o700);
      const file = path.join(paths.cretliKeysDir, cretliKeyFileName(key.fingerprint));
      const temporary = `${file}.${randomUUID()}.tmp`;
      fs.writeFileSync(temporary, `${pub.publicKey}\n`, { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, file);
      return assertSafeSshValue(file, 'identityFile');
    },
    /**
     * Whether `cretli-known_hosts` already holds a key for the endpoint.
     * @param {string} hostname
     * @param {number} port
     */
    hasConfirmedHostKey(hostname, port) {
      const wanted = knownHostsPattern(hostname, port);
      return readOptional(paths.cretliKnownHosts).split(/\r?\n/).some((line) => {
        const field = line.trim().split(/\s+/)[0];
        return field && !line.trim().startsWith('#') && field.split(',').includes(wanted);
      });
    },
    /**
     * Append confirmed host key lines to `cretli-known_hosts` (0o600).
     * @param {string} hostname
     * @param {number} port
     * @param {string[]} keyLines - `<type> <base64>` pairs
     */
    appendConfirmedHostKeys(hostname, port, keyLines) {
      const pattern = knownHostsPattern(hostname, port);
      fs.mkdirSync(paths.sshDir, { recursive: true, mode: 0o700 });
      const text = keyLines.map((line) => `${pattern} ${line}\n`).join('');
      fs.appendFileSync(paths.cretliKnownHosts, text, { mode: 0o600 });
      fs.chmodSync(paths.cretliKnownHosts, 0o600);
    },
  };
}
