import { workloadPressure } from '../host-pressure.js';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { ChildProcess, spawn as nodeSpawn } from 'node:child_process';
import crypto from 'node:crypto';
import { runAdb, resolveAndroidAdbPath } from './adb.js';
import { resolveDataPath } from '../runtime-paths.js';
import { ANDROID_POOL_DEFAULTS, normalizeAndroidPoolSettings } from './pool-settings.js';
import { getAndroidPoolSettings } from '../persist/settings.js';
import { getAndroidDiagnostics, sampleProcessTreeStats, createProcessCpuSampler } from './diagnostics.js';
import { evaluateCleanSnapshotPolicy, resolveAvdHome } from './snapshot-policy.js';
import { createEmulatorTempDir, processGroupAlive, removeEmulatorTempDirWhenIdle, removeOrphanEmulatorTempDirs, writeEmulatorTempOwner } from './emulator-temp.js';
import { bumpAccessRevision } from '../gui-use/access-revision.js';

const LOG_LIMIT = 64 * 1024;
const PORTS = Array.from({ length: 16 }, (_, i) => 5554 + i * 2);
const AVD_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MODULE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SERIAL_RE = /^emulator-\d+$/;
const REGISTRY_VERSION = 2;

function failure(code, status = 400) { return Object.assign(new Error(code), { code, status }); }
function outputText(value) { return Buffer.isBuffer(value) ? value.toString('utf8') : String(value ?? ''); }
function appendBounded(old, chunk) {
  const next = Buffer.concat([Buffer.from(old), Buffer.from(chunk)]);
  return next.length > LOG_LIMIT ? next.subarray(-LOG_LIMIT).toString('utf8') : next.toString('utf8');
}

/**
 * Error for an installed AVD that has no project assignment yet. Unlike
 * `emulator-assignment-uncertain` (corrupt or unprovable state) a human can resolve it.
 * @param {string} avd the AVD to approve
 */
export function avdUnassignedError(avd) {
  return Object.assign(failure('avd-unassigned', 403), {
    avd,
    message: 'avd-unassigned: this AVD is not assigned to any project yet. Ask the user to approve it in Settings → Devices → Android ("Emulators without a project"), or call android_emu_start with this AVD in a Cretli chat to show an approval card there. Agents cannot approve it.',
  });
}

/** Normalizes a workspace/project path into a stable comparison key. */
export function normalizeProjectKey(workspace) {
  const raw = String(workspace || '').trim();
  if (!raw) return '';
  return path.isAbsolute(raw) ? path.resolve(raw) : raw;
}

/** Normalizes an optional module identifier. */
export function normalizeModuleId(moduleId) {
  const raw = String(moduleId || '').trim();
  if (!raw) return null;
  return MODULE_ID_RE.test(raw) ? raw : null;
}

export function resolveEmulatorPaths(env = process.env, home = os.homedir()) {
  const sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT || path.join(home, 'Android', 'Sdk');
  return { sdk, emulator: path.join(sdk, 'emulator', 'emulator'), adb: path.join(sdk, 'platform-tools', 'adb'), avdmanager: path.join(sdk, 'cmdline-tools', 'latest', 'bin', 'avdmanager'), sdkmanager: path.join(sdk, 'cmdline-tools', 'latest', 'bin', 'sdkmanager') };
}

export function runEmulatorCommand(file, args, { timeout = 10000, maxBuffer = 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = nodeSpawn(file, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = Buffer.alloc(0), errorOutput = Buffer.alloc(0), settled = false;
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(failure('emulator-timeout', 502)); }, timeout);
    const add = (target, chunk) => {
      const combined = Buffer.concat([target, chunk]);
      if (combined.length > maxBuffer) { child.kill('SIGKILL'); finish(failure('emulator-output-too-large', 502)); return target; }
      return combined;
    };
    const finish = (err, value) => { if (settled) return; settled = true; clearTimeout(timer); err ? reject(err) : resolve(value); };
    child.stdout?.on('data', chunk => { output = add(output, chunk); });
    child.stderr?.on('data', chunk => { errorOutput = add(errorOutput, chunk); });
    child.once('error', () => finish(failure('emulator-missing', 503)));
    child.once('close', code => code === 0 ? finish(null, output.toString('utf8')) : finish(failure('emulator-command-failed', 502)));
  });
}

function parseStartTicks(stat) {
  const end = stat.lastIndexOf(')');
  if (end < 0) return null;
  const ticks = stat.slice(end + 2).split(' ')[19];
  return ticks && /^\d+$/.test(ticks) ? ticks : null;
}

/** Default process inspection (Linux /proc). Returns null when the process is gone or unreadable. */
export function inspectProcessDefault(pid) {
  try {
    const statBefore = fs.readFileSync(`/proc/${Number(pid)}/stat`, 'utf8');
    const ticksBefore = parseStartTicks(statBefore);
    if (!ticksBefore) return null;
    const cmdline = fs.readFileSync(`/proc/${Number(pid)}/cmdline`, 'utf8').split('\0').filter(Boolean);
    const statAfter = fs.readFileSync(`/proc/${Number(pid)}/stat`, 'utf8');
    const ticksAfter = parseStartTicks(statAfter);
    if (!ticksAfter || ticksBefore !== ticksAfter) return null;
    return { cmdline, startTicks: ticksAfter };
  } catch { return null; }
}

/**
 * Leave guest memory out of a core dump (about 1 GB compressed per crash). The
 * crash itself is still logged. Only for a real child, never for a bare PID.
 */
function shrinkCoreDump(child, platform) {
  if (platform !== 'linux' || !(child instanceof ChildProcess)) return;
  try { fs.writeFileSync(`/proc/${child.pid}/coredump_filter`, '0'); } catch { /* exited already or not permitted */ }
}

/** Local emulator processes (`-avd NAME ... -port N`) visible on this host; used only to tell manual from external. */
export function findEmulatorProcessesDefault() {
  const found = [];
  let entries = [];
  try { entries = fs.readdirSync('/proc').filter(x => /^\d+$/.test(x)); } catch { return found; }
  for (const pid of entries) {
    const info = inspectProcessDefault(pid);
    const args = info?.cmdline || [];
    const avdAt = args.indexOf('-avd'), portAt = args.indexOf('-port');
    if (avdAt >= 0 && portAt >= 0 && /^\d+$/.test(args[portAt + 1] || '')) found.push({ pid: Number(pid), avd: args[avdAt + 1] || null, port: Number(args[portAt + 1]) });
  }
  return found;
}

