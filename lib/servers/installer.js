/**
 * "Prepare audit": installer packages rendered from
 * `scripts/server-agent/install.sh.tmpl` (stage 4a).
 *
 * One package per **server identity** (`hostname:port`, lower case): registry
 * hosts that reach the same server (directly and through a bastion, or from
 * two environments) share one package with the union of their roles and
 * `from=` sources, because the installer keeps exactly one managed
 * `authorized_keys` line per server.
 *
 * Roles and `--from` per identity:
 *  - a registry host is a target (`--target`, forced `cretli-agent`) unless
 *    another host uses it as `jumpHostId`; a record used as a bastion is
 *    bastion-only (`command="/bin/false"`). To audit a bastion server as well,
 *    register it a second time as a plain host: records with the same identity
 *    merge into one package with both roles;
 *  - a bastion adds `--bastion-for <HostName>:<port>` for each target behind
 *    it, with the exact `HostName` string the collector writes in its
 *    temporary `-F` config (sshd compares `permitopen` literally);
 *  - reached directly → `serverAudit.fromAddresses`; behind a bastion → the
 *    bastion's `egressAddress`; both → the union.
 * A missing source blocks that package (`from-addresses-empty`,
 * `bastion-egress-missing`) instead of rendering an incomplete `from=`.
 *
 * Generating a package records a hash of its parameters; when the registry,
 * the setting or the key changes later, the package is reported `stale` (UI:
 * "Update on the bastion") instead of producing a second line.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ProjectStoreError, isAddressOrCidr } from '../projects/validate.js';
import { parsePublicKeyLine } from '../projects/ssh-keys.js';
import { createServerAuditStore } from './audit-key-store.js';

export const SERVER_AGENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/server-agent');
export const FROM_ADDRESSES_MAX = 20;
/** Shipped next to the rendered installer. */
const PACKAGE_FILES = Object.freeze([
  { name: 'cretli-agent', mode: '0755' },
  { name: 'root-helper', mode: '0755' },
  { name: 'uninstall.sh', mode: '0755' },
  { name: 'cretli-ops', mode: '0755' },
  { name: 'ops-helper', mode: '0755' },
  { name: 'ops-exec', mode: '0755' },
  { name: 'apt-ops-main.conf.in', mode: '0644' },
]);
const INSTANCE_ID_RE = /^[a-f0-9]{16}$/;
/** `valid_dest` of the installer: DNS-ish names only (no `_`), or bracketed IPv6. */
const DEST_HOST_RE = /^(?!-)(?!\.)[A-Za-z0-9.-]{1,253}$/;

/**
 * Server identity used to merge registry hosts.
 * @param {{ hostname: string, port: number | string }} host
 */
export function serverIdentity(host) {
  return `${String(host.hostname || '').toLowerCase()}:${Number(host.port) || 22}`;
}

/**
 * `--bastion-for` destination with the exact HostName string of the target.
 * @param {{ hostname: string, port: number | string }} host
 * @returns {string | null} null when the installer would refuse the name
 */
export function permitOpenDest(host) {
  const port = Number(host.port) || 22;
  const name = String(host.hostname || '');
  if (name.includes(':')) return isAddressOrCidr(name) && !name.includes('/') ? `[${name}]:${port}` : null;
  return DEST_HOST_RE.test(name) ? `${name}:${port}` : null;
}

/**
 * Validate the `serverAudit.fromAddresses` setting.
 * @param {unknown} input
 * @returns {string[]}
 */
export function normalizeFromAddresses(input) {
  if (!Array.isArray(input) || input.length > FROM_ADDRESSES_MAX) throw new ProjectStoreError('serverAuditFromInvalid', 400, 'fromAddresses');
  const out = [];
  input.forEach((value, i) => {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!isAddressOrCidr(text)) throw new ProjectStoreError('serverAuditFromInvalid', 400, `fromAddresses[${i}]`);
    if (!out.includes(text)) out.push(text);
  });
  return out;
}

/** @param {any[]} projects */
function hostIndex(projects) {
  /** @type {Map<string, any>} */
  const hosts = new Map();
  for (const project of projects || []) {
    for (const env of project.environments || []) for (const host of env.hosts || []) hosts.set(host.id, host);
  }
  return hosts;
}

