/**
 * Read-only view of the app a chat is testing (`android_read`, `android_find`).
 *
 * A read sends no input, takes and renews no lease and never clears the
 * screenshot requirement that follows human control. It does need the chat's own
 * explicit lease, a binding of the requested package, the unchanged access
 * policy and the bound app's window in front, checked again after the dump.
 * Refs added here are validation only; they grant nothing.
 *
 * With `remember` or `since` a read keeps a sanitized copy for a short time and
 * answers the next one with the differences, or in full when the base is lost.
 */

import crypto from 'node:crypto';
import { androidError, resolveAndroidAdbPath, runAdb } from './adb.js';
import { checkGuiPackageAccess } from './gui-binding.js';
import { buildGuiItems, diffElements, findItems, limitItems, redactor, textLine } from './gui-view.js';
import { inspectWindows } from './gui-window.js';
import { dumpHierarchy, parseUiTree } from './test-flow.js';
import { GUI_SCHEMA_VERSION } from '../gui-use/contract.js';
import { guiError } from '../gui-use/errors.js';
import { accessRevision } from '../gui-use/access-revision.js';
import { createGuiRefRegistry, DEFAULT_MAX_REFS } from '../gui-use/refs.js';
import { createGuiViewCache } from '../gui-use/view-cache.js';
import { diffViews, publicChanges, shownIndexes, viewEntries } from '../gui-use/view-diff.js';

export const READ_TIMEOUT = Object.freeze({ min: 1000, max: 30_000, default: 15_000 });
export const READ_NODES = Object.freeze({ min: 1, max: 1000, default: 200 });
export const READ_CHARS = Object.freeze({ min: 100, max: 50_000, default: 8000 });
export const FIND_LIMIT = Object.freeze({ min: 1, max: 50, default: 10 });
export const READ_MODES = Object.freeze(['text', 'wireframe']);

let sharedRefs = null;
/** Process-wide refs, resolved later by the ref actions. */
export function getAndroidGuiRefRegistry() {
  if (!sharedRefs) sharedRefs = createGuiRefRegistry();
  return sharedRefs;
}

let sharedViews = null;
/** Process-wide comparison bases of `android_read`. */
export function getAndroidGuiViewCache() {
  if (!sharedViews) sharedViews = createGuiViewCache();
  return sharedViews;
}

export const bounded = (value, range, name) => {
  if (value === undefined) return range.default;
  if (!Number.isInteger(value) || value < range.min || value > range.max) throw androidError(`invalid-${name}`, 400);
  return value;
};

/** Rejects as soon as the signal aborts, even when `promise` never settles. */
function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** Identity of an item for ref publication: a ref to one of several look-alikes never resolves. */
export const TWIN_SUFFIX = '|twin';
export const publishedKey = (item) => (item.twin ? `${item.key}${TWIN_SUFFIX}` : item.key);

/** Tree position of each published ref, per registry and bounded like it. */
const refPlaces = new WeakMap();
export const placeOfRef = (registry, ref) => refPlaces.get(registry)?.get(ref);
function rememberPlaces(registry, elements, items) {
  const places = refPlaces.get(registry) || new Map();
  refPlaces.set(registry, places);
  elements.forEach((element, index) => places.set(element.id, items[index].where));
  while (places.size > DEFAULT_MAX_REFS) places.delete(places.keys().next().value);
}

/** The view id changes with the window and the rotation. */
export const viewIdOf = ({ windowId, rotation }) => `view_${crypto.createHash('sha256').update(`${windowId}|${rotation}`).digest('base64url').slice(0, 22)}`;

/** Ref scope of one chat, device instance, app, window and view. */
export const refScope = (request, view) => ({
  chatId: request.chatId, workspace: request.workspace, context: request.package,
  target: { platform: 'android', id: request.serial, generation: view.generation }, windowId: view.windowId, viewId: viewIdOf(view),
});

