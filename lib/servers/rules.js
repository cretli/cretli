/**
 * Server audit rules: deterministic, no LLM.
 *
 * `evaluateRules(previous, current, context)` compares two stored snapshots
 * (or bare snapshots) and returns findings
 * `{ id, key, ruleId, severity, hostId, title, details, episodeId, firstSeen, lastSeen, state }`.
 * `episodeId` is null and `state` is `open`: episodes, acknowledgements and
 * resolution belong to the findings store (`findings-store.js`).
 *
 * - `previous === null` is the baseline (first snapshot of the host): rules
 *   about something *new* do not fire; state rules (unknown key, password
 *   login, root login, alternative auth sources, Match blocks…) always do.
 * - `context.expectedAccess` is the baseline grants plus acknowledged grants
 *   (`buildExpectedAccess`); without it the previous snapshot's grants are used.
 * - `context.keyInventory` lists known fingerprints (strings, `{ fingerprint }`
 *   records, a Set or a Map); without it the unknown-key rule is skipped.
 * - `context.collectorHistory` is `[{ at, result }]`, oldest first: collector
 *   outcomes (host key changed, bastion/package problems, unreachable host).
 * - `context.snapshotHistory` is older records `[{ at, snapshot }]`, oldest
 *   first, used for durations (pending security updates, reboot required),
 *   seen login networks/accounts and the failed-login median.
 *
 * The finding `key` is `ruleId` + the detail that identifies the concrete
 * grant or value; a different detail (another fingerprint, other options,
 * another value) is a different finding.
 */

import { createHash } from 'node:crypto';
import {
  asExpectedAccess, buildExpectedAccess, classifyGrant, grantKey, grantsFromSnapshot, optionsKey, snapshotBody, toGrant,
} from './access-grants.js';

export const SEVERITIES = Object.freeze(['critical', 'high', 'medium', 'info']);
export const DAY_MS = 24 * 60 * 60 * 1000;
export const PENDING_SECURITY_UPDATES_DAYS = 7;
export const REBOOT_REQUIRED_DAYS = 7;
export const UNREACHABLE_STREAK = 3;
export const FAILED_LOGIN_SPIKE_FACTOR = 10;
export const FAILED_LOGIN_WINDOW_DAYS = 7;
/** Oldest `schemaVersion` emitted by a supported `cretli-agent`. */
export const MIN_AGENT_SCHEMA_VERSION = 1;

/** Collector results that mean "could not reach the host". */
export const UNREACHABLE_RESULTS = Object.freeze(['timeout', 'error']);
/** Collector results that did not try to connect: they neither count nor break a streak. */
const NEUTRAL_RESULTS = new Set(['rate-limited', 'bastion-only']);
const AUDIT_PACKAGE_RESULTS = new Set(['jump-target-not-permitted', 'target-auth-denied']);
const SAFE_ROOT_LOGIN = new Set(['no', 'prohibit-password', 'without-password']);
const SECURITY_FIELDS = Object.freeze(['passwordauthentication', 'permitrootlogin', 'authorizedkeysfile']);

/**
 * Every rule id with its severity (the change rules can be downgraded to
 * medium after an `openssh-server` upgrade).
 */
export const RULES = Object.freeze({
  'grant-unknown-key': 'critical',
  'account-uid0-new': 'critical',
  'host-key-changed': 'critical',
  'grant-new': 'high',
  'grant-restriction-lost': 'high',
  'grant-options-changed': 'high',
  'account-new-privileged': 'high',
  'sshd-config-changed': 'high',
  'sshd-config-files-changed': 'high',
  'match-blocks-appeared': 'high',
  'authorized-keys-file-changed': 'high',
  'audit-jump-config-modified': 'high',
  'alt-auth-sources': 'high',
  'password-authentication': 'high',
  'permit-root-login': 'high',
  'password-unlocked': 'high',
  'port-new-public': 'high',
  'login-new-network': 'high',
  'login-new-account': 'high',
  'security-updates-pending': 'high',
  'host-unreachable': 'high',
  'match-blocks': 'medium',
  'unattended-upgrades-inactive': 'medium',
  'fail2ban-inactive': 'medium',
  'firewall-inactive': 'medium',
  'reboot-required': 'medium',
  'agent-outdated': 'medium',
  'authorized-keys-invalid-lines': 'medium',
  'jump-needs-audit-key': 'medium',
  'audit-package-outdated': 'medium',
  'grant-removed': 'info',
  'account-removed': 'info',
  'failed-login-spike': 'info',
  'audit-jump-config-installed': 'info',
});