/**
 * Compute the package parameters of every server identity in the registry.
 * Pure: no I/O.
 * @param {{ projects: any[], fromAddresses: string[] }} input
 */
export function planPackages({ projects, fromAddresses }) {
  const hosts = hostIndex(projects);
  /** @type {Map<string, { identity: string, hostname: string, port: number, hostIds: string[], target: boolean, bastionFor: Set<string>, from: Set<string>, blocked: Array<Record<string, string>> }>} */
  const plans = new Map();
  /** @param {any} host */
  function plan(host) {
    const identity = serverIdentity(host);
    let entry = plans.get(identity);
    if (!entry) {
      entry = { identity, hostname: String(host.hostname).toLowerCase(), port: Number(host.port) || 22, hostIds: [], target: false, bastionFor: new Set(), from: new Set(), blocked: [] };
      plans.set(identity, entry);
    }
    if (!entry.hostIds.includes(host.id)) entry.hostIds.push(host.id);
    return entry;
  }
  /** @param {any} entry @param {Record<string, string>} reason */
  function block(entry, reason) {
    if (!entry.blocked.some((b) => b.reason === reason.reason && b.hostId === reason.hostId)) entry.blocked.push(reason);
  }

  const usedAsBastion = new Set([...hosts.values()].map((h) => h.jumpHostId).filter(Boolean));
  for (const host of hosts.values()) {
    const entry = plan(host);
    if (!usedAsBastion.has(host.id)) entry.target = true;
    const bastion = host.jumpHostId ? hosts.get(host.jumpHostId) : null;
    if (bastion) {
      if (bastion.egressAddress) entry.from.add(bastion.egressAddress);
      else block(entry, { reason: 'bastion-egress-missing', hostId: bastion.id });
      const dest = permitOpenDest(host);
      if (dest) plan(bastion).bastionFor.add(dest);
      else block(plan(bastion), { reason: 'target-hostname-unsupported', hostId: host.id });
    } else {
      if (!fromAddresses.length) block(entry, { reason: 'from-addresses-empty', hostId: host.id });
      for (const address of fromAddresses) entry.from.add(address);
    }
  }

  return [...plans.values()].map((entry) => {
    const bastionFor = [...entry.bastionFor].sort();
    const from = [...entry.from].sort();
    const args = [
      ...(entry.target ? ['--target'] : []),
      ...bastionFor.flatMap((dest) => ['--bastion-for', dest]),
      ...from.flatMap((address) => ['--from', address]),
    ];
    return { identity: entry.identity, hostname: entry.hostname, port: entry.port, hostIds: entry.hostIds, target: entry.target, bastionFor, from, args, blocked: entry.blocked };
  });
}

/**
 * Hash of what ends up in the managed `authorized_keys` line.
 * @param {{ target: boolean, bastionFor: string[], from: string[] }} plan
 * @param {string} fingerprint
 */
export function paramsHashOf(plan, fingerprint, opsFingerprint = '') {
  const params = { target: plan.target, bastionFor: plan.bastionFor, from: plan.from, key: fingerprint, ...(opsFingerprint ? { opsKey: opsFingerprint } : {}) };
  return `sha256:${createHash('sha256').update(JSON.stringify(params)).digest('hex')}`;
}

/**
 * Why a recorded package no longer matches its current parameters.
 * @param {any} recorded - `params` stored when the package was generated
 * @param {{ target: boolean, bastionFor: string[], from: string[] }} plan
 * @param {string} fingerprint
 */
function staleReasons(recorded, plan, fingerprint) {
  const reasons = [];
  if (!recorded) return reasons;
  if (JSON.stringify(recorded.bastionFor || []) !== JSON.stringify(plan.bastionFor)) reasons.push('bastion-targets-changed');
  if (JSON.stringify(recorded.from || []) !== JSON.stringify(plan.from)) reasons.push('from-changed');
  if (Boolean(recorded.target) !== plan.target) reasons.push('roles-changed');
  if (recorded.key !== fingerprint) reasons.push('key-rotated');
  return reasons;
}

/**
 * Render the installer template. Only a validated public key and instance id
 * are substituted, so nothing can break out of the single-quoted assignments.
 * @param {string} template
 * @param {{ publicKey: string, instanceId: string }} values
 */
