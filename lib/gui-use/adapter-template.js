/**
 * Template for a GUI Use adapter of a windowed system (docs/gui-use-desktop.md).
 *
 * It only reads: there is no input dispatch and no native API here. A platform
 * supplies a `backend` (its session and window trees) and `toElement` (native
 * node to contract element). The template owns the rules every adapter has to
 * follow, so a platform cannot forget them.
 *
 * Backend:
 *   session(): { state: 'ready'|'denied'|'unavailable', generation, retryAfterMs? }
 *     `generation` must grow on every restart of the session and every change of
 *     the permission, also when both happen between two calls.
 *   windows(): [{ id, context, revision, protected? }]; the first is the default.
 *     `revision` changes when the content of the window is replaced.
 *   nodes(windowId): native nodes in document order, parents before children.
 *
 * `toElement(node, window)` returns `{ key, parentKey?, element }`, where
 * `element` has no id or parentId, or null to skip the node. `key` is the native
 * identity; it stays on the server and is never published.
 */

import { guiError } from './errors.js';
import { GUI_LIMITS, GUI_SCHEMA_VERSION, validateSnapshot } from './contract.js';

/**
 * @typedef {{ state: 'ready'|'denied'|'unavailable', generation: number, retryAfterMs?: number }} NativeSession
 * @typedef {{ id: string, context: string, revision: number, protected?: boolean }} NativeWindow
 * @typedef {{ session: () => NativeSession, windows: () => NativeWindow[], nodes: (windowId: string) => any[] }} NativeBackend
 */

/**
 * @param {{ platform: string, targetId: string, capabilities: Record<string, boolean>, backend: NativeBackend,
 *   toElement: (node: any, window: NativeWindow) => { key: string, parentKey?: string, element: any } | null }} options
 */
export function createAdapterTemplate({ platform, targetId, capabilities, backend, toElement }) {
  function readySession() {
    const session = backend.session();
    if (session.state === 'denied') throw guiError('access-denied');
    if (session.state !== 'ready') throw guiError('target-unavailable', { retryAfterMs: session.retryAfterMs });
    return session;
  }

  function findWindow(windowId) {
    const windows = backend.windows();
    const window = windowId === undefined ? windows[0] : windows.find((entry) => entry.id === windowId);
    if (!window) throw guiError('stale-view', { detail: 'the window is gone' });
    if (window.protected) throw guiError('unsupported-window', { detail: 'the system protects this window' });
    return window;
  }

  /** Reads one window and re-checks access, so nothing read across a change is returned. */
  function collect(windowId) {
    const before = readySession();
    const window = findWindow(windowId);
    const mapped = [];
    let truncated = false;
    const parents = new Map();
    for (const node of backend.nodes(window.id)) {
      const item = toElement(node, window);
      // A skipped node passes its children to its own parent.
      if (!item) continue;
      if (mapped.length === GUI_LIMITS.elements) {
        truncated = true;
        break;
      }
      parents.set(item.key, `e${mapped.length}`);
      mapped.push(item);
    }
    const after = readySession();
    if (after.generation !== before.generation) throw guiError('stale-generation');
    const current = findWindow(window.id);
    if (current.revision !== window.revision) throw guiError('stale-view');

    const elements = mapped.map(({ parentKey, element }, index) => {
      const { bounds, ...rest } = element;
      const parentId = parents.get(parentKey);
      return {
        ...rest,
        id: `e${index}`,
        label: element.label.slice(0, GUI_LIMITS.label),
        actions: element.actions.filter((action) => capabilities[action]),
        ...(bounds && capabilities.bounds ? { bounds } : {}),
        ...(parentId && capabilities.relations ? { parentId } : {}),
      };
    });
    const keys = new Map(mapped.map((item, index) => [`e${index}`, item.key]));
    return { session: before, window, elements, keys, truncated };
  }

  return {
    platform,
    capabilities,

    /**
     * Windows of the session. Not part of the wire contract: a snapshot always
     * describes exactly one of them.
     */
    windows() {
      readySession();
      return backend.windows().map(({ id }) => id);
    },

    /** `scope` is what `createGuiRefRegistry` expects; build it from a fresh read. */
    read({ chatId = 'chat-a', workspace = '/fictional/project', windowId = undefined } = {}) {
      const { session, window, elements, keys, truncated } = collect(windowId);
      const target = { platform, id: targetId, generation: session.generation };
      const viewId = `${window.id}:${window.revision}`;
      const snapshot = {
        schemaVersion: GUI_SCHEMA_VERSION,
        target,
        window: { id: window.id },
        view: { id: viewId, target: targetId, window: window.id, partial: truncated },
        elements,
        capabilities: { ...capabilities },
        truncated,
      };
      validateSnapshot(snapshot);
      return {
        scope: { chatId, workspace, context: window.context, target: { ...target }, windowId: window.id, viewId },
        snapshot,
        keys,
      };
    },

    /** Current elements with their native identity, for revalidating a ref. */
    candidates({ windowId = undefined } = {}) {
      const { elements, keys } = collect(windowId);
      return elements.map((element) => ({ ...element, key: keys.get(element.id) }));
    },
  };
}