/** Emulator launcher or its QEMU child; the executable must look like one, not just carry the right flags. */
const EMULATOR_EXE_RE = /^(emulator(64)?(-[\w.-]+)?|qemu-system-[\w.-]+)(\.exe)?$/i;

function cmdlineMatches(info, avd, port) {
  const args = info?.cmdline || [];
  if (!args.length || !EMULATOR_EXE_RE.test(path.basename(String(args[0])))) return false;
  const a = args.indexOf('-avd'), p = args.indexOf('-port');
  return a >= 0 && p >= 0 && args[a + 1] === avd && args[p + 1] === String(port);
}

/**
 * Shared emulator registry used by the panel routes, the MCP tools, Live and test runs.
 * Instances are classified as `managed` (spawned by this server, or re-verified after a restart by
 * PID + process start time + command line + AVD name), `manual` (an emulator process of this host that
 * Cretli did not spawn) or `external` (an ADB transport with no local process we can see). Only managed
 * instances are ever stopped; a serial alone never proves ownership.
 *
 * Managed AVDs carry a persistent project binding across lease releases and server restarts so another
 * project cannot inspect metadata, screenshots, logs, control or install on a foreign managed AVD.
 */
export function createAndroidEmulatorService({
  env = process.env,
  home = os.homedir(),
  runner = runEmulatorCommand,
  adbRunner = runAdb,
  spawn = nodeSpawn,
  fsModule = fs,
  kill = process.kill,
  now = Date.now,
  getAdbPath = null,
  registryFile = null,
  inspectProcess = inspectProcessDefault,
  findProcesses = findEmulatorProcessesDefault,
  platform = process.platform,
  sessionId = crypto.randomUUID(),
  getPoolSettings = null,
  maxEmulators = null,
  diagnostics = null,
  avdHome = null,
} = {}) {
  const paths = resolveEmulatorPaths(env, home);
  const resolvedAvdHome = avdHome || resolveAvdHome(env, home);
  const diag = () => diagnostics || getAndroidDiagnostics();
  const adbPath = () => (getAdbPath ? getAdbPath() : sharedAdbPath(paths, fsModule));
  const adb = (args, options) => adbRunner(adbPath(), args, options);
  /**
   * serial -> {
   *   serial, avd, pid, port, startedAt, startTicks, logs, exited, child, sessionId,
   *   generation, project, moduleId, poolManaged, projectUncertain, cleanProfile,
   *   pinned, closing, closingPromise, lastUsedAt, lastReleasedAt, activeOps
   * }
   */
  const managed = new Map();
  /** avd -> { project: string|null, moduleId: string|null, dirty: boolean, cleanVerified: boolean, updatedAt: number } */
  const avdBindings = new Map();
  /** avd -> { port: number|null, project: string|null }; a start in flight, counted before any await. */
  const reservations = new Map();
  /** serial -> Set<string> active live session ids (both control and observe protect from idle shutdown). */
  const liveSessions = new Map();
  /** @type {Set<(event: Record<string, any>) => void>} */
  const lifecycleListeners = new Set();
  let lastAdb = new Set();
  let loaded = false;
  let registryUncertain = false;
  let nextGeneration = 1;

  const serialOf = port => `emulator-${port}`;
  const portOf = serial => Number(serial.slice('emulator-'.length));
  const registryPath = () => (typeof registryFile === 'function' ? registryFile() : registryFile);

  function poolConfig() {
    const raw = typeof getPoolSettings === 'function' ? getPoolSettings() : null;
    const normalized = normalizeAndroidPoolSettings(raw || ANDROID_POOL_DEFAULTS);
    if (Number.isInteger(maxEmulators) && maxEmulators >= 1) {
      return { ...normalized, maxEmulators, minEmulators: Math.min(normalized.minEmulators, maxEmulators) };
    }
    return normalized;
  }

  function emitLifecycle(event) {
    for (const fn of [...lifecycleListeners]) {
      try { fn(event); } catch { /* listener errors must not affect registry state */ }
    }
  }

  function persist() {
    const file = registryPath();
    if (!file || registryUncertain) return;
    try {
      const records = [...managed]
        .filter(([, r]) => !r.exited)
        .map(([serial, r]) => ({
          serial,
          avd: r.avd,
          port: r.port,
          pid: r.pid,
          startTicks: r.startTicks,
          startedAt: r.startedAt,
          sessionId: r.sessionId,
          generation: r.generation,
          project: r.project,
          moduleId: r.moduleId,
          poolManaged: r.poolManaged,
          projectUncertain: r.projectUncertain === true,
          cleanProfile: r.cleanProfile === true,
          pinned: r.pinned === true,
          lastUsedAt: r.lastUsedAt,
          lastReleasedAt: r.lastReleasedAt,
        }));
      const bindings = {};
      for (const [avd, b] of avdBindings) {
        bindings[avd] = {
          project: b.project,
          moduleId: b.moduleId,
          dirty: b.dirty === true,
          cleanVerified: b.cleanVerified === true,
          updatedAt: b.updatedAt,
        };
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: REGISTRY_VERSION, nextGeneration, records, avdBindings: bindings }), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch { /* best effort: the live map stays authoritative for this session */ }
  }

  /** After a restart: re-adopt persisted records only when the process still proves to be that emulator. */
  function recover() {
    if (loaded) return;
    loaded = true;
    const file = registryPath();
    if (!file) return;
    if (!fs.existsSync(file)) return;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      // Corrupt persisted state: fail closed for isolation and automatic shutdown.
      registryUncertain = true;
      return;
    }
    if (!parsed || (parsed.version !== 1 && parsed.version !== REGISTRY_VERSION) || !Array.isArray(parsed.records)) {
      registryUncertain = true;
      return;
    }
    if (Number.isInteger(parsed.nextGeneration) && parsed.nextGeneration > nextGeneration) {
      nextGeneration = parsed.nextGeneration;
    }
    if (parsed.avdBindings && typeof parsed.avdBindings === 'object' && !Array.isArray(parsed.avdBindings)) {
      for (const [avd, b] of Object.entries(parsed.avdBindings)) {
        if (!AVD_RE.test(avd) || !b || typeof b !== 'object') continue;
        const proj = b.project ? normalizeProjectKey(b.project) : null;
        avdBindings.set(avd, {
          project: proj || null,
          moduleId: normalizeModuleId(b.moduleId),
          dirty: b.dirty === true,
          cleanVerified: b.cleanVerified === true,
          updatedAt: Number.isFinite(Number(b.updatedAt)) ? Number(b.updatedAt) : now(),
        });
      }
    }
    for (const r of parsed.records) {
      if (!r || !AVD_RE.test(String(r.avd)) || !PORTS.includes(r.port) || !Number.isInteger(r.pid) || managed.has(serialOf(r.port))) continue;
      if (!verifyProcess(r)) continue;
      const gen = Number.isInteger(r.generation) && r.generation >= 1 ? r.generation : nextGeneration++;
      if (gen >= nextGeneration) nextGeneration = gen + 1;
      const project = r.project ? normalizeProjectKey(r.project) : null;
      const poolManaged = r.poolManaged === true || Boolean(project);
      const binding = avdBindings.get(r.avd);
      const conflictingBinding = Boolean(
        binding && binding.dirty && binding.project && project && binding.project !== project,
      );
      const missingProject = !project && r.cleanProfile !== true;
      const projectUncertain = parsed.version !== 2 || r.projectUncertain === true || conflictingBinding || missingProject;
      const startedAt = Number.isFinite(Number(r.startedAt)) ? Number(r.startedAt) : now();
      const lastUsedAt = Number.isFinite(Number(r.lastUsedAt)) ? Number(r.lastUsedAt) : startedAt;
      const lastReleasedAt = Number.isFinite(Number(r.lastReleasedAt)) ? Number(r.lastReleasedAt) : null;
      managed.set(serialOf(r.port), {
        serial: serialOf(r.port),
        avd: r.avd,
        pid: r.pid,
        port: r.port,
        startedAt,
        startTicks: r.startTicks ?? null,
        logs: '',
        exited: false,
        child: null,
        sessionId: r.sessionId,
        generation: gen,
        project,
        moduleId: normalizeModuleId(r.moduleId),
        poolManaged,
        projectUncertain,
        cleanProfile: r.cleanProfile === true,
        pinned: r.pinned === true,
        closing: false,
        closingPromise: null,
        lastUsedAt,
        lastReleasedAt,
        activeOps: 0,
      });
    }
    persist();
  }

  /**
   * Fail-closed identity: PID, a recorded AND currently readable start time that agree (guards PID reuse),
   * an emulator executable and matching `-avd`/`-port` arguments. A missing start time on either side refuses.
   */
  function verifyProcess(record) {
    if (!Number.isInteger(record.pid) || record.pid <= 1) return false;
    if (record.startTicks == null || String(record.startTicks).trim() === '') return false;
    const info = inspectProcess(record.pid);
    if (!info || info.startTicks == null || String(info.startTicks).trim() === '') return false;
    if (String(record.startTicks) !== String(info.startTicks)) return false;
    return cmdlineMatches(info, record.avd, record.port);
  }

  /** Uniform fail-closed ownership check: a live child handle never bypasses current PID identity verification. */
  function stillOwned(record) {
    return !!record && !record.exited && verifyProcess(record);
  }

  /** Drop records of exited processes so their ports and slots are free without a status() call. */
  function prune() {
    let changed = false;
    const dropped = [];
    for (const [serial, r] of managed) {
      if (r.exited || (!r.child && !verifyProcess(r))) {
        managed.delete(serial);
        liveSessions.delete(serial);
        changed = true;
        dropped.push({ serial, generation: r.generation, avd: r.avd });
      }
    }
    if (changed) {
      persist();
      for (const item of dropped) emitLifecycle({ type: 'exited', ...item });
    }
  }

  function managedByAvd(avd) { return [...managed.values()].find(r => r.avd === avd && !r.exited); }

  /** Union of ADB serials, booting managed instances and reserved ports, plus port-less reservations. */
  function occupancy(adbSerials) {
    const serials = new Set(adbSerials);
    for (const [serial, r] of managed) if (!r.exited) serials.add(serial);
    let portless = 0;
    for (const r of reservations.values()) { if (r.port == null) portless++; else serials.add(serialOf(r.port)); }
    return { serials, count: serials.size + portless };
  }

  function idleSinceOf(record) {
    return Math.max(record.lastUsedAt || record.startedAt || 0, record.lastReleasedAt || 0);
  }

  function hasLiveSession(serial) {
    const set = liveSessions.get(serial);
    return Boolean(set && set.size > 0);
  }

  /**
   * Server-side project isolation check for managed emulators.
   * External/manual emulators and unscoped legacy instances keep existing rules.
   * Foreign managed emulators and uncertain assignments are rejected before reading
   * any metadata, image, logs or running control/install, without leaking owner info.
   * @param {string} serial
   * @param {{ workspace?: string }} [opts]
   */
  function checkProjectAccess(serial, { workspace } = {}) {
    recover(); prune();
    if (typeof serial !== 'string' || !SERIAL_RE.test(serial)) return { allowed: true, managed: false };
    if (registryUncertain) return { allowed: false, managed: true, reason: 'assignment-uncertain' };
    const record = managed.get(serial);
    if (!record || record.exited) return { allowed: true, managed: false };
    if (record.projectUncertain) return { allowed: false, managed: true, reason: 'assignment-uncertain' };

    // A pre-warmed verified-clean unbound pool instance holds no foreign project data yet.
    if (!record.project && record.cleanProfile === true) return { allowed: true, managed: true, record };
    const caller = normalizeProjectKey(workspace);
    if (!caller || caller !== record.project) {
      return { allowed: false, managed: true, reason: 'project-isolated' };
    }
    return { allowed: true, managed: true, record };
  }

  /**
   * Throws a stable error code (with zero owner details) when `serial` is not accessible to `workspace`.
   * @param {string} serial @param {{ workspace?: string }} [opts]
   */
  function assertAccessible(serial, { workspace } = {}) {
    const result = checkProjectAccess(serial, { workspace });
    if (!result.allowed) {
      if (result.reason === 'assignment-uncertain') throw failure('emulator-assignment-uncertain', 403);
      throw failure('device-not-in-pool', 403);
    }
    return result;
  }

  /** Checks whether `avd` may be started/claimed by `project` without leaking another project's data. */
  function isAvdAllowedForProject(avd, project, { cleanProfile = false } = {}) {
    recover();
    if (registryUncertain) return { allowed: false, reason: 'assignment-uncertain' };
    const binding = avdBindings.get(avd);
    // Never bound on first use: only the owner approval (`approveAvd`) creates the first binding.
    if (!binding) return { allowed: false, reason: 'unassigned', binding: null };
    if (binding.cleanVerified && !binding.dirty) return { allowed: true, binding };
    const target = normalizeProjectKey(project);
    if (target && binding.project === target) return { allowed: true, binding };
    if (cleanProfile && binding.cleanVerified && !binding.dirty) return { allowed: true, binding };
    return { allowed: false, reason: 'project-isolated' };
  }

  async function avds() {
    try { return (await runner(paths.emulator, ['-list-avds'], { timeout: 10000, maxBuffer: 256 * 1024 })).split(/\r?\n/).map(x => x.trim()).filter(x => AVD_RE.test(x)); }
    catch (err) { if (err.code === 'emulator-missing' || err.code === 'emulator-command-failed') return []; throw err; }
  }

  /** Every emulator transport ADB reports, in any state; throws `adb-unavailable` when ADB cannot be asked. */
  async function adbEmulators() {
    let text;
    try { text = outputText(await adb(['devices'], { timeout: 8000, maxBuffer: 256 * 1024 })); }
    catch { throw failure('adb-unavailable', 503); }
    const rows = text.split(/\r?\n/).slice(1).map(x => x.trim().split(/\s+/)).filter(x => SERIAL_RE.test(x[0] || ''));
    lastAdb = new Set(rows.map(x => x[0]));
    return rows.map(x => ({ serial: x[0], state: x[1] }));
  }

  function systemReadiness() {
    const emulatorAvailable = fsModule.existsSync(paths.emulator);
    let kvm = { available: false, code: 'kvm-denied', hint: 'Dodaj użytkownika uruchamiającego Cretli do grupy kvm, następnie zaloguj się ponownie.' };
    try { if (fsModule.accessSync) { fsModule.accessSync('/dev/kvm', fs.constants.R_OK | fs.constants.W_OK); kvm = { available: true, code: null, hint: null }; } }
    catch {}
    return { emulatorAvailable, kvm };
  }

  async function readProp(serial, args) {
    try { return outputText(await adb(['-s', serial, ...args], { timeout: 5000, maxBuffer: 4096 })); } catch { return null; }
  }

  async function avdNameOf(serial) {
    const out = await readProp(serial, ['emu', 'avd', 'name']);
    return out == null ? null : out.split(/\r?\n/)[0].trim() || null;
  }

  async function probeReady(serial) {
    const boot = await readProp(serial, ['shell', 'getprop', 'sys.boot_completed']);
    const bootCompleted = boot?.trim() === '1';
    const pm = bootCompleted ? await readProp(serial, ['shell', 'pm', 'path', 'android']) : null;
    const packageManagerReady = /^package:/m.test(pm || '');
    return { bootCompleted, packageManagerReady, ready: bootCompleted && packageManagerReady };
  }

  /**
   * Read-only status snapshot. Polling status never extends instance lifetime or leases.
   * When `workspace` is provided (or when a managed record is project-scoped), foreign managed
   * instances and uncertain assignments are excluded before reading their metadata or logs.
   * @param {{ workspace?: string, includeAllManaged?: boolean }} [opts]
   */
  async function status({ workspace, includeAllManaged = false } = {}) {
    recover(); prune();
    const cfg = poolConfig();
    const availableAvds = await avds();
    const { emulatorAvailable, kvm } = systemReadiness();
    let rows = [], adbState = { available: true, code: null };
    try { rows = await adbEmulators(); } catch (err) { adbState = { available: false, code: err.code }; }
    const connected = rows.filter(x => x.state === 'device');
    const local = adbState.available && connected.length ? findProcesses() : [];
    const visibleConnected = connected.filter(({ serial }) => {
      if (includeAllManaged) return true;
      return checkProjectAccess(serial, { workspace }).allowed;
    });
    const running = await Promise.all(visibleConnected.map(async ({ serial }) => {
      const { bootCompleted, packageManagerReady, ready } = await probeReady(serial);
      const record = managed.get(serial);
      const avd = await avdNameOf(serial);
      // A serial is only ours when the registry record agrees with the AVD the emulator reports.
      const owned = !!record && !record.exited && (!avd || avd === record.avd);
      const origin = owned ? 'managed' : local.some(p => p.port === portOf(serial)) ? 'manual' : 'external';
      if (!owned) {
        return { serial, avd: avd || null, bootCompleted, packageManagerReady, ready, origin, logs: '' };
      }
      return {
        serial,
        avd: avd || record.avd,
        bootCompleted,
        packageManagerReady,
        ready,
        origin,
        logs: record.logs,
        generation: record.generation,
        pinned: record.pinned,
        closing: record.closing,
        moduleId: record.moduleId,
        idleSince: new Date(idleSinceOf(record)).toISOString(),
        cleanProfile: record.cleanProfile,
      };
    }));
    for (const [serial, r] of managed) {
      if (r.exited || connected.some(x => x.serial === serial)) continue;
      if (!includeAllManaged && !checkProjectAccess(serial, { workspace }).allowed) continue;
      running.push({
        serial,
        avd: r.avd,
        bootCompleted: false,
        packageManagerReady: false,
        ready: false,
        origin: 'managed',
        logs: r.logs,
        generation: r.generation,
        pinned: r.pinned,
        closing: r.closing,
        moduleId: r.moduleId,
        idleSince: new Date(idleSinceOf(r)).toISOString(),
        cleanProfile: r.cleanProfile,
      });
    }
    const { count } = occupancy(rows.map(x => x.serial));
    return {
      sdk: paths.sdk,
      emulatorAvailable,
      avds: availableAvds,
      unassignedAvds: registryUncertain ? [] : availableAvds.filter(a => !avdBindings.has(a) && !reservations.has(a) && !managedByAvd(a)),
      kvm,
      adb: adbState,
      running,
      starting: reservations.size,
      occupied: count,
      maxEmulators: cfg.maxEmulators,
    };
  }

  /**
   * Starts an AVD. When `project` (or `workspace`) is provided, enforces AVD project isolation
   * and persists the binding across lease releases and server restarts.
   * @param {string} avd
   * @param {{ project?: string, workspace?: string, moduleId?: string | null, poolManaged?: boolean, cleanProfile?: boolean }} [opts]
   */
  async function start(avd, opts = {}) {
    if (typeof avd !== 'string' || !AVD_RE.test(avd)) throw failure('invalid-avd');
    recover(); prune();
    if (registryUncertain) throw failure('emulator-assignment-uncertain', 403);
    const cfg = poolConfig();
    const project = normalizeProjectKey(opts.project ?? opts.workspace) || null;
    const moduleId = normalizeModuleId(opts.moduleId);
    const poolManaged = opts.poolManaged === true || Boolean(project);
    const cleanProfile = opts.cleanProfile === true;
    const unassigned = async () => {
      // Do not ask the user to approve an AVD that is not installed.
      const installed = await avds();
      return installed.length && !installed.includes(avd) ? failure('avd-not-found', 404) : avdUnassignedError(avd);
    };
    if (cleanProfile && !avdBindings.get(avd)?.cleanVerified) {
      throw avdBindings.has(avd) ? failure('emulator-assignment-uncertain', 403) : await unassigned();
    }
    if (poolManaged && !project && !cleanProfile) throw failure('emulator-assignment-uncertain', 403);
    if (project) {
      const allowed = isAvdAllowedForProject(avd, project, { cleanProfile });
      if (!allowed.allowed) {
        if (allowed.reason === 'unassigned') throw await unassigned();
        throw failure(allowed.reason === 'assignment-uncertain' ? 'emulator-assignment-uncertain' : 'device-not-in-pool', 403);
      }
    }
    // Everything up to the reservation is synchronous: two requests for one AVD can never both pass.
    if (reservations.has(avd) || managedByAvd(avd)) throw failure('already-running', 409);
    if (occupancy(lastAdb).count >= cfg.maxEmulators) throw failure('emulator-limit', 409);
    if (workloadPressure() >= 2) throw failure('memory-pressure', 503);
    reservations.set(avd, { port: null, project });
    try {
      const { emulatorAvailable, kvm } = systemReadiness();
      if (!emulatorAvailable) throw failure('emulator-missing', 503);
      if (platform === 'linux' && !kvm.available) throw failure('kvm-denied', 503);
      const rows = await adbEmulators(); // fail closed: an unknown ADB state could hide external emulators
      prune();
      if (occupancy(rows.map(x => x.serial)).count > cfg.maxEmulators) throw failure('emulator-limit', 409);
      if (!(await avds()).includes(avd)) throw failure('avd-not-found', 404);
      const fresh = await adbEmulators();
      prune();
      if (occupancy(fresh.map(x => x.serial)).count > cfg.maxEmulators) throw failure('emulator-limit', 409);
      const taken = new Set(fresh.map(x => portOf(x.serial)));
      for (const [serial, r] of managed) if (!r.exited) taken.add(portOf(serial));
      for (const [other, r] of reservations) if (other !== avd && r.port != null) taken.add(r.port);
      const port = PORTS.find(x => !taken.has(x));
      if (port == null) throw failure('emulator-ports-full', 409);
      reservations.get(avd).port = port;
      const serial = serialOf(port);
      const snapshotDecision = evaluateCleanSnapshotPolicy({
        avd,
        cleanProfile,
        project,
        binding: avdBindings.get(avd) || null,
        // Snapshot activation is unavailable until a trusted clean lifecycle exists.
        enabled: false,
        sdkPath: paths.sdk,
        avdHome: resolvedAvdHome,
        fsModule,
      });
      diag().recordSnapshotOutcome?.({ used: snapshotDecision.useSnapshot, reason: snapshotDecision.reason });
      const snapshotArgs = snapshotDecision.useSnapshot
        ? ['-snapshot', snapshotDecision.snapshotName, '-no-snapshot-save']
        : ['-no-snapshot-load', '-no-snapshot-save'];
      // swiftshader_indirect crashed qemu (SIGSEGV in generated code); swangle renders GLES through ANGLE.
      const spawnArgs = ['-avd', avd, '-no-window', '-no-audio', '-no-boot-anim', ...snapshotArgs, '-gpu', 'swangle', '-port', String(port)];

      // Directories of emulators that ended while the server was down; never with an injected filesystem.
      if (fsModule === fs && platform === 'linux') void removeOrphanEmulatorTempDirs({ inspectProcess });
      const tempDir = createEmulatorTempDir(fsModule, platform, home);
      if (fsModule === fs && tempDir) void removeOrphanEmulatorTempDirs({ inspectProcess, root: path.dirname(tempDir) });
      const removeTempDir = () => {
        if (!tempDir) return;
        removeEmulatorTempDirWhenIdle(tempDir, {
          isAlive: () => child instanceof ChildProcess && Number.isInteger(child.pid) && processGroupAlive(/** @type {number} */ (child.pid)),
          remove: (dir) => fsModule.rm(dir, { recursive: true, force: true }, () => {}),
        });
      };
      let child;
      try {
        child = spawn(paths.emulator, spawnArgs, {
          detached: true,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          ...(tempDir ? { env: { ...env, TMPDIR: tempDir, ANDROID_TMP: tempDir } } : {}),
        });
        if (!Number.isInteger(child?.pid)) throw failure('emulator-spawn-failed', 502);
      } catch (error) {
        child?.once?.('error', () => {});
        removeTempDir();
        throw error;
      }
      shrinkCoreDump(child, platform);
      const inspected = inspectProcess(child.pid);
      const startTicks = inspected?.startTicks != null && String(inspected.startTicks).trim() !== '' ? String(inspected.startTicks) : null;
      if (tempDir) writeEmulatorTempOwner(tempDir, { pid: child.pid, startTicks });
      const generation = nextGeneration++;
      const startedAt = now();
      const record = {
        serial,
        avd,
        pid: child.pid,
        port,
        startedAt,
        startTicks,
        logs: '',
        exited: false,
        child,
        sessionId,
        generation,
        project,
        moduleId,
        poolManaged,
        projectUncertain: !project && !cleanProfile,
        cleanProfile,
        pinned: false,
        closing: false,
        closingPromise: null,
        lastUsedAt: startedAt,
        lastReleasedAt: null,
        activeOps: 0,
      };
      managed.set(serial, record);
      if (project) {
        avdBindings.set(avd, { project, moduleId, dirty: true, cleanVerified: false, updatedAt: startedAt });
      } else if (cleanProfile) {
        avdBindings.set(avd, { project: null, moduleId: null, dirty: false, cleanVerified: true, updatedAt: startedAt });
      }
      child.stdout?.on('data', chunk => { record.logs = appendBounded(record.logs, chunk); });
      child.stderr?.on('data', chunk => { record.logs = appendBounded(record.logs, chunk); });
      const onGone = () => {
        removeTempDir();
        record.exited = true;
        record.closing = false;
        record.closingPromise = null;
        liveSessions.delete(serial);
        if (managed.get(serial) === record) { managed.delete(serial); persist(); }
        emitLifecycle({ type: 'exited', serial, avd, generation });
      };
      child.once('error', onGone);
      child.once('exit', onGone);
      child.unref?.();
      persist();
      emitLifecycle({ type: 'started', serial, avd, port, generation, project, moduleId, snapshot: snapshotDecision });
      return { serial, avd, port, generation, snapshot: snapshotDecision };
    } finally { reservations.delete(avd); }
  }

  /**
   * Executes the fail-closed stop sequence for a managed record (`stillOwned` + AVD check before
   * ADB kill, and re-verified `stillOwned` before fallback SIGTERM).
   */
  async function stopRecord(serial, record) {
    const dropUnowned = () => {
      record.closing = false;
      record.closingPromise = null;
      if (managed.get(serial) === record) { managed.delete(serial); persist(); }
      emitLifecycle({ type: 'dropped', serial, avd: record.avd, generation: record.generation });
      throw failure('emulator-not-managed', 403);
    };
    try {
      if (!stillOwned(record)) dropUnowned();
      const avd = await avdNameOf(serial);
      if (record.child ? (avd && avd !== record.avd) : avd !== record.avd) dropUnowned();
      if (!stillOwned(record)) dropUnowned();
      try { await adb(['-s', serial, 'emu', 'kill'], { timeout: 5000, maxBuffer: 4096 }); }
      catch {
        if (!record.pid || record.exited) throw failure('emulator-stop-failed', 502);
        // ADB failed: the process may have exited and the PID been reused meanwhile, so re-prove identity first.
        if (!stillOwned(record)) dropUnowned();
        try { kill(record.pid, 'SIGTERM'); } catch (err) { if (err.code !== 'ESRCH') throw failure('emulator-stop-failed', 502); }
      }
      record.exited = true;
      liveSessions.delete(serial);
      if (managed.get(serial) === record) { managed.delete(serial); persist(); }
      emitLifecycle({ type: 'stopped', serial, avd: record.avd, generation: record.generation });
      return { serial, stopped: true };
    } catch (err) {
      if (!record.exited && managed.get(serial) === record) {
        emitLifecycle({ type: 'close-failed', serial, avd: record.avd, generation: record.generation });
      }
      throw err;
    } finally {
      record.closing = false;
      record.closingPromise = null;
    }
  }

  /** @param {string} serial @param {{ workspace?: string }} [opts] */
  async function stop(serial, { workspace } = {}) {
    if (typeof serial !== 'string' || !SERIAL_RE.test(serial)) throw failure('invalid-serial');
    recover(); prune();
    if (workspace !== undefined) assertAccessible(serial, { workspace });
    else if (registryUncertain) throw failure('emulator-assignment-uncertain', 403);
    const record = managed.get(serial);
    if (!record || record.exited) {
      // Never touch an instance this registry did not start, whatever its serial says.
      const rows = await adbEmulators().catch(() => []);
      throw rows.some(x => x.serial === serial) ? failure('emulator-not-managed', 403) : failure('emulator-not-running', 404);
    }
    if (record.closing && record.closingPromise) return record.closingPromise;
    record.closing = true;
    emitLifecycle({ type: 'closing', serial, avd: record.avd, generation: record.generation });
    const promise = stopRecord(serial, record);
    record.closingPromise = promise;
    return promise;
  }

  /** @param {string} serial @param {{ workspace?: string }} [opts] */
  async function rotate(serial, { workspace } = {}) {
    if (typeof serial !== 'string' || !SERIAL_RE.test(serial)) throw failure('invalid-serial');
    if (workspace !== undefined) assertAccessible(serial, { workspace });
    const rows = await adbEmulators().catch(() => []);
    if (!rows.some(x => x.serial === serial && x.state === 'device')) throw failure('emulator-not-running', 404);
    return trackActivity(serial, async () => {
      await adb(['-s', serial, 'emu', 'rotate'], { timeout: 5000, maxBuffer: 4096 });
      return { serial, rotated: true };
    });
  }

  /**
   * Pin or unpin a managed emulator. Pin protects the process from idle shutdown without taking control.
   * @param {string} serial @param {boolean} pinned @param {{ workspace?: string }} [opts]
   */
  function pin(serial, pinned, { workspace } = {}) {
    if (typeof serial !== 'string' || !SERIAL_RE.test(serial)) throw failure('invalid-serial');
    if (typeof pinned !== 'boolean') throw failure('invalid-input', 400);
    recover(); prune();
    assertAccessible(serial, { workspace });
    const record = managed.get(serial);
    if (!record || record.exited) throw failure('emulator-not-managed', 403);
    record.pinned = pinned;
    persist();
    emitLifecycle({ type: 'pin', serial, pinned, generation: record.generation });
    return { serial, pinned: record.pinned, generation: record.generation };
  }

  /** Marks the start of an active operation (guards against idle shutdown while in flight). */
  function beginActivity(serial) {
    const record = managed.get(serial);
    if (!record || record.exited) return false;
    record.activeOps++;
    return true;
  }

  /** Marks the end of an active operation and advances `lastUsedAt` to completion time. */
  function endActivity(serial) {
    const record = managed.get(serial);
    if (!record) return;
    if (record.activeOps > 0) record.activeOps--;
    if (!record.exited) record.lastUsedAt = Math.max(record.lastUsedAt || 0, now());
  }

  /** Notes a completed active use without changing `activeOps`. */
  function noteActivity(serial, at = now()) {
    const record = managed.get(serial);
    if (!record || record.exited) return;
    record.lastUsedAt = Math.max(record.lastUsedAt || 0, at);
  }

  /** Wraps an async operation with `beginActivity`/`endActivity`. */
  async function trackActivity(serial, fn) {
    const tracked = beginActivity(serial);
    try { return await fn(); } finally { if (tracked) endActivity(serial); }
  }

  /** Tracks an open Live session (`control` or `observe`) to protect the process from idle shutdown. */
  function beginLiveSession(serial, liveId) {
    if (!SERIAL_RE.test(String(serial || '')) || !liveId) return;
    let set = liveSessions.get(serial);
    if (!set) { set = new Set(); liveSessions.set(serial, set); }
    set.add(String(liveId));
  }

  /** Releases Live session protection and counts idle time from session close. */
  function endLiveSession(serial, liveId) {
    const set = liveSessions.get(serial);
    if (set) {
      set.delete(String(liveId));
      if (!set.size) liveSessions.delete(serial);
    }
    noteActivity(serial, now());
  }

  /** Records when a lease on `serial` ended (release or expiry timestamp). */
  function noteLeaseReleased(serial, endedAt = now()) {
    const record = managed.get(serial);
    if (!record || record.exited) return;
    const at = Number.isFinite(Number(endedAt)) ? Number(endedAt) : now();
    record.lastReleasedAt = Math.max(record.lastReleasedAt || 0, at);
  }

  /**
   * Claims a clean, unbound managed instance for `(project, moduleId)` synchronously.
   * Refuses if the instance is closing, uncertain, or already bound to another project.
   * @param {string} serial @param {{ project?: string, moduleId?: string | null }} [opts]
   */
  function claimInstance(serial, { project, moduleId } = {}) {
    recover(); prune();
    const record = managed.get(serial);
    if (!record || record.exited || record.closing || record.projectUncertain || registryUncertain) return false;
    const targetProject = normalizeProjectKey(project);
    if (!targetProject) return false;
    if (record.project && record.project !== targetProject) return false;
    const targetModule = normalizeModuleId(moduleId);
    // Claiming again for the same project grants nothing new.
    const reassigned = record.project !== targetProject;
    record.project = targetProject;
    if (targetModule) record.moduleId = targetModule;
    record.poolManaged = true;
    record.cleanProfile = false;
    record.lastUsedAt = Math.max(record.lastUsedAt || 0, now());
    avdBindings.set(record.avd, { project: targetProject, moduleId: record.moduleId, dirty: true, cleanVerified: false, updatedAt: now() });
    persist();
    if (reassigned) bumpAccessRevision();
    return true;
  }

  /**
   * Marks a stopped AVD as verified clean/empty so it may be safely assigned to any project.
   * Refuses while the AVD is running or starting.
   */
  function markAvdClean(avd) {
    if (typeof avd !== 'string' || !AVD_RE.test(avd)) throw failure('invalid-avd');
    recover(); prune();
    if (reservations.has(avd) || managedByAvd(avd)) throw failure('already-running', 409);
    avdBindings.set(avd, { project: null, moduleId: null, dirty: false, cleanVerified: true, updatedAt: now() });
    persist();
    bumpAccessRevision();
    return { avd, cleanVerified: true };
  }

  /**
   * Owner approval of an AVD that has no assignment yet: `clean` marks it verified empty
   * (any project may claim it on its next start), `project` binds it to `project`.
   * Never changes an existing assignment. Reachable only from the owner REST route.
   * @param {string} avd @param {{ mode?: string, project?: string }} [opts]
   */
  async function approveAvd(avd, { mode, project } = {}) {
    if (typeof avd !== 'string' || !AVD_RE.test(avd)) throw failure('invalid-avd');
    if (mode !== 'clean' && mode !== 'project') throw failure('invalid-input');
    recover(); prune();
    // With an unreadable registry nothing would be persisted, so no approval can be recorded.
    if (registryUncertain) throw failure('emulator-assignment-uncertain', 403);
    const target = normalizeProjectKey(project);
    if (mode === 'project' && !target) throw failure('workspace-required');
    if (!(await avds()).includes(avd)) throw failure('avd-not-found', 404);
    // Synchronous from here: a concurrent start or approval cannot slip in between.
    if (reservations.has(avd) || managedByAvd(avd) || findProcesses().some(p => p.avd === avd)) throw failure('already-running', 409);
    if (avdBindings.has(avd)) throw failure('avd-already-assigned', 409);
    if (mode === 'clean') {
      markAvdClean(avd);
    } else {
      avdBindings.set(avd, { project: target, moduleId: null, dirty: true, cleanVerified: false, updatedAt: now() });
      persist();
    }
    return { avd, mode };
  }

  /**
   * Atomically verifies process identity, activity, lease owner, live sessions, pin and
   * uncertain assignment, marks `closing = true` synchronously, and stops the instance.
   * Returns `{ closed: false, reason }` if any guard protects the instance, or
   * `{ closed: true, serial, generation, promise }` once closing has begun.
   */
  function tryCloseManaged(serial, { leases = null, idleShutdownMs = null, force = false } = {}) {
    recover(); prune();
    if (registryUncertain) return { closed: false, reason: 'assignment-uncertain' };
    const record = managed.get(serial);
    if (!record || record.exited) return { closed: false, reason: 'not-managed' };
    if (record.closing) return { closed: false, reason: 'already-closing', promise: record.closingPromise };
    if (record.projectUncertain) return { closed: false, reason: 'assignment-uncertain' };
    // Never touch a process whose current PID/startTicks/cmdline identity fails verification.
    if (!stillOwned(record)) return { closed: false, reason: 'identity-unverified' };
    if (record.pinned) return { closed: false, reason: 'pinned' };
    if (record.activeOps > 0) return { closed: false, reason: 'active' };
    if (hasLiveSession(serial)) return { closed: false, reason: 'live-open' };
    // Sweeping/checking lease lazily triggers expiry callbacks before reading idleSince.
    if (leases && leases.get(serial)) return { closed: false, reason: 'leased' };
    const cfg = poolConfig();
    const threshold = idleShutdownMs ?? cfg.idleShutdownMs;
    const idleFor = now() - idleSinceOf(record);
    if (!force && idleFor < threshold) return { closed: false, reason: 'not-idle', idleFor, remainingMs: threshold - idleFor };
    // Synchronous state transition: no concurrent acquire can claim this record now.
    record.closing = true;
    emitLifecycle({ type: 'closing', serial, avd: record.avd, generation: record.generation });
    const promise = stopRecord(serial, record);
    record.closingPromise = promise;
    return { closed: true, serial, generation: record.generation, promise };
  }

  /**
   * Evaluates every managed emulator against the idle shutdown cutoff and closes eligible
   * unpinned, inactive, unleased instances (respecting `minEmulators`).
   * Under host memory pressure, applies the shorter `pressureIdleShutdownMs` cutoff
   * while preserving every active/leased/pinned/live/uncertain/foreign safety guard.
   */
  async function sweepIdle({
    leases = null,
    idleShutdownMs = null,
    minEmulators = null,
    memoryPressure = false,
    pressureIdleShutdownMs = null,
  } = {}) {
    recover(); prune();
    if (registryUncertain) return { closed: [], skipped: [{ reason: 'assignment-uncertain' }], memoryPressure: Boolean(memoryPressure) };
    leases?.sweepExpired?.();
    const cfg = poolConfig();
    const baseThreshold = idleShutdownMs ?? cfg.idleShutdownMs;
    const pressureThreshold = pressureIdleShutdownMs ?? cfg.pressureIdleShutdownMs;
    const underPressure = Boolean(memoryPressure);
    const threshold = underPressure ? Math.min(baseThreshold, pressureThreshold) : baseThreshold;
    const minKeep = minEmulators ?? cfg.minEmulators;
    const candidates = [...managed.entries()]
      .filter(([, r]) => !r.exited)
      .sort((a, b) => idleSinceOf(a[1]) - idleSinceOf(b[1]));
    let remainingCount = candidates.length;
    const started = [];
    const skipped = [];
    for (const [serial] of candidates) {
      if (remainingCount <= minKeep) {
        skipped.push({ serial, reason: 'min-emulators' });
        continue;
      }
      const attempt = tryCloseManaged(serial, { leases, idleShutdownMs: threshold });
      if (attempt.closed) {
        remainingCount--;
        started.push(attempt);
      } else {
        skipped.push({ serial, reason: attempt.reason });
      }
    }
    const closed = [];
    for (const item of started) {
      try {
        await item.promise;
        closed.push({ serial: item.serial, generation: item.generation, ...(underPressure ? { reason: 'memory-pressure' } : {}) });
      } catch (err) {
        skipped.push({ serial: item.serial, reason: /** @type {any} */ (err)?.code || 'stop-failed' });
      }
    }
    if (underPressure && closed.length > 0) {
      diag().recordPressureShutdown?.(closed.length);
    }
    return { closed, skipped, memoryPressure: underPressure, effectiveIdleShutdownMs: threshold };
  }

  /** Samples live RSS/CPU stats for currently managed emulator processes (best-effort). */
  const sampleCpu = createProcessCpuSampler();
  /** @param {{ workspace?: string }} [scope] */
  function sampleManagedProcesses({ workspace } = {}) {
    recover(); prune();
    const out = [];
    for (const [serial, r] of managed) {
      if (r.exited || !checkProjectAccess(serial, { workspace }).allowed) continue;
      const stats = sampleProcessTreeStats(r.pid, { fsModule });
      out.push({
        serial,
        avd: r.avd,
        pid: r.pid,
        generation: r.generation,
        rssMb: stats?.rssMb ?? null,
        cpuTicks: stats?.cpuTicks ?? null,
        ...sampleCpu(`${serial}:${r.generation}`, stats),
        processCount: stats?.pids?.length ?? 0,
      });
    }
    return out;
  }

  /** Internal read-only snapshot of one managed record for the pool coordinator. */
  function getManagedRecord(serial) {
    recover(); prune();
    const r = managed.get(serial);
    if (!r || r.exited) return null;
    return {
      serial: r.serial,
      avd: r.avd,
      port: r.port,
      generation: r.generation,
      project: r.project,
      moduleId: r.moduleId,
      poolManaged: r.poolManaged,
      projectUncertain: r.projectUncertain || registryUncertain,
      cleanProfile: r.cleanProfile,
      pinned: r.pinned,
      closing: r.closing,
      closingPromise: r.closingPromise,
      activeOps: r.activeOps,
      hasLive: hasLiveSession(serial),
      lastUsedAt: r.lastUsedAt,
      lastReleasedAt: r.lastReleasedAt,
      idleSince: idleSinceOf(r),
    };
  }

  /** Internal read-only snapshot of all live managed records. */
  function listManagedRecords() {
    recover(); prune();
    return [...managed.keys()].map(serial => getManagedRecord(serial)).filter(Boolean);
  }

  /** Internal read-only view of persistent AVD project binding. */
  function getAvdBinding(avd) {
    recover();
    const b = avdBindings.get(avd);
    return b ? { ...b } : null;
  }

  /** True when the registry failed to load cleanly and isolation is fail-closed. */
  function isRegistryUncertain() {
    recover();
    return registryUncertain;
  }

  /** Polls until `serial` reports both `bootCompleted` and `packageManagerReady` (or aborts/times out). */
  async function waitForReady(serial, { timeoutMs = 120_000, pollMs = 500, signal = null, sleepFn = null } = {}) {
    const deadline = now() + timeoutMs;
    const wait = sleepFn || ((ms, sig) => new Promise((resolve) => {
      if (sig?.aborted) return resolve(undefined);
      const t = setTimeout(done, ms);
      t.unref?.();
      function done() { clearTimeout(t); sig?.removeEventListener('abort', done); resolve(undefined); }
      sig?.addEventListener('abort', done, { once: true });
    }));
    while (true) {
      if (signal?.aborted) throw failure('acquire-cancelled', 409);
      const record = managed.get(serial);
      if (record && (record.exited || record.closing)) throw failure('emulator-not-running', 409);
      const rows = await adbEmulators().catch(() => []);
      if (rows.some(x => x.serial === serial && x.state === 'device')) {
        const state = await probeReady(serial);
        if (state.ready) return state;
      }
      if (now() >= deadline) throw failure('emulator-boot-timeout', 504);
      const step = Math.max(1, Math.min(pollMs, deadline - now()));
      await wait(step, signal);
    }
  }

  function subscribeLifecycle(fn) {
    lifecycleListeners.add(fn);
    return () => { lifecycleListeners.delete(fn); };
  }

  return {
    status,
    start,
    stop,
    rotate,
    pin,
    paths,
    checkProjectAccess,
    assertAccessible,
    isAvdAllowedForProject,
    beginActivity,
    endActivity,
    noteActivity,
    trackActivity,
    beginLiveSession,
    endLiveSession,
    hasLiveSession,
    noteLeaseReleased,
    claimInstance,
    markAvdClean,
    approveAvd,
    tryCloseManaged,
    sweepIdle,
    getManagedRecord,
    listManagedRecords,
    getAvdBinding,
    isRegistryUncertain,
    waitForReady,
    subscribeLifecycle,
    poolConfig,
    sampleManagedProcesses,
  };
}

function sharedAdbPath(paths, fsModule) {
  const resolved = resolveAndroidAdbPath();
  return resolved !== 'adb' || !fsModule.existsSync(paths.adb) ? resolved : paths.adb;
}

let shared = null;
/** Process-wide registry: panel routes, MCP tools, Live and runner must share one instance. */
export function getAndroidEmulatorService() {
  if (!shared) {
    shared = createAndroidEmulatorService({
      registryFile: () => resolveDataPath('android-emulators.json'),
      getPoolSettings: () => getAndroidPoolSettings(),
    });
  }
  return shared;
}
export function setAndroidEmulatorService(service) { shared = service; }