export function renderInstaller(template, { publicKey, instanceId }) {
  const pub = parsePublicKeyLine(publicKey);
  if (!pub || pub.publicKey !== publicKey) throw new ProjectStoreError('auditKeyMissing', 409);
  if (!INSTANCE_ID_RE.test(instanceId)) throw new ProjectStoreError('serverAuditStorageUnavailable', 503);
  return template.split('@PUBLIC_KEY@').join(publicKey).split('@INSTANCE_ID@').join(instanceId);
}

/** @param {string} arg */
function shellQuote(arg) {
  return /^[A-Za-z0-9_./:@[\]=-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * One self-extracting POSIX script: writes the files into a fresh directory
 * (base64, so no file content can end a here-document) and prints the
 * install command for the human to review and run as root.
 * @param {Array<{ name: string, mode: string, content: string }>} files
 * @param {string[]} args
 */
export function renderBundle(files, args) {
  const lines = [
    '#!/bin/sh',
    '# Cretli audit access package. Review it, then run as root:',
    `#   sh <this file>   (extracts the installer and prints: sh install.sh ${args.map(shellQuote).join(' ')})`,
    'set -eu',
    'umask 077',
    'dir=$(mktemp -d /tmp/cretli-audit.XXXXXXXXXX)',
  ];
  for (const file of files) {
    lines.push(`base64 -d > "$dir/${file.name}" <<'CRETLI_EOF'`);
    lines.push(...(Buffer.from(file.content, 'utf8').toString('base64').match(/.{1,76}/g) || []));
    lines.push('CRETLI_EOF', `chmod ${file.mode} "$dir/${file.name}"`);
  }
  lines.push(`printf '%s\\n' "Files are in $dir. Review them, then run as root:" "  cd $dir && sh install.sh ${args.map(shellQuote).join(' ').replace(/"/g, '\\"')}"`);
  return `${lines.join('\n')}\n`;
}

/**
 * @param {{
 *   projectStore: { list: () => any[], ensureInstanceId: () => string },
 *   auditStore?: ReturnType<typeof createServerAuditStore>,
 *   auditKey: { current: () => any }, opsKey?: { current: () => any },
 *   dataDir?: string, scriptsDir?: string, now?: () => Date,
 * }} opts
 */
export function createInstallerService({ projectStore, auditStore, auditKey, opsKey, dataDir, scriptsDir = SERVER_AGENT_DIR, now = () => new Date() }) {
  const store = auditStore || createServerAuditStore({ dataDir });

  /**
   * Plans relevant to one registry host: its own server and its bastion's.
   * @param {string} hostId
   */
  function relevant(hostId) {
    const projects = projectStore.list();
    const hosts = hostIndex(projects);
    const host = hosts.get(String(hostId || ''));
    if (!host) throw new ProjectStoreError('sshHostUnknown', 404, 'hostId');
    const doc = store.read();
    const plans = planPackages({ projects, fromAddresses: doc.settings.fromAddresses });
    const wanted = new Set([serverIdentity(host)]);
    const bastion = host.jumpHostId ? hosts.get(host.jumpHostId) : null;
    if (bastion) wanted.add(serverIdentity(bastion));
    return { doc, plans: plans.filter((p) => wanted.has(p.identity)), host, bastion };
  }

  /**
   * @param {ReturnType<typeof planPackages>[number]} plan
   * @param {import('./audit-key-store.js').ServerAuditDocument} doc
   * @param {string} fingerprint
   */
  function summarize(plan, doc, fingerprint) {
    const recorded = doc.packages[plan.identity];
    const opsFingerprint = recorded?.params?.opsKey ? opsKey?.current()?.fingerprint || '' : '';
    const hash = fingerprint ? paramsHashOf(plan, fingerprint, opsFingerprint) : '';
    if (recorded?.params?.opsKey && !plan.args.includes('--with-ops')) plan = { ...plan, args: [...plan.args, '--with-ops', '--ops-key', 'ops.pub'] };
    const reasons = recorded && hash !== recorded.paramsHash ? staleReasons(recorded.params, plan, fingerprint) : [];
    const state = plan.blocked.length ? 'blocked' : !recorded ? 'new' : hash === recorded.paramsHash ? 'current' : 'stale';
    return {
      ...plan,
      command: `sh install.sh ${plan.args.map(shellQuote).join(' ')}`,
      state,
      staleReasons: state === 'stale' ? (reasons.length ? reasons : ['params-changed']) : [],
      generatedAt: recorded?.generatedAt || '',
      jumpReady: plan.bastionFor.length ? Boolean(doc.jumpReady[plan.identity]) : false,
    };
  }

  return {
    settings() {
      return { ...store.read().settings };
    },
    /** @param {unknown} input - `{ fromAddresses: string[] }` */
    setSettings(input) {
      const fromAddresses = normalizeFromAddresses(/** @type {any} */ (input)?.fromAddresses);
      store.update((doc) => { doc.settings.fromAddresses = fromAddresses; if (typeof (/** @type {any} */ (input))?.enabled === 'boolean') doc.settings.enabled = (/** @type {any} */ (input)).enabled; });
      return { ...store.read().settings };
    },
    /**
     * Package status for one host (and its bastion) without file contents.
     * @param {string} hostId
     */
    status(hostId) {
      const { doc, plans } = relevant(hostId);
      const fingerprint = auditKey.current()?.fingerprint || '';
      return { keyReady: Boolean(fingerprint), packages: plans.map((p) => summarize(p, doc, fingerprint)) };
    },
    /**
     * Render the packages for one host (and its bastion) and record their
     * parameters. Blocked packages come back without content.
     * @param {string} hostId
     */
    generate(hostId, { withOps = false } = {}) {
      const operationsKey = withOps ? opsKey?.current() : null;
      if (withOps && !operationsKey) throw new ProjectStoreError('ops-key-missing', 409);
      const key = auditKey.current();
      if (!key) throw new ProjectStoreError('auditKeyMissing', 409);
      const instanceId = projectStore.ensureInstanceId();
      const { doc, plans } = relevant(hostId);
      let template;
      /** @type {Array<{ name: string, mode: string, content: string }>} */
      let extras;
      try {
        template = fs.readFileSync(path.join(scriptsDir, 'install.sh.tmpl'), 'utf8');
        extras = PACKAGE_FILES.map((f) => ({ ...f, content: fs.readFileSync(path.join(scriptsDir, f.name), 'utf8') }));
      } catch { throw new ProjectStoreError('serverAuditInstallerUnavailable', 503); }
      const script = renderInstaller(template, { publicKey: key.publicKey, instanceId });
      const at = now().toISOString();
      const out = plans.map((basePlan) => {
        const plan = withOps && basePlan.target ? { ...basePlan, args: [...basePlan.args, '--with-ops', '--ops-key', 'ops.pub'] } : basePlan;
        if (plan.blocked.length) return summarize(plan, doc, key.fingerprint);
        const files = [{ name: 'install.sh', mode: '0755', content: script }, ...extras, ...(withOps && plan.target ? [{ name: 'ops.pub', mode: '0644', content: operationsKey.publicKey + '\n' }] : [])];
        return { ...plan, files, bundle: renderBundle(files, plan.args) };
      });
      store.update((next) => {
        for (const plan of plans) {
          if (plan.blocked.length) continue;
          next.packages[plan.identity] = {
            paramsHash: paramsHashOf(plan, key.fingerprint, withOps && plan.target ? operationsKey.fingerprint : ''),
            generatedAt: at,
            params: { target: plan.target, bastionFor: plan.bastionFor, from: plan.from, key: key.fingerprint, ...(withOps && plan.target ? { opsKey: operationsKey.fingerprint } : {}) },
          };
        }
      });
      const fresh = store.read();
      return {
        keyReady: true,
        packages: out.map((p) => ({ ...summarize(/** @type {any} */ (p), fresh, key.fingerprint), ...('files' in p ? { files: p.files, bundle: p.bundle } : {}) })),
      };
    },
    /**
     * Record a successful connection through a bastion (`audit-jump-ready`).
     * @param {{ hostname: string, port: number }} bastion
     * @param {{ hostname: string, port: number }} target
     */
    markJumpReady(bastion, target) {
      store.update((doc) => { doc.jumpReady[serverIdentity(bastion)] = { at: now().toISOString(), targetIdentity: serverIdentity(target) }; });
    },
  };
}
