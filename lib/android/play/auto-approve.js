/**
 * Owner-controlled auto-approval of `play_request` cards on the internal testing track.
 *
 * Storage (all in the encrypted PlayVault, separate files per scope; the owner identity is hex, so
 * the prefixed scopes cannot collide with a folder scope or `owner\ninstallation`):
 * - CONFIG, one scope per folder+package: `{ mode, expiresAt?, setAt }`. Written ONLY by the owner
 *   routes (PUT/DELETE); the server never writes or deletes it while deciding. No file = off.
 * - STATE, one scope per folder: the server's working data (clock watermark, hourly counter,
 *   invalidated timed generations, audit log). Losing it can lower the counter or drop log lines,
 *   but never revives a setting the owner removed, because that only lives in CONFIG.
 * - TRUST, ten fixed slots per folder: build folders the owner explicitly trusts for auto-`prepare`.
 *   Written ONLY by the owner routes.
 *
 * No MCP tool reaches the write methods of this class; only `routes.js` does, behind the owner
 * session, CSRF and the agent-Browser rejection.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fail } from './vault.js';
import { validateVersion } from './build.js';

/** Actions that may be approved automatically; `reconcile` and production never are. */
export const AUTO_ACTIONS = Object.freeze(['prepare', 'submit', 'publish_draft']);
export const AUTO_MODES = Object.freeze(['30m', '1h', '4h', 'eod', 'permanent', 'prepare5s']);
export const AUTO_LIMIT_PER_HOUR = 10;
export const TRUST_SLOTS = 10;
export const LOG_LIMIT = 20;
export const HEARTBEAT_MS = 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DURATIONS = Object.freeze({ '30m': 30 * 60 * 1000, '1h': HOUR_MS, '4h': 4 * HOUR_MS });

export const configScope = (scope, packageName) => 'auto-approve-config\n' + scope + '\n' + packageName;
export const stateScope = (scope) => 'auto-approve-state\n' + scope;
export const trustScope = (scope, slot) => 'auto-approve-trust\n' + scope + '\n' + slot;

/** A scope is `owner\nfolder`; a folder containing a newline could alias a longer prefixed scope. */
function checkScope(scope) {
  if (typeof scope !== 'string' || scope.split('\n').length !== 2) throw fail('invalid-workspace-folder');
  return scope;
}

function checkPackage(packageName) {
  validateVersion({ packageName, versionCode: 1, versionName: 'auto' });
  return packageName;
}

const emptyState = () => ({ lastSeenAt: 0, recent: {}, invalidated: {}, log: [] });

/** Environment without inherited `GIT_*` variables, so `GIT_DIR` and friends cannot redirect a check. */
export function safeGitEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
}

/** Arguments that stop a repository from running its own hooks or fsmonitor during an inspection. */
export const SAFE_GIT_FLAGS = Object.freeze(['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null']);

/**
 * `git` without a shell, with hooks disabled and no inherited `GIT_*` variables.
 * @param {string} dir
 * @param {string[]} args
 */
export function safeGit(dir, args) {
  return execFileSync('git', ['-C', dir, '-c', `safe.directory=${fs.realpathSync(dir)}`, ...SAFE_GIT_FLAGS, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: safeGitEnvironment() }).trim();
}

