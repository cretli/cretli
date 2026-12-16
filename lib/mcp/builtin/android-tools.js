import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createAndroidService, resolveAndroidAdbPath, runAdb, androidError, SERIAL, EMULATOR_SERIAL } from '../../android/adb.js';
import { getAndroidEmulatorService } from '../../android/emulator.js';
import { createAndroidEmulatorPool, getAndroidEmulatorPool } from '../../android/pool.js';
import { quoteAndroidText } from '../../android/live.js';
import { getAndroidAccessPolicy, POLICY_ERRORS } from '../../android/access-policy.js';
import { getAndroidDeviceAccessConsent } from '../../android/device-access-consent.js';
import { getAndroidDeviceAdoptConsent } from '../../android/device-adopt-consent.js';
import { getAndroidDeviceRemoveConsent } from '../../android/device-remove-consent.js';
import { getAndroidFleet } from '../../android/fleet.js';
import { getDeviceLeaseManager } from '../../android/device-lease.js';
import { hasChatClients } from '../../sdk/sdk-history-updates.ts';
import { resolveCretliToolContext } from './tool-context.js';
import { mcpToolResult } from './result.js';
import { ANDROID_INSTALL_TIMEOUT_MS } from '../mcp-tool-names.js';
import { getChatByIdAsync } from '../../persist/chats-persist.js';
import { createProjectModuleService } from '../../projects/module-service.js';
import { snapshotModuleOperationTarget, selectOperationDevice } from '../../projects/module-operation-target.js';