/**
 * One guarded pass over a device, shared by the reads and the ref actions.
 * `run` holds the per-serial slot, so nothing else of this server touches the
 * device between a capture and the input that depends on it.
 *
 * `pin` carries the lease allocation, instance generation and Live epoch of an
 * earlier pass of the same call; any difference ends the call (`terminal`).
 *
 * @param {{ bindings: () => any, policy: () => any, leases: () => any, emulator: () => any,
 *   runner?: typeof runAdb, getAdbPath?: () => string, track?: (serial: string, fn: () => any) => any }} services
 */
export function createAndroidGuiSession({ bindings, policy, leases, emulator, runner = runAdb, getAdbPath = resolveAndroidAdbPath, track = (_serial, fn) => fn() }) {
  /**
   * @param {{ serial: string, package: string, workspace?: string, chatId: string, owner: string,
   *   timeoutMs: number, signal?: AbortSignal | null, mutation?: boolean, pin?: any, recheck?: boolean }} request
   * `recheck` proves the state once more after the slot, for a result published by the caller.
   * @param {(io: any) => Promise<any>} body
   */
  async function run({ serial, package: pkg, workspace, chatId, owner, timeoutMs, signal = null, mutation = false, pin = null, recheck = false }, body) {
    const manager = leases();
    const held = manager.get(serial);
    const terminal = (error) => (pin ? Object.assign(error, { terminal: true }) : error);
    if (held && held.owner !== owner) throw terminal(Object.assign(androidError('device-busy', 409), { ownerType: held.ownerType }));
    if (!held && manager.hasLostLease(serial, owner)) throw terminal(androidError('lease-lost', 409));
    if (!manager.holdsExplicit(serial, owner)) throw terminal(androidError(pin ? 'lease-lost' : 'lease-required', 409));
    const record = emulator().getManagedRecord?.(serial);
    if (record?.closing) throw terminal(androidError('device-busy', 409));
    const { generation, allocationId, epoch } = pin || { generation: record?.generation ?? null, allocationId: held.allocationId, epoch: manager.stateEpoch(serial) };
    const access = { workspace, chatId, serial, generation };
    /** Synchronous re-proof of everything that can change while ADB runs. */
    const assertUnchanged = () => {
      const now = emulator().getManagedRecord?.(serial);
      if (now?.closing || (now?.generation ?? null) !== generation) throw terminal(guiError('stale-generation'));
      if (manager.stateEpoch(serial) !== epoch) throw terminal(guiError('stale-view', { detail: 'a person controlled the device during the call' }));
      if (!manager.holdsExplicit(serial, owner) || !manager.holds(serial, owner, { allocationId, generation })) throw terminal(androidError('lease-lost', 409));
      if (bindings().get(access)?.package !== pkg) throw terminal(guiError('access-denied', { detail: 'the requested package is not bound to this chat and device' }));
      // After human control a change needs a fresh screenshot; a read never lifts that.
      if (mutation) manager.assertStateVerified(serial, owner);
    };
    // A package argument alone grants nothing, so this is decided before any ADB work.
    assertUnchanged();

    const controller = new AbortController();
    const abort = controller.signal;
    const onCancel = () => controller.abort(androidError('adb-cancelled', 409));
    if (signal?.aborted) onCancel();
    else signal?.addEventListener('abort', onCancel, { once: true });
    const deadline = Date.now() + timeoutMs;
    const timer = setTimeout(() => controller.abort(guiError('timeout')), timeoutMs);
    const throwIfAborted = () => { if (abort.aborted) throw abort.reason; };
    const adb = (args, options = {}) => {
      throwIfAborted();
      const timeout = Math.max(1, Math.min(options.timeout ?? 15_000, deadline - Date.now()));
      return abortable(runner(getAdbPath(), ['-s', serial, ...args], { maxBuffer: 8 * 1024 * 1024, ...options, timeout, signal: abort }), abort);
    };
    const sleep = (ms) => abortable(new Promise((resolve) => setTimeout(resolve, ms)), abort);
    const checkAccess = async () => {
      throwIfAborted();
      try {
        await abortable(checkGuiPackageAccess({ bindings: bindings(), policy: policy() }, access), abort);
      } catch (error) {
        throw abort.aborted ? abort.reason : terminal(/** @type {any} */ (error));
      }
      assertUnchanged();
    };
    const window = async () => inspectWindows((await adb(['shell', 'dumpsys', 'window'])).toString('utf8'), pkg);
    /** The sanitized view, proven to belong to the same window before and after the dump. */
    const capture = async () => {
      const before = await window();
      // Raw XML and the raw tree live only inside this expression.
      const { rotation, ...items } = await (async () => {
        const tree = parseUiTree(await dumpHierarchy(/** @type {any} */ ({
          execOut: (args, options) => adb(['exec-out', ...args], options),
          sleep,
          throwIfAborted,
        })));
        return { rotation: tree.rotation, ...buildGuiItems(tree, { package: pkg }) };
      })();
      await checkAccess();
      // The window proof comes last, closest to whatever the caller does next.
      const after = await window();
      if (after.id !== before.id) throw guiError('stale-view', { detail: 'the window changed during the read' });
      throwIfAborted();
      assertUnchanged();
      // `stamp` changes with a new lease allocation, human Live control, a republished
      // package binding and any stored change of access, also one that was undone.
      return { ...items, windowId: after.id, imeTop: after.imeTop, rotation, generation: generation ?? 0, stamp: `${allocationId}:${epoch}:${bindings().revision(access)}:${accessRevision()}` };
    };
    /** Sends one `input` command; everything is re-proven synchronously right before it. */
    const input = (args) => {
      throwIfAborted();
      assertUnchanged();
      return adb(['shell', 'input', ...args], { maxBuffer: 64 * 1024 });
    };
    try {
      await checkAccess();
      const result = await manager.withDeviceSlot(serial, () => track(serial, async () => {
        await checkAccess();
        return body({ capture, input, sleep, pin: { generation, allocationId, epoch } });
      }), { signal: abort });
      if (recheck) {
        throwIfAborted();
        assertUnchanged();
      }
      return result;
    } catch (error) {
      // Whatever ADB reported for a killed process, the caller sees why it was killed.
      if (!abort.aborted) throw error;
      // An action that already sent input stays marked, so it is never reported as a plain refusal.
      throw /** @type {any} */ (error)?.dispatched ? Object.assign(abort.reason, { dispatched: true }) : abort.reason;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onCancel);
    }
  }
  return run;
}