/** True when `child` equals `parent` or lies below it; compared by path segments (`/a/foo` is not inside `/a/foobar`). */
export function insidePath(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

function realOrNull(target) {
  try { return fs.realpathSync(target); } catch { return null; }
}

/**
 * Pure evaluation of the consent for one package.
 * @param {{ mode?: string, expiresAt?: number, setAt?: number } | null} config
 * @param {{ lastSeenAt?: number, invalidated?: Record<string, number> } | null} state
 * @param {number} now
 * @param {{ unconfirmed?: boolean, packageName?: string }} [options]
 */
export function active(config, state, now, { unconfirmed = false, packageName = '' } = {}) {
  if (!config || unconfirmed) return false;
  if (config.mode === 'permanent') return true;
  if (config.mode !== 'timed') return false;
  const { expiresAt, setAt } = config;
  if (!Number.isFinite(expiresAt) || !Number.isFinite(setAt) || !(now < /** @type {number} */ (expiresAt))) return false;
  if (!(now >= Math.max(/** @type {number} */ (setAt), Number(state?.lastSeenAt) || 0))) return false;
  return state?.invalidated?.[packageName] !== setAt;
}

/**
 * Whether the realpath `target` may be built without a card, given the owner's trust entries.
 * Pure apart from the injected `git`, which runs without a shell and without hooks.
 * @param {Array<{ path: string, worktrees?: boolean }>} entries
 * @param {string} target realpath
 * @param {{ git?: (dir: string, args: string[]) => string }} [options]
 * @returns {string | null} realpath of the covering trusted folder
 */
export function trusted(entries, target, { git = safeGit } = {}) {
  for (const entry of entries) if (insidePath(entry.path, target)) return entry.path;
  for (const entry of entries) {
    if (entry.worktrees === true && linkedWorktree(entry.path, target, git)) return entry.path;
  }
  return null;
}

/** The candidate must be the root of a live worktree of the trusted folder's repository; any doubt means no. */
function linkedWorktree(trustedDir, candidate, git) {
  try {
    const common = (dir) => fs.realpathSync(path.resolve(dir, git(dir, ['rev-parse', '--git-common-dir'])));
    if (common(candidate) !== common(trustedDir)) return false;
    if (fs.realpathSync(git(candidate, ['rev-parse', '--show-toplevel'])) !== candidate) return false;
    const blocks = git(trustedDir, ['worktree', 'list', '--porcelain']).split(/\n\s*\n/);
    return blocks.some((block) => {
      const lines = block.split('\n');
      const listed = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
      if (!listed || lines.some((line) => line === 'prunable' || line.startsWith('prunable '))) return false;
      const real = realOrNull(listed);
      return real === candidate;
    });
  } catch { return false; }
}

const pad = (n) => String(n).padStart(2, '0');

/** Human label of a setting for the chat audit line: "timed do HH:MM" or "stały". */
export function describeAutoMode(auto) {
  if (!auto) return '';
  if (auto.mode === 'prepare5s') return 'prepare 5 s';
  if (auto.mode === 'permanent') return 'stały';
  const date = new Date(auto.expiresAt);
  return `timed do ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export class AutoApprove {
  /**
   * @param {{ vault: any, now?: () => number, git?: (dir: string, args: string[]) => string,
   *   setInterval?: typeof setInterval, clearInterval?: typeof clearInterval }} options
   */
  constructor({ vault, now = Date.now, git = safeGit, setInterval: startTimer = setInterval, clearInterval: stopTimer = clearInterval }) {
    this.vault = vault; this.now = now; this.git = git;
    this.startTimer = startTimer; this.stopTimer = stopTimer;
    /** @type {Map<string, { scope: string, packageName: string }>} timed settings this process touched */
    this.tracked = new Map();
    this.timer = null;
  }

  // ---- config (consent) -------------------------------------------------------------------------

  /** @returns {{ config: any | null, unconfirmed: boolean }} a read failure counts as "no consent" */
  readConfig(scope, packageName) {
    checkScope(scope); checkPackage(packageName);
    const key = configScope(scope, packageName);
    if (this.vault.isUnconfirmed?.(key)) return { config: null, unconfirmed: true };
    try {
      const value = this.vault.read(key);
      if (!value || !['timed', 'permanent', 'prepare5s'].includes(value.mode) || !Number.isFinite(value.setAt)) return { config: null, unconfirmed: false };
      return { config: value, unconfirmed: false };
    } catch { return { config: null, unconfirmed: false }; }
  }

  readState(scope) {
    try {
      const value = this.vault.read(stateScope(scope));
      return { ...emptyState(), ...(value && typeof value === 'object' ? value : {}) };
    } catch { return emptyState(); }
  }

  writeState(scope, state) {
    try {
      state.log = (state.log || []).slice(-LOG_LIMIT);
      this.vault.write(stateScope(scope), state);
      return true;
    } catch { return false; }
  }

  /**
   * Evaluates the consent now: detects a clock set back for `timed` entries (recorded in STATE, never in
   * CONFIG), refreshes the clock watermark and keeps the heartbeat registered while a `timed` entry lives.
   */
  evaluate(scope, packageName) {
    const now = this.now();
    const { config, unconfirmed } = this.readConfig(scope, packageName);
    const key = scope + '\n' + packageName;
    if (config?.mode === 'prepare5s') {
      return { active: !!config.generation, mode: config.mode, generation: config.generation, unconfirmed: false };
    }
    if (!config || config.mode === 'permanent') {
      this.tracked.delete(key); this.stopIdleHeartbeat();
      return config
        ? { active: true, mode: 'permanent', unconfirmed: false }
        : { active: false, mode: 'off', unconfirmed };
    }
    const state = this.readState(scope);
    const live = active(config, state, now, { packageName });
    if (live) {
      state.lastSeenAt = now;
      this.writeState(scope, state);
      this.track(scope, packageName);
      return { active: true, mode: 'timed', expiresAt: config.expiresAt, unconfirmed: false };
    }
    if (now >= config.expiresAt) {
      // The observed expiry is persisted in STATE, so a clock set back (or a reopened vault) cannot revive this generation.
      if (state.invalidated?.[packageName] !== config.setAt) {
        state.invalidated = { ...(state.invalidated || {}), [packageName]: config.setAt };
        this.writeState(scope, state);
      }
      this.tracked.delete(key); this.stopIdleHeartbeat();
      return { active: false, mode: 'off', expired: true, unconfirmed: false };
    }
    // Not expired but not valid either: the clock went back (before the watermark or before the setting).
    if (state.invalidated?.[packageName] !== config.setAt && (now < (Number(state.lastSeenAt) || 0) || now < config.setAt)) {
      state.invalidated = { ...(state.invalidated || {}), [packageName]: config.setAt };
      this.writeState(scope, state);
    }
    return { active: false, mode: 'timed', expiresAt: config.expiresAt, invalidated: true, unconfirmed: false };
  }

  /** Whether the owner's setting for the package is in force now; reserves nothing. */
  enabled(scope, packageName) { return this.evaluate(scope, packageName).active; }

  /**
   * One synchronous step: evaluates the consent and reserves one slot of the hourly limit.
   * @returns {{ mode: string, expiresAt?: number } | null}
   */
  decide(scope, packageName, generation = '') {
    const evaluated = this.evaluate(scope, packageName);
    if (!evaluated.active) return null;
    // A replacement grant must never approve an older countdown.
    if (evaluated.mode === 'prepare5s' ? !generation || generation !== evaluated.generation : !!generation) return null;
    const now = this.now();
    const state = this.readState(scope);
    const recent = (state.recent?.[packageName] || []).filter((at) => at >= now - HOUR_MS && at <= now);
    if (recent.length >= AUTO_LIMIT_PER_HOUR) return null;
    recent.push(now);
    state.recent = { ...(state.recent || {}), [packageName]: recent };
    if (!this.writeState(scope, state)) return null;
    return { mode: evaluated.mode, ...(evaluated.expiresAt ? { expiresAt: evaluated.expiresAt } : {}) };
  }

  /** Owner view of one package (counter, mode, expiry, log). */
  status(scope, packageName, { forOwner = false } = {}) {
    checkScope(scope);
    const evaluated = packageName ? this.evaluate(scope, packageName) : { active: false, mode: 'off', unconfirmed: false };
    const state = this.readState(scope);
    const now = this.now();
    const used = packageName ? (state.recent?.[packageName] || []).filter((at) => at >= now - HOUR_MS && at <= now).length : 0;
    const log = (state.log || []).slice(-LOG_LIMIT).reverse().map((entry) => (forOwner ? entry : { ...entry, buildFolder: undefined, trustedBy: undefined, folder: undefined }));
    return {
      packageName: packageName || null,
      mode: evaluated.unconfirmed ? 'unconfirmed' : evaluated.active ? evaluated.mode : 'off',
      active: evaluated.active === true,
      ...(evaluated.expiresAt ? { expiresAt: evaluated.expiresAt } : {}),
      ...(evaluated.unconfirmed ? { unconfirmed: true } : {}),
      used, limit: AUTO_LIMIT_PER_HOUR, serverTime: now,
      log,
      // Same set the decisions use: readable, confirmed and deduplicated.
      trustedFolders: this.trustEntries(scope).length,
    };
  }

  /** Owner PUT: computes the expiry on the server and writes ONLY the package's config file. */
  put(scope, packageName, modeKey) {
    checkScope(scope); checkPackage(packageName);
    if (!AUTO_MODES.includes(modeKey)) throw fail('invalid-auto-approve-mode');
    const now = this.now();
    let config;
    if (modeKey === 'prepare5s') config = { mode: modeKey, generation: randomUUID(), setAt: now };
    else if (modeKey === 'permanent') config = { mode: 'permanent', setAt: now };
    else if (modeKey === 'eod') { const end = new Date(now); end.setHours(24, 0, 0, 0); config = { mode: 'timed', expiresAt: end.getTime(), setAt: now }; }
    else config = { mode: 'timed', expiresAt: now + DURATIONS[modeKey], setAt: now };
    this.vault.write(configScope(scope, packageName), config);
    if (config.mode === 'timed') this.track(scope, packageName);
    else { this.tracked.delete(scope + '\n' + packageName); this.stopIdleHeartbeat(); }
    return this.status(scope, packageName, { forOwner: true });
  }

  /** Owner DELETE: removes ONLY the package's config file (durable before success). */
  clear(scope, packageName) {
    checkScope(scope); checkPackage(packageName);
    this.vault.remove(configScope(scope, packageName));
    this.tracked.delete(scope + '\n' + packageName);
    this.stopIdleHeartbeat();
    return this.status(scope, packageName, { forOwner: true });
  }

  // ---- heartbeat ----------------------------------------------------------------------------------

  /** Registers a timed setting and lazily starts the one-minute heartbeat that refreshes the clock watermark. */
  track(scope, packageName) {
    this.tracked.set(scope + '\n' + packageName, { scope, packageName });
    if (this.timer) return;
    this.timer = this.startTimer(() => this.tick(), HEARTBEAT_MS);
    this.timer.unref?.();
  }

  tick() {
    for (const { scope, packageName } of [...this.tracked.values()]) this.evaluate(scope, packageName);
    this.stopIdleHeartbeat();
  }

  stopIdleHeartbeat() {
    if (this.tracked.size || !this.timer) return;
    this.stopTimer(this.timer);
    this.timer = null;
  }

  close() {
    this.tracked.clear();
    if (this.timer) { this.stopTimer(this.timer); this.timer = null; }
  }

  // ---- audit log (STATE) --------------------------------------------------------------------------

  appendLog(scope, entry) {
    const state = this.readState(scope);
    state.log = [...(state.log || []), entry].slice(-LOG_LIMIT);
    this.writeState(scope, state);
  }

  updateLog(scope, requestId, patch) {
    const state = this.readState(scope);
    const row = (state.log || []).find((entry) => entry.requestId === requestId);
    if (!row) return;
    Object.assign(row, patch);
    this.writeState(scope, state);
  }

  // ---- trusted build folders ----------------------------------------------------------------------

  /** Reads all slots synchronously: `{ slot, path, worktrees, addedAt }`, `{ slot, corrupt: true }`, or null for a free slot. */
  trustSlots(scope) {
    checkScope(scope);
    const slots = [];
    for (let slot = 0; slot < TRUST_SLOTS; slot++) {
      const key = trustScope(scope, slot);
      try {
        const value = this.vault.read(key);
        const unconfirmed = this.vault.isUnconfirmed?.(key) === true;
        if (!value || typeof value.path !== 'string' || !value.path) {
          // An empty slot that is still unconfirmed (a removal whose fsync failed) stays visible so it can be retried.
          if (value && Object.keys(value).length) slots.push({ slot, corrupt: true, permanentCorruption: true, ...(unconfirmed ? { unconfirmed } : {}) });
          else if (unconfirmed) slots.push({ slot, empty: true, unconfirmed });
          continue;
        }
        slots.push({ slot, path: value.path, worktrees: value.worktrees === true, addedAt: value.addedAt, ...(this.vault.isUnconfirmed?.(key) ? { unconfirmed: true } : {}) });
      } catch (error) { slots.push({ slot, corrupt: true, permanentCorruption: error?.permanentCorruption === true, ...(this.vault.isUnconfirmed?.(key) ? { unconfirmed: true } : {}) }); }
    }
    return slots;
  }

  /** Usable trust entries: not corrupt, not unconfirmed, deduplicated by path. */
  trustEntries(scope) {
    return this.listTrust(scope).folders.map(({ path, worktrees }) => ({ path, worktrees }));
  }

  /**
   * @param {string} scope
   * @param {string} consentFolder realpath of the consent folder
   * @param {string} target realpath
   * @returns {{ ok: boolean, trustedBy?: string }}
   */
  covers(scope, consentFolder, target) {
    if (insidePath(consentFolder, target)) return { ok: true };
    // A strict ancestor of the consent folder (a monorepo root) is never covered, not even through a trusted worktree.
    if (insidePath(target, consentFolder)) return { ok: false };
    const by = trusted(this.trustEntries(scope), target, { git: this.git });
    return by ? { ok: true, trustedBy: by } : { ok: false };
  }

  /**
   * Trust entries that would cover every uncovered target, for the one-click answer of a blocked card. A linked
   * worktree is offered as its main repository with the worktrees option, because a release worktree is often
   * used once. Empty when trust cannot help: a target that may not be trusted, a suspended list or no free slot.
   * @param {string} scope
   * @param {string} consentFolder realpath of the consent folder
   * @param {string[]} targets realpaths
   * @returns {Array<{ path: string, worktrees: boolean }>}
   */
  offerTrust(scope, consentFolder, targets) {
    // With a suspended list a new entry would not work, and writing one could narrow a hidden grant.
    if (this.listTrust(scope).repairSlots.length) return [];
    /** @type {Array<{ path: string, worktrees: boolean }>} */
    const offers = [];
    for (const target of targets) {
      if (this.covers(scope, consentFolder, target).ok || trusted(offers, target, { git: this.git })) continue;
      const main = this.mainWorktree(target);
      const candidates = [...(main && main !== target ? [{ path: main, worktrees: true }] : []), { path: target, worktrees: false }];
      const offer = candidates.find((entry) => {
        try { return this.validateTrustPath(consentFolder, entry.path) === entry.path && !!trusted([entry], target, { git: this.git }); } catch { return false; }
      });
      if (!offer) return [];
      const same = offers.find((entry) => entry.path === offer.path);
      if (same) same.worktrees = same.worktrees || offer.worktrees;
      else offers.push(offer);
    }
    return this.trustSlots(scope).length + offers.length <= TRUST_SLOTS ? offers : [];
  }

  /** Realpath of the main worktree of the repository at `dir`; null when there is none or Git fails. */
  mainWorktree(dir) {
    try {
      const [first] = this.git(dir, ['worktree', 'list', '--porcelain']).split(/\n\s*\n/);
      const lines = first.split('\n');
      if (!lines[0].startsWith('worktree ') || lines.includes('bare')) return null;
      return realOrNull(lines[0].slice('worktree '.length));
    } catch { return null; }
  }

  /** Validates a trust candidate; returns its realpath. */
  validateTrustPath(consentFolder, candidate) {
    if (typeof candidate !== 'string' || !path.isAbsolute(candidate) || candidate.includes('\n') || candidate.includes('\0')) throw fail('invalid-trust-path');
    const real = realOrNull(candidate);
    if (!real) throw fail('trust-path-not-found');
    let stat;
    try { stat = fs.statSync(real); } catch { throw fail('trust-path-not-found'); }
    if (!stat.isDirectory()) throw fail('trust-path-not-directory');
    if (real.includes('\n')) throw fail('invalid-trust-path');
    const forbidden = new Set(['/', ...['/home', '/tmp', os.homedir()].map((p) => realOrNull(p) || path.resolve(p))]);
    const consentReal = realOrNull(consentFolder) || path.resolve(consentFolder);
    if (forbidden.has(real) || real === path.parse(real).root || (insidePath(real, consentReal) && real !== consentReal)) throw fail('trust-path-too-broad');
    const hasSettings = ['settings.gradle', 'settings.gradle.kts'].some((name) => fs.existsSync(path.join(real, name)));
    // A library repository attached through `projectDir` has no wrapper of its own; its repository root is enough.
    if (!(fs.existsSync(path.join(real, 'gradlew')) && hasSettings) && !this.isRepositoryRoot(real)) throw fail('trust-path-not-gradle');
    return real;
  }

  isRepositoryRoot(real) {
    try { return fs.realpathSync(this.git(real, ['rev-parse', '--show-toplevel'])) === real; } catch { return false; }
  }

  /**
   * Owner PUT: updates the slot of the same path or creates the file in the first free slot.
   * @param {string} scope
   * @param {string} consentFolder
   * @param {{ path?: string, worktrees?: boolean }} [options]
   */
  addTrust(scope, consentFolder, { path: candidate, worktrees = false } = {}) {
    if (typeof worktrees !== 'boolean') throw fail('invalid-trust-options');
    const real = this.validateTrustPath(consentFolder, candidate);
    const existing = this.trustSlots(scope).filter((slot) => slot.path === real);
    if (existing.length) {
      // Every slot of the path gets the same option; narrowing is written first so a partial failure never widens trust.
      for (const slot of [...existing].sort((x, y) => Number(x.worktrees) - Number(y.worktrees))) {
        if (slot.worktrees !== worktrees || slot.unconfirmed) this.vault.write(trustScope(scope, slot.slot), { path: real, worktrees, addedAt: slot.addedAt || this.now() });
      }
      return this.listTrust(scope);
    }
    const value = { path: real, worktrees, addedAt: this.now() };
    for (let slot = 0; slot < TRUST_SLOTS; slot++) {
      if (this.vault.create(trustScope(scope, slot), value)) return this.listTrust(scope);
    }
    throw fail('trust-list-full', 409);
  }

  /**
   * Owner DELETE by path or slot; a missing entry is a success once the directory is durable.
   * @param {string} scope
   * @param {{ path?: string, slot?: number }} [target]
   */
  removeTrust(scope, { path: candidate, slot } = {}) {
    let targets = [];
    let ambiguous = [];
    if (slot !== undefined && (!Number.isInteger(slot) || slot < 0 || slot >= TRUST_SLOTS)) throw fail('invalid-trust-slot');
    // Validate and order from one complete snapshot before any mutation; a second read could fail or reorder duplicates.
    const slots = this.trustSlots(scope);
    if (slot !== undefined) {
      const entry = slots.find((row) => row.slot === slot);
      // Older callers may send an active slot: revoke its whole path, just as the current panel does.
      if (entry?.path && !entry.corrupt) candidate = entry.path;
      else {
        targets = [slot];
        if (entry?.corrupt) {
          // An unknown path could restrict any wider duplicate. Repair only proven corruption with no surviving wide grants.
          ambiguous = slots.filter((row) => (row.corrupt && !row.permanentCorruption) || (row.slot !== slot && row.worktrees && !row.unconfirmed)).map((row) => row.slot);
        }
      }
    }
    if (!targets.length) {
      if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) throw fail('invalid-trust-path');
      const wanted = realOrNull(candidate) || path.resolve(candidate);
      // Empty-but-unconfirmed slots (file already gone, fsync pending) are retried by any removal so the path can be confirmed.
      targets = slots.filter((entry) => entry.empty || entry.path === wanted || entry.path === path.resolve(candidate)).map((entry) => entry.slot);
      // Transient failures may hide a restricting duplicate. Proven corrupt content cannot grant trust and can remain for repair.
      ambiguous = slots.filter((entry) => entry.corrupt && !entry.permanentCorruption).map((entry) => entry.slot);
    }
    if (ambiguous.length) throw Object.assign(fail('trust-slot-unreadable', 409), { detail: ambiguous.join(',') });
    if (!targets.length && !ambiguous.length) {
      try { this.vault.syncDirectory(); } catch { throw fail('secret-store-write-unconfirmed', 503); }
    }
    // Widest trust first, narrowest last: a partial failure can then only leave the same or a narrower trust.
    // An unconfirmed removal keeps going (that slot is inactive anyway); any other failure stops before narrower slots.
    const width = new Map(slots.map((row) => [row.slot, row.worktrees === true ? 0 : 1]));
    targets.sort((x, y) => (width.get(x) ?? 1) - (width.get(y) ?? 1) || x - y);
    let failure = null;
    for (const index of targets) {
      try { this.vault.remove(trustScope(scope, index)); } catch (error) {
        failure = failure || error;
        if (error?.code !== 'secret-store-write-unconfirmed') break;
      }
    }
    if (failure) throw failure;
    return this.listTrust(scope);
  }

  /** Group readable paths for active trust or owner recovery; repair unreadable/unconfirmed slots by number. */
  listTrust(scope) {
    const slots = this.trustSlots(scope), byPath = new Map();
    // Any unreadable or unconfirmed entry may hide a restricting duplicate, including proven content corruption.
    const blocked = slots.some((slot) => slot.unconfirmed || slot.corrupt);
    for (const slot of slots) {
      if (slot.corrupt || slot.empty || slot.unconfirmed) continue;
      const existing = byPath.get(slot.path);
      // A duplicate must never silently widen the option shown to the owner or used by the build checks.
      if (existing) existing.worktrees = existing.worktrees && slot.worktrees;
      else byPath.set(slot.path, { slot: slot.slot, path: slot.path, worktrees: slot.worktrees, addedAt: slot.addedAt });
    }
    const repairSlots = slots.filter((slot) => slot.corrupt || slot.empty || slot.unconfirmed).map((slot) => {
      if (slot.corrupt) return { slot: slot.slot, corrupt: true, ...(slot.unconfirmed ? { unconfirmed: true } : {}) };
      if (slot.empty) return { slot: slot.slot, empty: true, unconfirmed: true };
      return { slot: slot.slot, path: slot.path, worktrees: slot.worktrees, addedAt: slot.addedAt, unconfirmed: true };
    });
    // Blocked paths are only recovery targets, never grants or part of the active trust counter.
    const folders = [...byPath.values()];
    return { folders: blocked ? [] : folders, blockedFolders: blocked ? folders : [], repairSlots };
  }
}