const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const MAX_MCP_LEASE_MINUTES = 30;
const MAX_TRACKED_PACKAGES = 256;
const PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/;
const KEYS = new Set([3, 4, 187, 66, 67, 61, 111, 19, 20, 21, 22, 23, 24, 25, 26, 82]);
const MAX_APK = 512 * 1024 * 1024;
const MAX_SCREENSHOTS = 12;
const screenshotDir = (chat) => path.join(os.tmpdir(), 'cretli-android', String(chat || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_'));

export function saveAndroidScreenshot(chatId, bytes) {
  const dir = screenshotDir(chatId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = `${Date.now()}-${randomUUID()}.png`;
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' });
  const old = fs.readdirSync(dir).filter((entry) => entry.endsWith('.png') && entry !== name).sort();
  for (const entry of old.slice(0, Math.max(0, old.length - MAX_SCREENSHOTS + 1))) {
    try { fs.unlinkSync(path.join(dir, entry)); } catch {}
  }
  return file;
}

function packageName(value) {
  if (typeof value !== 'string' || !PACKAGE.test(value)) throw androidError('invalid-package', 400);
  return value;
}

function safeSerial(serial) {
  if (typeof serial !== 'string' || !SERIAL.test(serial)) throw androidError('invalid-serial', 400);
  return serial;
}

const workspaceOf = (session) => String(session?.workspaceFolder || '').trim() || undefined;
const chatOf = (session) => String(session?.chatId || '').trim().replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128) || 'unknown';

function validateApk(input, workspace) {
  if (typeof input !== 'string' || !input || !input.toLowerCase().endsWith('.apk')) throw androidError('invalid-apk-path', 400);
  const root = fs.realpathSync(workspace);
  const candidate = path.resolve(root, input);
  const real = fs.realpathSync(candidate);
  if (real === root || !real.startsWith(root + path.sep)) throw androidError('apk-outside-workspace', 403);
  const stat = fs.statSync(real);
  if (!stat.isFile() || stat.size > MAX_APK) throw androidError('invalid-apk-size', 400);
  return real;
}

/**
 * Every serial-taking tool passes the shared access policy (registry pool,
 * personal/human-release window, human-use classification, workspace filter).
 * Device-changing tools additionally run under the caller's `mcp:<chatId>`
 * lease (implicit for the call, or kept by `android_lease`) and the shared
 * per-serial slot. `android_install` requires an explicit own lease.
 */
export function createAndroidMcpTools({ service = createAndroidService(), emulator = null, pool = null, runner = runAdb, getAdbPath = resolveAndroidAdbPath, policy = null, fleet = null, leases = null, accessConsent = null, removeConsent = null, adoptConsent = null, hasChatClients: hasClients = hasChatClients, moduleService = null, getChat = getChatByIdAsync } = {}) {
  const emulatorSvc = () => emulator || getAndroidEmulatorService();
  const policySvc = () => policy || getAndroidAccessPolicy();
  const fleetSvc = () => fleet || getAndroidFleet();
  const leaseSvc = () => leases || getDeviceLeaseManager();
  let localPool = null;
  const poolSvc = () => {
    if (pool) return pool;
    if (emulator || leases) {
      if (!localPool) localPool = createAndroidEmulatorPool({ emulator: emulatorSvc(), leases: leaseSvc(), autoSweep: false });
      return localPool;
    }
    return getAndroidEmulatorPool();
  };
  const accessConsentSvc = () => accessConsent || getAndroidDeviceAccessConsent();
  const removeConsentSvc = () => removeConsent || getAndroidDeviceRemoveConsent();
  const adoptConsentSvc = () => adoptConsent || getAndroidDeviceAdoptConsent();
  // Packages this chat launched per serial count as "the tested app" for the classifier.
  /** @type {Map<string, Set<string>>} */
  const launched = new Map();
  const launchedKey = (session, serial) => `${chatOf(session)}|${serial}`;
  const allowed = (session, serial) => launched.get(launchedKey(session, serial)) || new Set();
  const remember = (session, serial, pkg) => {
    const key = launchedKey(session, serial);
    if (!launched.has(key) && launched.size >= MAX_TRACKED_PACKAGES) launched.delete(launched.keys().next().value);
    const set = launched.get(key) || new Set();
    set.add(pkg); launched.set(key, set);
  };
  const ensureActive = async (serial, session, { requireScreenFree = true, toolName = '', adopted = false } = {}) => {
    const target = safeSerial(serial);
    const checkPolicy = () => policySvc().check(target, { workspace: workspaceOf(session), allowPackages: [...allowed(session, target)], requireScreenFree });
    try {
      await checkPolicy();
    } catch (err) {
      const code = /** @type {any} */ (err)?.code;
      const use = /** @type {any} */ (err)?.use;
      const deviceId = /** @type {any} */ (err)?.deviceId;
      const deviceName = /** @type {any} */ (err)?.deviceName;
      const otherWorkspace = /** @type {any} */ (err)?.otherWorkspace;
      if (code === POLICY_ERRORS.notInPool && otherWorkspace && !adopted) {
        // Known in another project: ask the owner on a card instead of only reporting the error.
        const adoptChatId = typeof session?.chatId === 'string' ? session.chatId.trim() : '';
        if (!adoptChatId) throw err;
        if (!hasClients(adoptChatId)) {
          err.message += ' Open this chat in Cretli and retry to show the registration card, or use "Use in this project too" in Settings → Connection → Devices.';
          throw err;
        }
        const result = await adoptConsentSvc().request({
          chatId: adoptChatId,
          deviceId: target,
          deviceName: target,
          serial: target,
          otherWorkspace,
          workspace: workspaceOf(session),
          toolName,
        });
        // Registered now: run the whole check again (an owner-personal device still needs the access card).
        if (result.outcome === 'adopted') return ensureActive(serial, session, { requireScreenFree, toolName, adopted: true });
        const fail = (errCode, status, message) => { const e = androidError(errCode, status); e.message = message; return e; };
        if (result.outcome === 'pending') throw fail('consent-pending', 409, `Registering ${target} in this project is waiting for user approval on the chat card. Retry after the user answers it.`);
        if (result.outcome === 'limit') throw fail('consent-limit', 429, 'Too many device registration consent cards are pending for this chat.');
        if (result.outcome === 'failed') throw fail(result.code || 'registration-failed', 409, `The user approved, but ${target} could not be registered here: ${result.code || 'registration-failed'}.`);
        throw fail('device-adopt-denied', 403, `Registering ${target} in this project was not allowed: ${result.outcome === 'timeout' ? 'the consent prompt expired' : 'the user denied it'}. Do not retry unless the user asks.`);
      }
      const consentEligible = Boolean(deviceId)
        && (code === POLICY_ERRORS.notReleased || (code === POLICY_ERRORS.inHumanUse && use?.state === 'busy'));
      const rawChatId = typeof session?.chatId === 'string' ? session.chatId.trim() : '';
      if (!consentEligible || !rawChatId) throw err;
      if (!hasClients(rawChatId)) {
        const errObj = /** @type {any} */ (err);
        if (typeof errObj.message === 'string' && !errObj.message.includes('consent card')) {
          errObj.message += ' Open this chat in Cretli and retry to show the device access consent card, or release the device in Devices -> Android.';
        }
        throw err;
      }
      const answer = await accessConsentSvc().request({
        chatId: rawChatId,
        deviceId,
        deviceName: deviceName || target,
        serial: target,
        workspace: workspaceOf(session),
        reason: code,
        foreground: use?.foreground || '',
        toolName,
      });
      if (answer === 'once' || answer === 'session') {
        await checkPolicy();
      } else if (answer === 'pending') {
        const pendingErr = androidError('consent-pending', 409);
        pendingErr.message = `Device access for ${deviceName || target} is waiting for user consent on the chat card. Retry after the user approves it.`;
        throw pendingErr;
      } else if (answer === 'limit') {
        const limitErr = androidError('consent-limit', 429);
        limitErr.message = 'Too many Android device access consent cards are pending for this chat.';
        throw limitErr;
      } else {
        const deniedErr = androidError('device-access-denied', 403);
        const why = answer === 'timeout' ? 'the consent prompt expired' : 'the user denied it';
        deniedErr.message = `Device access for ${deviceName || target} was not allowed: ${why}. Do not retry unless the user asks.`;
        throw deniedErr;
      }
    }
    const active = await service.list();
    if (!active.some((device) => device.serial === target)) throw androidError('device-not-active', 409);
    return target;
  };
  const owner = (session) => `mcp:${chatOf(session)}`;
  const autoRenewMs = () => poolSvc().poolConfig?.().autoLeaseMs ?? (10 * 60 * 1000);
  const track = (target, fn) => (emulatorSvc().trackActivity ? emulatorSvc().trackActivity(target, fn) : fn());
  /** Renews only this caller's own active lease (never shortens a longer explicit lease, never touches a foreign lease). */
  const renewOwnLease = (target, session) => {
    const own = owner(session);
    if (!leaseSvc().holds(target, own)) return;
    const gen = emulatorSvc().getManagedRecord?.(target)?.generation ?? null;
    leaseSvc().renew(target, own, autoRenewMs(), { preserveLonger: true, generation: gen });
  };
  /** Read-only ADB call on an already checked serial (no lease taken; renews own lease if held, leaves foreign leases untouched). */
  const read = (target, args, session) => {
    if (session) renewOwnLease(target, session);
    return track(target, () => leaseSvc().withDeviceSlot(null, () => runner(getAdbPath(), ['-s', target, ...args], { timeout: 15000, maxBuffer: 1024 * 1024 })));
  };
  /** Device-changing ADB call on a checked serial: the caller's lease plus the per-serial slot. */
  const change = (target, args, session, { timeout = 15000, maxBuffer = 1024 * 1024 } = {}) => {
    const gen = emulatorSvc().getManagedRecord?.(target)?.generation ?? null;
    return leaseSvc().withLease(
      target,
      owner(session),
      () => {
        const allocationId = leaseSvc().get(target)?.allocationId;
        return track(target, () => leaseSvc().withDeviceSlot(target, () => {
          // Recheck after the scheduler wait, including same-owner reacquisition.
          leaseSvc().assertStateVerified?.(target, owner(session));
          if (!leaseSvc().holds(target, owner(session), { generation: gen, allocationId })) throw androidError('lease-lost', 409);
          return runner(getAdbPath(), ['-s', target, ...args], { timeout, maxBuffer });
        }));
      },
      { autoRenewMs: autoRenewMs(), rejectIfLost: true, generation: gen },
    );
  };
  const operationTargetFor = async (session, serial) => {
    const chat = session?.chatId ? await getChat(String(session.chatId)) : null;
    const context = (moduleService || createProjectModuleService()).resolveForChat({ chat: chat || undefined });
    if (!context.module) {
      if (context.source !== 'none') throw androidError(context.source === 'ambiguous' ? 'module-selection-required' : 'module-target-unavailable', 409);
      return null;
    }
    const target = snapshotModuleOperationTarget(context, serial, [serial]);
    if (target.ok === false) throw androidError(target.error, 409);
    return target;
  };
  /**
   * Policy check followed by a device-changing call. A package named in the
   * request never counts as "tested" by itself (that would let an agent claim
   * the human's foreground app); only packages this chat launched do.
   */
  const mutate = async (serial, args, session, toolName = '', frozenOperationTarget = undefined, options = {}) => {
    const operationTarget = frozenOperationTarget === undefined ? await operationTargetFor(session, String(serial || '')) : frozenOperationTarget;
    const active = await service.list();
    const selected = selectOperationDevice(active.map((device) => ({ id: device.serial })), String(serial || ''));
    if (!selected.ok) throw androidError(selected.error === 'device-selection-required' ? 'device-selection-required' : 'device-not-active', 409);
    const selectedTarget = operationTarget && !serial ? Object.freeze({ ...operationTarget, deviceId: selected.device.id, deviceIds: Object.freeze([selected.device.id]) }) : operationTarget;
    const target = await ensureActive(selected.device.id, session, { toolName, requireScreenFree: options.requireScreenFree !== false });
    if (selectedTarget && selectedTarget.deviceId !== target) throw androidError('operation-target-mismatch', 409);
    options.beforeChange?.(target);
    return { target, operationTarget: selectedTarget, bytes: await change(target, args, session, options.changeOptions || {}) };
  };
  const tool = (name, readOnly, description, properties, required, fn) => ({ name, readOnly, description: description.startsWith('Canonical name:') ? description : `Cretli Android device tools: ${description}`, inputSchema: schema(properties, required), async handler(args, { session }) {
    return fn(args, session);
  } });
  const serialProp = { serial: { type: 'string' } };
  const publicLease = (lease) => (lease ? { ownerType: lease.ownerType, expiresAt: lease.expiresAt } : null);
  return [
    tool('android_devices', true, 'List emulators and test-pool devices of this workspace that are connected, plus emulator/AVD status. Use android_fleet for profiles, human use and leases.', {}, [], async (_a, session) => {
      const workspace = workspaceOf(session);
      const [found, status] = await Promise.all([service.list(), emulatorSvc().status({ workspace })]);
      const inPool = (serial) => {
        try { const t = fleetSvc().resolve(serial, { workspace }); return t.kind === 'emulator' || (t.kind === 'registered' && t.entry.testPool === true); } catch { return false; }
      };
      const devices = found.filter((device) => inPool(device.serial));
      const visibleStatus = { ...status, running: (status.running || []).filter((item) => EMULATOR_SERIAL.test(String(item.serial))) };
      return mcpToolResult(JSON.stringify({ devices, ...visibleStatus }), { devices, ...visibleStatus });
    }),
    tool('android_fleet', true, 'Read-only fleet view: emulators, registered devices (form factor, facts, testPool, personal, human-release window), current human-use classification of connected pool devices, lease holder type, and offline/tcpip-lost state. Unregistered physical devices are listed but never usable. Pairing and editing stay with the owner (Settings → Connection → Devices); deleting an entry goes through android_fleet_del and a consent card.', {}, [], async (_a, session) => {
      // Emulator rows carry the shared registry's origin (managed / manual / external); only managed ones can be stopped.
      const workspace = workspaceOf(session);
      const [fleetRows, emuStatus] = await Promise.all([fleetSvc().list({ workspace, classifyUse: true }), emulatorSvc().status({ workspace }).catch(() => null)]);
      const origins = new Map((emuStatus?.running || []).map((item) => [item.serial, item.origin]));
      const rows = fleetRows.map((row) => ({ ...row, lease: publicLease(row.lease), ...(row.kind === 'emulator' && origins.has(row.serial) ? { origin: origins.get(row.serial) } : {}) }));
      return mcpToolResult(JSON.stringify({ devices: rows }), { devices: rows });
    }),
    tool('android_connect', false, 'Connect registered test-pool phones over adb, also from a VPN: tries the registered address, then the stored LAN/VPN ones (accepted only for the same hardware). Pass id (registry id from android_fleet) for one device, or nothing for all. Returns per device state, address, via (lan|vpn), stored addresses and TCP ADB port. May switch adb tcpip on unless the owner turned that off for the device; never pairs, and never changes addresses by hand.', { id: { type: 'string', minLength: 1, maxLength: 128 } }, [], async (a, session) => {
      const workspace = workspaceOf(session);
      const rows = await fleetSvc().list({ workspace });
      const pool = new Map(rows.filter((row) => row.device?.testPool === true).map((row) => [row.device.id, row]));
      if (a.id !== undefined && !pool.has(a.id)) throw androidError(rows.some((row) => row.device?.id === a.id) ? 'device-not-in-pool' : 'device-not-found', 404);
      const results = a.id === undefined ? await fleetSvc().reconnect({ workspace }) : [await fleetSvc().connect(a.id, { workspace })];
      const after = new Map((await fleetSvc().list({ workspace })).filter((row) => row.device).map((row) => [row.device.id, row.device]));
      const devices = results.map((result) => ({ ...result, tcpipPort: after.get(result.id)?.adbTcpPort || null, addresses: after.get(result.id)?.adbEndpoints || [] }));
      return mcpToolResult(JSON.stringify({ devices }), { devices });
    }),
    tool('android_fleet_del', false, 'Ask the user to delete one registered Android fleet entry (its registry id from android_fleet, e.g. a stale duplicate). Always raises a consent card in this chat and only deletes after the user approves it; the phone itself is not changed. Refused with device-busy while any lease (also on a USB/mDNS alias of the phone) is held, device-not-found outside this workspace. Needs a chat with an open Cretli UI; do not retry after a denial.', { id: { type: 'string', minLength: 1, maxLength: 128 } }, ['id'], async (a, session) => {
      if (typeof a.id !== 'string' || !a.id.trim() || a.id.length > 128) throw androidError('invalid-input', 400);
      const rawChatId = typeof session?.chatId === 'string' ? session.chatId.trim() : '';
      const workspace = workspaceOf(session);
      // Fail early (not found / busy) without a card; fleet.remove re-checks both at approval time.
      const entry = fleetSvc().inspectRemovable(a.id.trim(), { workspace });
      if (!rawChatId || !hasClients(rawChatId)) {
        const noUi = androidError('consent-unavailable', 409);
        noUi.message = 'Removing a device entry needs the user\'s approval on a consent card. Open this chat in Cretli and retry, or delete the entry in Settings → Connection → Devices.';
        throw noUi;
      }
      const label = entry.name || entry.serial || entry.id;
      const result = await removeConsentSvc().request({
        chatId: rawChatId,
        deviceId: entry.id,
        deviceName: label,
        address: entry.host ? `${entry.host}:${entry.port}` : entry.serial,
        serial: entry.serial,
        workspace,
        toolName: 'android_fleet_del',
      });
      if (result.outcome === 'removed') return mcpToolResult(`Removed device entry ${label}`, { removed: true, id: entry.id });
      const fail = (code, status, message) => { const err = androidError(code, status); err.message = message; return err; };
      if (result.outcome === 'pending') throw fail('consent-pending', 409, `Removing ${label} is waiting for user approval on the chat card. Retry after the user answers it.`);
      if (result.outcome === 'limit') throw fail('consent-limit', 429, 'Too many device removal consent cards are pending for this chat.');
      if (result.outcome === 'failed') throw fail(result.code || 'remove-failed', result.code === 'device-not-found' ? 404 : 409, `The user approved, but ${label} could not be removed: ${result.code || 'remove-failed'}. The entry was kept.`);
      throw fail('device-remove-denied', 403, `Removing ${label} was not allowed: ${result.outcome === 'timeout' ? 'the consent prompt expired' : 'the user denied it'}. Do not retry unless the user asks.`);
    }),
    tool('android_acquire', false, 'Acquire an isolated Android emulator for this project/module under the shared mcp:<chatId> lease (default 10 min, auto-renewed on own active operations; never shortens a longer explicit android_lease). Prefers a running compatible instance of this module, then a free isolated instance, then starts an AVD up to the pool limit; otherwise queues FIFO (default 5 min timeout). Also supports queue_status=true, cancel=true, or pin=true|false with serial.', {
      avd: { type: 'string', minLength: 1, maxLength: 64 },
      module_id: { type: 'string', minLength: 1, maxLength: 64 },
      minutes: { type: 'integer', minimum: 1, maximum: MAX_MCP_LEASE_MINUTES },
      timeout_ms: { type: 'integer', minimum: 100, maximum: 60 * 60 * 1000 },
      clean_profile: { type: 'boolean' },
      wait: { type: 'boolean' },
      request_id: { type: 'string', minLength: 1, maxLength: 128 },
      cancel: { type: 'boolean' },
      queue_status: { type: 'boolean' },
      pin: { type: 'boolean' },
      serial: { type: 'string' },
    }, [], async (a, session) => {
      const workspace = workspaceOf(session);
      const own = owner(session);
      if (a.queue_status === true) {
        const result = poolSvc().getQueueStatus({ owner: own, workspace, requestId: a.request_id || null });
        return mcpToolResult(JSON.stringify(result), result);
      }
      if (a.cancel === true) {
        const result = poolSvc().cancel({ owner: own, requestId: a.request_id || null });
        return mcpToolResult(JSON.stringify(result), result);
      }
      if (typeof a.pin === 'boolean' && a.serial) {
        const target = safeSerial(a.serial);
        const result = emulatorSvc().pin(target, a.pin, { workspace });
        return mcpToolResult(JSON.stringify(result), result);
      }
      const acquired = await poolSvc().acquire({
        owner: own,
        chatId: chatOf(session),
        workspace,
        moduleId: a.module_id ?? session?.moduleId ?? null,
        avd: a.avd ?? null,
        minutes: a.minutes,
        timeoutMs: a.timeout_ms,
        cleanProfile: a.clean_profile === true,
        wait: a.wait,
        requestId: a.request_id,
      });
      if (typeof a.pin === 'boolean' && acquired.origin === 'managed') {
        const pinned = emulatorSvc().pin(acquired.serial, a.pin, { workspace });
        acquired.pinned = pinned.pinned;
      }
      return mcpToolResult(JSON.stringify(acquired), acquired);
    }),
    tool('android_release', false, 'Release this chat\'s current emulator allocation (shared mcp:<chatId> lease). Checks allocation_id and instance generation so a late release never harms a newer lease or reused serial.', {
      serial: { type: 'string' },
      allocation_id: { type: 'string', minLength: 1, maxLength: 128 },
      generation: { type: ['integer', 'null'], minimum: 1 },
      unpin: { type: 'boolean' },
    }, ['allocation_id', 'generation'], async (a, session) => {
      const result = poolSvc().release({
        serial: a.serial ? safeSerial(a.serial) : undefined,
        owner: owner(session),
        chatId: chatOf(session),
        workspace: workspaceOf(session),
        allocationId: a.allocation_id,
        generation: a.generation,
        unpin: a.unpin === true,
      });
      return mcpToolResult(result.released ? 'Allocation released' : `Not released: ${result.reason || 'no-lease'}`, result);
    }),
    tool('android_lease', false, 'Take or renew this chat\'s lease on a device for up to 30 minutes (required before android_install; keeps other agents, runs and live control away; never shortens an existing own lease), or release it with release=true.', { ...serialProp, minutes: { type: 'integer', minimum: 1, maximum: MAX_MCP_LEASE_MINUTES }, release: { type: 'boolean' } }, ['serial'], async (a, session) => {
      const target = safeSerial(a.serial);
      if (a.release === true) {
        const released = leaseSvc().release(target, owner(session));
        if (released && EMULATOR_SERIAL.test(target)) emulatorSvc().noteLeaseReleased?.(target);
        return mcpToolResult(released ? 'Lease released' : 'No lease held', { released });
      }
      const minutes = a.minutes ?? 10;
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_MCP_LEASE_MINUTES) throw androidError('invalid-lease-minutes', 400);
      // Taking an in-memory lease does not touch the screen; interactive tools still check screen state.
      await ensureActive(target, session, { requireScreenFree: false, toolName: 'android_lease' });
      const gen = emulatorSvc().getManagedRecord?.(target)?.generation ?? null;
      if (emulatorSvc().getManagedRecord?.(target)?.closing) throw androidError('device-busy', 409);
      const lease = leaseSvc().acquire(target, owner(session), { ttlMs: minutes * 60 * 1000, preserveLonger: true, generation: gen });
      const value = { serial: target, ownerType: lease.ownerType, expiresAt: lease.expiresAt, allocationId: lease.allocationId, ...(lease.generation !== undefined ? { generation: lease.generation } : {}) };
      return mcpToolResult(JSON.stringify(value), value);
    }),
    tool('android_emu_start', false, 'Canonical name: android_emu_start (formerly android_emulator_start). Cretli Android device tools: start an installed AVD by name.', { avd: { type: 'string' } }, ['avd'], async ({ avd }, session) => {
      const workspace = workspaceOf(session);
      const result = await emulatorSvc().start(avd, workspace ? { project: workspace, moduleId: session?.moduleId || null, poolManaged: true } : undefined);
      return mcpToolResult(JSON.stringify(result), result);
    }),
    tool('android_emu_stop', false, 'Canonical name: android_emu_stop (formerly android_emulator_stop). Cretli Android device tools: stop an emulator serial.', serialProp, ['serial'], async ({ serial }, session) => {
      if (typeof serial !== 'string' || !EMULATOR_SERIAL.test(serial)) throw androidError('invalid-serial', 400);
      const workspace = workspaceOf(session);
      emulatorSvc().assertAccessible?.(serial, { workspace });
      const gen = emulatorSvc().getManagedRecord?.(serial)?.generation ?? null;
      const result = await leaseSvc().withLease(serial, owner(session), () => emulatorSvc().stop(serial, workspace ? { workspace } : undefined), { rejectIfLost: true, generation: gen });
      return mcpToolResult(JSON.stringify(result), result);
    }),
    tool('android_screenshot', true, 'Save a PNG screenshot to a private temporary file and return its path and dimensions. After human Live control ends, inspect a fresh screenshot before continuing; mutations return state-verification-required until this read succeeds.', serialProp, ['serial'], async ({ serial }, session) => {
      const target = await ensureActive(serial, session, { toolName: 'android_screenshot' });
      renewOwnLease(target, session);
      const epoch = leaseSvc().stateEpoch?.(target);
      const startedWithoutHuman = leaseSvc().get(target)?.ownerType !== 'live';
      const bytes = await track(target, () => service.screenshot(target));
      if (startedWithoutHuman) leaseSvc().verifyState?.(target, owner(session), epoch);
      const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20), file = saveAndroidScreenshot(session?.chatId, bytes);
      const value = { path: file, width, height, bytes: bytes.length };
      return mcpToolResult(JSON.stringify(value), value);
    }),
    tool('android_tap', false, 'Tap device pixel coordinates.', { ...serialProp, x: { type: 'integer', minimum: 0 }, y: { type: 'integer', minimum: 0 } }, ['serial', 'x', 'y'], async (args, session) => { if (!Number.isInteger(args.x) || !Number.isInteger(args.y) || args.x < 0 || args.y < 0) throw androidError('invalid-input', 400); await mutate(args.serial, ['shell', 'input', 'tap', String(args.x), String(args.y)], session, 'android_tap'); return mcpToolResult('Tap sent', { ok: true }); }),
    tool('android_swipe', false, 'Swipe between device pixel coordinates.', { ...serialProp, x1: { type: 'integer', minimum: 0 }, y1: { type: 'integer', minimum: 0 }, x2: { type: 'integer', minimum: 0 }, y2: { type: 'integer', minimum: 0 }, duration_ms: { type: 'integer', minimum: 1, maximum: 3000 } }, ['serial', 'x1', 'y1', 'x2', 'y2', 'duration_ms'], async (a, session) => { const vals = [a.x1, a.y1, a.x2, a.y2, a.duration_ms]; if (!vals.every(Number.isInteger) || a.duration_ms < 1 || a.duration_ms > 3000 || vals.slice(0, 4).some((n) => n < 0)) throw androidError('invalid-input', 400); await mutate(a.serial, ['shell', 'input', 'swipe', ...vals.map(String)], session, 'android_swipe'); return mcpToolResult('Swipe sent', { ok: true }); }),
    tool('android_key', false, 'Send an allowed Android key event.', { ...serialProp, code: { type: 'integer' } }, ['serial', 'code'], async (a, session) => { if (!KEYS.has(a.code)) throw androidError('invalid-key', 400); await mutate(a.serial, ['shell', 'input', 'keyevent', String(a.code)], session, 'android_key'); return mcpToolResult('Key sent', { ok: true }); }),
    tool('android_text', false, 'Type printable ASCII text on the device.', { ...serialProp, text: { type: 'string', minLength: 1, maxLength: 512 } }, ['serial', 'text'], async (a, session) => { if (typeof a.text !== 'string' || !a.text.length || a.text.length > 512 || [...a.text].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) > 126)) throw androidError('invalid-text', 400); await mutate(a.serial, ['shell', 'input', 'text', quoteAndroidText(a.text)], session, 'android_text'); return mcpToolResult('Text sent', { ok: true }); }),
    tool('android_install', false, 'Install an APK located inside the calling chat workspace. Requires this chat\'s lease on the device (android_lease) so no other test sees its APK replaced. Background install works even when the screen is busy or locked.', { ...serialProp, apk: { type: 'string' } }, ['serial', 'apk'], async (a, session) => {
      const ctx = resolveCretliToolContext(session);
      const operationTarget = await operationTargetFor(session, a.serial);
      const apk = validateApk(a.apk, operationTarget?.path || ctx.workspaceFolder);
      // `adb install -r` runs in the background via PackageManager without touching or reading the screen.
      const { bytes } = await mutate(a.serial, ['install', '-r', apk], session, 'android_install', operationTarget, {
        requireScreenFree: false,
        beforeChange: (device) => {
          if (leaseSvc().hasLostLease?.(device, owner(session)) && !leaseSvc().holds(device, owner(session))) throw androidError('lease-lost', 409);
          if (!leaseSvc().holds(device, owner(session))) throw androidError('lease-required', 409);
        },
        changeOptions: { timeout: ANDROID_INSTALL_TIMEOUT_MS, maxBuffer: 128 * 1024 },
      });
      return mcpToolResult(bytes.toString('utf8').slice(-4000), { installed: true, apk });
    }),
    tool('android_launch', false, 'Launch an installed app package.', { ...serialProp, package: { type: 'string' } }, ['serial', 'package'], async (a, session) => { const pkg = packageName(a.package); const { target } = await mutate(a.serial, ['shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1'], session, 'android_launch'); remember(session, target, pkg); return mcpToolResult(`Launched ${pkg}`, { package: pkg }); }),
    tool('android_stop_app', false, 'Force-stop an app package.', { ...serialProp, package: { type: 'string' } }, ['serial', 'package'], async (a, session) => { const pkg = packageName(a.package); await mutate(a.serial, ['shell', 'am', 'force-stop', pkg], session, 'android_stop_app'); return mcpToolResult(`Stopped ${pkg}`, { package: pkg }); }),
    tool('android_logcat', true, 'Read recent logcat lines, optionally filtered to an app PID.', { ...serialProp, package: { type: 'string' }, lines: { type: 'integer', minimum: 1, maximum: 500 }, since: { type: 'string', maxLength: 64 } }, ['serial'], async (a, session) => { const lines = a.lines ?? 200; if (!Number.isInteger(lines) || lines < 1 || lines > 500) throw androidError('invalid-lines', 400); let args = ['logcat', '-d']; const pkg = a.package ? packageName(a.package) : null; if (a.since !== undefined && (typeof a.since !== 'string' || a.since.length > 64 || /[^\w:.-]/.test(a.since))) throw androidError('invalid-since', 400); const target = await ensureActive(a.serial, session, { toolName: 'android_logcat' }); if (pkg) { const pid = (await read(target, ['shell', 'pidof', pkg], session)).toString('utf8').trim().split(/\s+/)[0]; if (!/^\d+$/.test(pid)) return mcpToolResult('', { lines: [] }); args.push('--pid', pid); } if (a.since) args.push('-T', a.since); args.push('-t', String(lines)); const out = await read(target, args, session); const text = out.toString('utf8').split(/\r?\n/).slice(-lines).join('\n'); return mcpToolResult(text, { text, lines: text.split(/\r?\n/).filter(Boolean).length }); }),
  ];
}

export const ANDROID_MCP_TOOLS = Object.freeze(createAndroidMcpTools());