/**
 * @param {Parameters<typeof createAndroidGuiSession>[0] & { refs?: () => any, views?: () => any }} services
 */
export function createAndroidGuiReader({ refs = getAndroidGuiRefRegistry, views = getAndroidGuiViewCache, ...services }) {
  const session = createAndroidGuiSession(services);
  const capture = (request) => session({ ...request, recheck: true }, (io) => io.capture());

  /** Builds the contract snapshot and swaps item ids for opaque refs, synchronously after capture. */
  function publish(request, view, items, { truncated, withBounds, text = undefined }) {
    const target = { platform: 'android', id: request.serial, generation: view.generation };
    const viewId = viewIdOf(view);
    const partial = view.partial || truncated;
    const snapshot = {
      schemaVersion: GUI_SCHEMA_VERSION,
      target,
      window: { id: view.windowId },
      view: { id: viewId, target: target.id, window: view.windowId, partial },
      elements: items.map(({ id, parentId, role, label, state, actions, bounds }) => ({
        id, role, label, state, actions,
        ...(parentId !== undefined ? { parentId } : {}),
        ...(withBounds ? { bounds } : {}),
      })),
      capabilities: { read: true, elements: true, click: true, fill: true, bounds: withBounds, relations: true, multiWindow: false },
      truncated,
      ...(text !== undefined ? { text } : {}),
    };
    const registry = refs();
    const published = registry.publish(refScope(request, view), snapshot, new Map(items.map((item) => [item.id, publishedKey(item)])));
    rememberPlaces(registry, published.elements, items);
    return published;
  }

  /** Default-limited full view. */
  function publishAll(request, view, items = view.items, { withBounds = false } = {}) {
    const cut = limitItems(items, { maxNodes: READ_NODES.default, maxChars: READ_CHARS.default });
    return publish(request, view, cut.items, { truncated: cut.truncated, withBounds });
  }

  /**
   * Changes between `base` and the items of `view`. Only added and changed
   * elements get refs; with none, the earlier refs stay as they are.
   */
  function publishChanges(request, view, base, items = view.items) {
    const diff = diffViews(base, viewEntries(diffElements(items)));
    const indexes = shownIndexes(diff);
    const refs = new Map();
    if (indexes.length) {
      const subset = indexes.map((index) => { const { parentId, ...item } = items[index]; return item; });
      publish(request, view, subset, { truncated: true, withBounds: false }).elements
        .forEach((element, at) => refs.set(indexes[at], element.id));
    }
    return publicChanges(diff, (index) => refs.get(index));
  }

  return {
    publish,
    publishAll,
    publishChanges,
    /** @param {any} input */
    async read({ mode = 'text', maxNodes, maxChars, timeoutMs, since, remember, ...request }) {
      if (!READ_MODES.includes(mode)) throw androidError('invalid-mode', 400);
      if (since !== undefined && (typeof since !== 'string' || !since || since.length > 64)) throw androidError('invalid-since', 400);
      const limits = { maxNodes: bounded(maxNodes, READ_NODES, 'max-nodes'), maxChars: bounded(maxChars, READ_CHARS, 'max-chars') };
      let view;
      try {
        view = await capture({ ...request, timeoutMs: bounded(timeoutMs, READ_TIMEOUT, 'timeout') });
      } catch (error) {
        // Lost access or another window: what was remembered is not handed out again.
        views().invalidate({ chatId: request.chatId, workspace: request.workspace, targetId: request.serial });
        throw error;
      }
      let baseline = '', fullRead = '';
      if (since !== undefined || remember === true) {
        const scope = {
          chatId: request.chatId, workspace: request.workspace, platform: 'android', targetId: request.serial,
          context: request.package, generation: view.generation, windowId: viewIdOf(view), stamp: view.stamp,
        };
        const base = since === undefined ? null : views().get(since, scope);
        baseline = views().put(scope, { elements: diffElements(view.items), partial: view.partial });
        if (base) {
          if (base.ok && !base.partial && !view.partial) {
            // Values typed since the base was kept are removed from it too.
            const previous = viewEntries(base.entries, redactor(view.hidden));
            const changes = publishChanges(request, view, previous);
            return { schemaVersion: GUI_SCHEMA_VERSION, ...(baseline ? { baseline } : {}), changes };
          }
          fullRead = base.ok === false ? base.reason : 'partial';
        }
      }
      const cut = limitItems(view.items, limits);
      let truncated = cut.truncated, text;
      if (mode === 'text') {
        const full = cut.items.filter((item) => item.label).map(textLine).join('\n');
        text = full.slice(0, limits.maxChars);
        if (full.length > text.length) truncated = true;
      }
      const snapshot = publish(request, view, cut.items, { truncated, withBounds: mode === 'wireframe', text });
      return { ...snapshot, ...(baseline ? { baseline } : {}), ...(fullRead ? { fullRead } : {}) };
    },
    /** @param {any} input */
    async find({ query, limit, timeoutMs, ...request }) {
      if (typeof query !== 'string' || !query.trim() || query.length > 200) throw androidError('invalid-query', 400);
      const max = bounded(limit, FIND_LIMIT, 'limit');
      const view = await capture({ ...request, timeoutMs: bounded(timeoutMs, READ_TIMEOUT, 'timeout') });
      const found = findItems(view.items, query, max);
      const snapshot = publish(request, view, found.items, { truncated: found.truncated, withBounds: true });
      const refById = new Map(found.items.map((item, index) => [item.id, snapshot.elements[index].id]));
      return { ...snapshot, matches: found.matches.map((id) => refById.get(id)) };
    },
  };
}