/** @param {string} value */
function shortHash(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

/**
 * Stable finding id of `(hostId, ruleId, detailKey)`.
 * @param {string} hostId
 * @param {string} ruleId
 * @param {string} detailKey
 */
export function findingId(hostId, ruleId, detailKey) {
  return `sf_${createHash('sha256').update(`${hostId}\u0000${ruleId}\u0000${detailKey}`).digest('hex').slice(0, 24)}`;
}

/** @param {any} inventory */
function inventorySet(inventory) {
  if (!inventory) return null;
  if (inventory instanceof Set) return inventory;
  if (inventory instanceof Map) return new Set(inventory.keys());
  const list = Array.isArray(inventory) ? inventory : Array.isArray(inventory.keys) ? inventory.keys : null;
  if (!list) return null;
  return new Set(list.map((k) => (typeof k === 'string' ? k : k?.fingerprint)).filter((k) => typeof k === 'string'));
}

/** @param {any} record @param {Date} fallback */
function timeOf(record, fallback) {
  const t = Date.parse(record?.at ?? '');
  return Number.isFinite(t) ? t : fallback.getTime();
}

/**
 * The sshd facts of a snapshot; `authorizedKeys` repeats some of them.
 * @param {any} s - bare snapshot
 */
function sshdFacts(s) {
  const sshd = s?.sshd && typeof s.sshd === 'object' ? s.sshd : {};
  const ak = s?.authorizedKeys && typeof s.authorizedKeys === 'object' ? s.authorizedKeys : {};
  return {
    ok: sshd.status === 'ok',
    fields: sshd.status === 'ok' && sshd.fields ? sshd.fields : null,
    configHash: typeof sshd.sshdConfigHash === 'string' ? sshd.sshdConfigHash : null,
    filesHash: sshd.sshdConfigFilesHash ?? ak.sshdConfigFilesHash ?? null,
    matchBlocks: sshd.matchBlocks ?? ak.matchBlocks,
    auditJumpConfig: sshd.auditJumpConfig ?? ak.auditJumpConfig ?? null,
    altAuthSources: Array.isArray(sshd.altAuthSources) ? sshd.altAuthSources : Array.isArray(ak.altAuthSources) ? ak.altAuthSources : [],
  };
}

/** @param {Array<{ name: string, value: string }>} sources */
function altAuthKey(sources) {
  return sources.map((a) => `${a.name}=${a.value}`).sort().join('\n');
}

/** @param {any} s */
function usersByName(s) {
  return new Map((Array.isArray(s?.users) ? s.users : []).map((u) => [u.name, u]));
}

/** @param {string} address */
function isLoopback(address) {
  const a = String(address || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  return a.startsWith('127.') || a === '::1' || a === 'localhost' || a.startsWith('::ffff:127.');
}

/** @param {any} s */
function listeningPorts(s) {
  if (s?.ports?.status !== 'ok' || !Array.isArray(s.ports.listening)) return null;
  return s.ports.listening;
}

/** @param {any} s */
function successfulLogins(s) {
  const block = s?.logins?.successful;
  if (block?.status !== 'ok' || !Array.isArray(block.entries)) return null;
  return block.entries;
}

/** @param {any} s */
function failedTotal(s) {
  const block = s?.logins?.failed24h;
  if (block?.status !== 'ok' || !Array.isArray(block.networks)) return null;
  return block.networks.reduce((sum, n) => sum + (Number(n.failed) || 0), 0);
}

/** @param {number[]} values */
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Earliest time of the streak (newest first) of records satisfying `test`,
 * ending at the current snapshot.
 * @param {Array<{ t: number, s: any }>} timeline - older records, oldest first
 * @param {number} currentTime
 * @param {(s: any) => boolean} test
 */
function streakStart(timeline, currentTime, test) {
  let start = currentTime;
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    if (!test(timeline[i].s)) break;
    start = timeline[i].t;
  }
  return start;
}

/**
 * Trailing collector outcome, ignoring results that did not connect.
 * @param {any[]} history
 */
function meaningfulResults(history) {
  return (Array.isArray(history) ? history : []).filter((h) => h && typeof h.result === 'string' && !NEUTRAL_RESULTS.has(h.result));
}

/**
 * Evaluate every rule.
 * @param {any | null} previousInput - previous record/snapshot, null for the baseline
 * @param {any | null} currentInput - newest record/snapshot (null: only collector rules)
 * @param {{
 *   hostId?: string,
 *   keyInventory?: any,
 *   expectedAccess?: any,
 *   collectorHistory?: Array<{ at?: string, result: string, hop?: string | null }>,
 *   snapshotHistory?: Array<{ at: string, snapshot: any }>,
 *   minAgentSchemaVersion?: number,
 *   instanceId?: string,
 *   now?: Date,
 * }} [context]
 * @returns {any[]}
 */
export function evaluateRules(previousInput, currentInput, context = {}) {
  const now = context.now instanceof Date ? context.now : new Date();
  const nowIso = now.toISOString();
  const hostId = String(context.hostId ?? currentInput?.hostId ?? previousInput?.hostId ?? '');
  const prev = snapshotBody(previousInput);
  const cur = snapshotBody(currentInput);
  const baseline = !prev;
  /** @type {any[]} */
  const findings = [];
  const seen = new Set();

  /**
   * @param {string} ruleId
   * @param {string} detailKey
   * @param {string} title
   * @param {Record<string, any>} details
   * @param {string} [severity]
   */
  function emit(ruleId, detailKey, title, details, severity = RULES[/** @type {keyof typeof RULES} */ (ruleId)]) {
    const key = `${ruleId}:${detailKey}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({
      id: findingId(hostId, ruleId, detailKey),
      key,
      ruleId,
      severity,
      hostId,
      title,
      details,
      episodeId: null,
      firstSeen: nowIso,
      lastSeen: nowIso,
      state: 'open',
    });
  }

  evaluateCollector(context.collectorHistory, emit);
  if (!cur) return findings;

  const curTime = timeOf(currentInput, now);
  // Older records strictly before the current one. The previous snapshot is
  // always part of it, even without a timestamp (bare snapshots), so that
  // "seen before" sets never miss it; it then adds no duration.
  const older = (Array.isArray(context.snapshotHistory) ? context.snapshotHistory : [])
    .map((r) => ({ t: timeOf(r, now), s: snapshotBody(r) }))
    .filter((r) => r.s && r.t < curTime);
  if (prev) {
    const t = Math.min(timeOf(previousInput, new Date(curTime)), curTime);
    for (let i = older.length - 1; i >= 0; i -= 1) if (older[i].t === t) older.splice(i, 1);
    older.push({ t, s: prev });
  }
  const timeline = older.sort((a, b) => a.t - b.t);

  evaluateGrants(prev, cur, context, baseline, emit);
  evaluateAccounts(prev, cur, baseline, emit, context);
  evaluateSshd(prev, cur, baseline, emit);
  evaluateNetwork(prev, cur, baseline, timeline, emit);
  evaluateHygiene(cur, curTime, timeline, context, emit);
  return findings;
}

/**
 * @param {any[] | undefined} history
 * @param {Function} emit
 */
function evaluateCollector(history, emit) {
  const results = meaningfulResults(history);
  const last = results.at(-1);
  if (!last) return;
  if (last.result === 'host-key-changed') {
    emit('host-key-changed', 'host-key', 'Host key changed while collecting', { result: last.result, at: last.at ?? null, hop: last.hop ?? null });
  }
  if (last.result === 'jump-needs-audit-key') {
    emit('jump-needs-audit-key', 'bastion', 'Bastion without the audit key', { result: last.result, at: last.at ?? null });
  }
  if (AUDIT_PACKAGE_RESULTS.has(last.result)) {
    emit('audit-package-outdated', last.result, 'Audit package outdated or wrong from=', { result: last.result, at: last.at ?? null });
  }
  let streak = 0;
  for (let i = results.length - 1; i >= 0 && UNREACHABLE_RESULTS.includes(results[i].result); i -= 1) streak += 1;
  if (streak >= UNREACHABLE_STREAK) {
    emit('host-unreachable', 'unreachable', `Host unreachable ${streak} times in a row`, {
      streak, results: results.slice(-streak).map((r) => r.result),
    });
  }
}

/**
 * @param {any} prev
 * @param {any} cur
 * @param {any} context
 * @param {boolean} baseline
 * @param {Function} emit
 */
function evaluateGrants(prev, cur, context, baseline, emit) {
  if (!cur.authorizedKeys) return;
  const grants = grantsFromSnapshot(cur);
  const known = inventorySet(context.keyInventory);
  const expected = asExpectedAccess(context.expectedAccess)
    || buildExpectedAccess({ baseline: baseline ? grants : grantsFromSnapshot(prev) });
  for (const grant of grants) {
    const plain = toGrant(grant);
    const detail = `${grantKey(grant)}\u0000${shortHash(optionsKey(grant.options))}`;
    const info = { grant: plain, path: grant.path, shell: grant.shell, comment: grant.comment, type: grant.type };
    const ownOps = isOwnOpsGrant(grant, context);
    if (ownOps) {
      emit('ops-own-installation', detail, 'Cretli operations access installed', info, 'info');
      if (baseline || classifyGrant(grant, expected).status === 'new') continue;
    }
    const unknown = known ? !known.has(grant.fingerprint) : false;
    if (unknown) {
      emit('grant-unknown-key', detail, `Key outside the key inventory on account ${grant.account}`, info);
    }
    if (baseline) continue;
    const verdict = classifyGrant(grant, expected);
    if (verdict.status === 'new') {
      // An unknown key is already critical; the high rule covers known keys only.
      if (!unknown) emit('grant-new', detail, `New access for a known key on account ${grant.account}`, info);
    } else if (verdict.status === 'restriction-lost') {
      emit('grant-restriction-lost', detail, `Access on account ${grant.account} lost ${verdict.lost.map((k) => `${k}=`).join(', ')}`, {
        ...info, lost: verdict.lost, expected: expected.variants.get(grantKey(grant)),
      });
    } else if (verdict.status === 'options-changed') {
      emit('grant-options-changed', detail, `Options of access on account ${grant.account} changed`, {
        ...info, expected: expected.variants.get(grantKey(grant)),
      });
    }
  }
  if (baseline || !prev?.authorizedKeys) return;
  const current = new Set(grants.map(grantKey));
  for (const old of grantsFromSnapshot(prev)) {
    if (current.has(grantKey(old))) continue;
    emit('grant-removed', grantKey(old), `Access removed from account ${old.account}`, { grant: toGrant(old), path: old.path, comment: old.comment });
  }
}

/**
 * @param {any} prev
 * @param {any} cur
 * @param {boolean} baseline
 * @param {Function} emit
 */
function evaluateAccounts(prev, cur, baseline, emit, context) {
  if (baseline || !Array.isArray(cur.users) || !Array.isArray(prev.users)) return;
  const before = usersByName(prev);
  const after = usersByName(cur);
  for (const [name, user] of after) {
    const old = before.get(name);
    if (user.uid0 && (!old || !old.uid0)) {
      emit('account-uid0-new', `${name}\u0000${user.uid}`, `New account with uid 0: ${name}`, { account: name, uid: user.uid, shell: user.shell });
      continue;
    }
    if (!old) {
      if (name === 'cretli-ops' && grantsFromSnapshot(cur).some((g) => isOwnOpsGrant(g, context))) continue;
      const privileged = (user.privilegedGroups || []).filter((g) => g === 'sudo' || g === 'wheel');
      if (user.interactiveShell || privileged.length) {
        emit('account-new-privileged', `${name}\u0000${user.uid}`, `New account ${name} with a login shell or sudo/wheel`, {
          account: name, uid: user.uid, shell: user.shell, interactiveShell: user.interactiveShell, groups: privileged,
        });
      }
      continue;
    }
    if (old.passwordState === 'locked' && (user.passwordState === 'set' || user.passwordState === 'empty')) {
      emit('password-unlocked', `${name}\u0000${user.passwordState}`, `Password of account ${name} unlocked`, {
        account: name, before: old.passwordState, after: user.passwordState,
      });
    }
  }
  for (const [name, old] of before) {
    if (!after.has(name)) emit('account-removed', `${name}\u0000${old.uid}`, `Account removed: ${name}`, { account: name, uid: old.uid });
  }
}

/**
 * @param {any} prev
 * @param {any} cur
 * @param {boolean} baseline
 * @param {Function} emit
 */
function evaluateSshd(prev, cur, baseline, emit) {
  const now = sshdFacts(cur);
  if (!cur.sshd && !cur.authorizedKeys) return;

  // State rules: fire on every snapshot, baseline included.
  if (now.fields) {
    const pa = String(now.fields.passwordauthentication ?? '').toLowerCase();
    if (pa === 'yes') emit('password-authentication', 'yes', 'Password authentication enabled (PasswordAuthentication yes)', { value: pa });
    const prl = now.fields.permitrootlogin == null ? null : String(now.fields.permitrootlogin).toLowerCase();
    if (prl !== null && !SAFE_ROOT_LOGIN.has(prl)) emit('permit-root-login', prl, `Root login allowed (PermitRootLogin ${prl})`, { value: prl });
  }
  if (now.altAuthSources.length) {
    emit('alt-auth-sources', shortHash(altAuthKey(now.altAuthSources)), 'Access outside authorized_keys (audit coverage partial)', {
      sources: now.altAuthSources.map((a) => ({ name: a.name, value: a.value })),
    });
  }
  if (now.matchBlocks === true || now.matchBlocks === 'unknown') {
    emit('match-blocks', String(now.matchBlocks), 'sshd Match blocks: sshd -T coverage partial', { matchBlocks: now.matchBlocks });
  }
  if (now.auditJumpConfig === 'modified') {
    emit('audit-jump-config-modified', 'modified', 'Cretli bastion drop-in differs from the template', { auditJumpConfig: now.auditJumpConfig });
  }
  if (baseline) return;

  const was = sshdFacts(prev);
  const opensshUpgraded = typeof prev.opensshServerVersion === 'string' && typeof cur.opensshServerVersion === 'string'
    && prev.opensshServerVersion !== cur.opensshServerVersion;
  const upgrade = opensshUpgraded ? { from: prev.opensshServerVersion, to: cur.opensshServerVersion } : null;
  const changeSeverity = opensshUpgraded ? 'medium' : 'high';
  const annotation = opensshUpgraded ? 'openssh-upgrade' : null;
  const jumpInstalled = was.auditJumpConfig === 'absent' && now.auditJumpConfig === 'present';
  const securityUnchanged = Boolean(was.fields && now.fields)
    && SECURITY_FIELDS.every((f) => String(was.fields[f] ?? '') === String(now.fields[f] ?? ''))
    && altAuthKey(was.altAuthSources) === altAuthKey(now.altAuthSources);

  if (jumpInstalled) {
    emit('audit-jump-config-installed', 'present', 'Cretli bastion configuration installed', { before: was.auditJumpConfig, after: now.auditJumpConfig });
  }
  if (was.configHash && now.configHash && was.configHash !== now.configHash && !(jumpInstalled && securityUnchanged)) {
    emit('sshd-config-changed', now.configHash, opensshUpgraded ? 'sshd configuration changed after an openssh upgrade' : 'sshd configuration changed', {
      before: was.configHash, after: now.configHash, annotation, upgrade,
    }, changeSeverity);
  }
  if (was.filesHash && now.filesHash && was.filesHash !== now.filesHash) {
    emit('sshd-config-files-changed', now.filesHash, opensshUpgraded ? 'sshd configuration files changed after an openssh upgrade' : 'sshd configuration files changed', {
      before: was.filesHash, after: now.filesHash, annotation, upgrade,
    }, changeSeverity);
  }
  if (was.matchBlocks === false && (now.matchBlocks === true || now.matchBlocks === 'unknown')) {
    emit('match-blocks-appeared', String(now.matchBlocks), 'sshd Match blocks appeared', {
      before: was.matchBlocks, after: now.matchBlocks, annotation, upgrade,
    }, changeSeverity);
  }
  if (was.fields && now.fields && String(was.fields.authorizedkeysfile ?? '') !== String(now.fields.authorizedkeysfile ?? '')) {
    emit('authorized-keys-file-changed', String(now.fields.authorizedkeysfile ?? ''), 'AuthorizedKeysFile changed', {
      before: was.fields.authorizedkeysfile ?? null, after: now.fields.authorizedkeysfile ?? null,
    });
  }
}

/**
 * @param {any} prev
 * @param {any} cur
 * @param {boolean} baseline
 * @param {Array<{ t: number, s: any }>} timeline
 * @param {Function} emit
 */
function evaluateNetwork(prev, cur, baseline, timeline, emit) {
  if (baseline) return;
  const ports = listeningPorts(cur);
  const oldPorts = listeningPorts(prev);
  if (ports && oldPorts) {
    const id = (/** @type {any} */ p) => `${p.proto}/${p.address}:${p.port}`;
    const before = new Set(oldPorts.map(id));
    for (const p of ports) {
      if (isLoopback(p.address) || before.has(id(p))) continue;
      emit('port-new-public', id(p), `New listening port ${p.port}/${p.proto} on ${p.address}`, {
        proto: p.proto, address: p.address, port: p.port, process: p.process,
      });
    }
  }
  const logins = successfulLogins(cur);
  const history = timeline.map((r) => successfulLogins(r.s)).filter(Boolean);
  if (!logins || !successfulLogins(prev)) return;
  const networks = new Set(history.flat().map((e) => e.network));
  const users = new Set(history.flat().map((e) => e.user));
  for (const entry of logins) {
    if (entry.network !== 'local' && !networks.has(entry.network)) {
      emit('login-new-network', entry.network, `Successful login from a new network ${entry.network}`, { network: entry.network, user: entry.user, time: entry.time });
    }
    if (!users.has(entry.user)) {
      emit('login-new-account', entry.user, `Successful login to account ${entry.user} that never logged in before`, { user: entry.user, network: entry.network, time: entry.time });
    }
  }
}

/**
 * @param {any} cur
 * @param {number} curTime
 * @param {Array<{ t: number, s: any }>} timeline
 * @param {any} context
 * @param {Function} emit
 */
function evaluateHygiene(cur, curTime, timeline, context, emit) {
  if (cur.unattendedUpgrades && (cur.unattendedUpgrades.status !== 'present' || cur.unattendedUpgrades.enabled !== true)) {
    emit('unattended-upgrades-inactive', cur.unattendedUpgrades.status, 'unattended-upgrades inactive', { ...cur.unattendedUpgrades });
  }
  if (cur.fail2ban && (cur.fail2ban.status !== 'present' || cur.fail2ban.active !== true)) {
    emit('fail2ban-inactive', cur.fail2ban.status, 'fail2ban inactive or not installed', { status: cur.fail2ban.status, active: cur.fail2ban.active ?? false });
  }
  if (cur.firewall && cur.firewall.ufw?.active !== true && cur.firewall.nftables?.active !== true) {
    emit('firewall-inactive', 'inactive', 'Firewall inactive', { ufw: cur.firewall.ufw?.status ?? null, nftables: cur.firewall.nftables?.status ?? null });
  }
  const minVersion = Number.isInteger(context.minAgentSchemaVersion) ? context.minAgentSchemaVersion : MIN_AGENT_SCHEMA_VERSION;
  if (Number.isInteger(cur.schemaVersion) && cur.schemaVersion < minVersion) {
    emit('agent-outdated', String(cur.schemaVersion), 'cretli-agent older than supported', { schemaVersion: cur.schemaVersion, minSchemaVersion: minVersion });
  }
  for (const account of Array.isArray(cur.authorizedKeys?.accounts) ? cur.authorizedKeys.accounts : []) {
    for (const file of Array.isArray(account.files) ? account.files : []) {
      if (Number(file.invalidLines) > 0) {
        emit('authorized-keys-invalid-lines', `${account.user}\u0000${file.path}`, `Invalid lines in ${file.path}`, {
          account: account.user, path: file.path, invalidLines: file.invalidLines,
        });
      }
    }
  }

  const hasSecurity = (/** @type {any} */ s) => s?.updates?.status === 'ok' && Number(s.updates.security) > 0;
  if (hasSecurity(cur)) {
    const since = streakStart(timeline, curTime, hasSecurity);
    const days = (curTime - since) / DAY_MS;
    if (days > PENDING_SECURITY_UPDATES_DAYS) {
      emit('security-updates-pending', 'security', `Security updates pending for more than ${PENDING_SECURITY_UPDATES_DAYS} days`, {
        security: cur.updates.security, since: new Date(since).toISOString(), days: Math.floor(days),
      });
    }
  }
  const needsReboot = (/** @type {any} */ s) => s?.rebootRequired === true;
  if (needsReboot(cur)) {
    const since = streakStart(timeline, curTime, needsReboot);
    const days = (curTime - since) / DAY_MS;
    if (days > REBOOT_REQUIRED_DAYS) {
      emit('reboot-required', 'reboot', `Reboot required for more than ${REBOOT_REQUIRED_DAYS} days`, { since: new Date(since).toISOString(), days: Math.floor(days) });
    }
  }

  const total = failedTotal(cur);
  if (total !== null) {
    const window = curTime - FAILED_LOGIN_WINDOW_DAYS * DAY_MS;
    const samples = timeline.filter((r) => r.t >= window).map((r) => failedTotal(r.s)).filter((v) => v !== null);
    if (samples.length) {
      const m = median(/** @type {number[]} */ (samples));
      if (total > FAILED_LOGIN_SPIKE_FACTOR * Math.max(m, 1)) {
        emit('failed-login-spike', 'failed', 'Failed logins spiked', { failed24h: total, median7d: m });
      }
    }
  }
}

/** Recognize only the managed operations line belonging to this instance. */
function isOwnOpsGrant(grant, context) {
  return Boolean(context.instanceId && grant.account === 'cretli-ops'
    && grant.comment === `cretli-ops-managed:${context.instanceId}`
    && Array.isArray(context.keyInventory)
    && context.keyInventory.some((key) => key.role === 'ops' && key.fingerprint === grant.fingerprint));
}
