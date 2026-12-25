/**
 * Fictional adapters for the GUI Use conformance suite: a web page with
 * navigation, a mobile app with duplicate labels and a desktop window left of
 * the primary monitor at scale 2. They are simulations without DOM, ADB or OS
 * calls. The system specific simulations live in `desktop-sims.mjs`.
 *
 * Adapter shape: `read()` returns `{ scope, snapshot, keys }`, where `keys` maps
 * element ids to native identities; `candidates()` returns the current elements
 * for revalidation; `navigate()` changes the view.
 */

import { DESKTOP_SIMULATIONS } from './desktop-sims.mjs';

const ALL = { read: true, elements: true, click: true, fill: true, bounds: true, relations: true, multiWindow: false };

const element = (id, role, label, extra = {}) => ({ id, role, label, state: { enabled: true }, actions: ['click'], ...extra });

function createAdapter({ platform, targetId, context, windowId, capabilities, pages, nativeKeys }) {
  let page = 0;
  let serial = 1;
  let generation = 1;
  const elements = () => structuredClone(pages[page]);
  const keysOf = (list) => new Map(nativeKeys ? list.map((entry) => [entry.id, `${page}:${entry.id}`]) : []);
  return {
    platform,
    capabilities,
    read({ chatId = 'chat-a', workspace = '/fictional/project' } = {}) {
      const list = elements();
      const viewId = `view-${serial}`;
      const target = { platform, id: targetId, generation };
      return {
        scope: { chatId, workspace, context: `${context}#${page}`, target: { ...target }, windowId, viewId },
        snapshot: {
          schemaVersion: 1,
          target,
          window: { id: windowId },
          view: { id: viewId, target: targetId, window: windowId, partial: false },
          elements: list,
          capabilities: { ...capabilities },
          truncated: false,
        },
        keys: keysOf(list),
      };
    },
    candidates() {
      const list = elements();
      const keys = keysOf(list);
      return list.map((entry) => ({ ...entry, key: keys.get(entry.id) }));
    },
    navigate() { page = (page + 1) % pages.length; serial += 1; },
    restart() { generation += 1; serial += 1; },
  };
}

export const createWebAdapter = () => createAdapter({
  platform: 'chrome',
  targetId: 'tab-7',
  context: 'document-fictional',
  windowId: 'frame-0',
  capabilities: ALL,
  nativeKeys: true,
  pages: [
    [element('nav', 'navigation', 'Main', { actions: [] }), element('list', 'link', 'List', { parentId: 'nav' }), element('saves', 'link', 'Saves', { parentId: 'nav' }),
      element('note', 'textbox', 'Note', { actions: ['click', 'fill'], state: { enabled: true, editable: true } })],
    [element('title', 'heading', 'Detail REC-007', { actions: [] }), element('back', 'link', 'List')],
  ],
});

export const createMobileAdapter = () => createAdapter({
  platform: 'android',
  targetId: 'emulator-fictional',
  context: 'com.cretli.guifixture',
  windowId: 'main',
  capabilities: ALL,
  // No stable native identity: duplicates cannot be told apart.
  nativeKeys: false,
  pages: [
    [element('a', 'button', 'Archive'), element('b', 'button', 'Archive'),
      element('save', 'button', 'Save', { bounds: { x: 0, y: 100, width: 320, height: 48, unit: 'dp', coordinateSpace: 'window' } }),
      element('off', 'button', 'Sync', { state: { enabled: false } })],
    [element('save', 'button', 'Save')],
  ],
});

export const createDesktopAdapter = () => createAdapter({
  platform: 'windows',
  targetId: 'session-1',
  context: 'fictional.exe',
  windowId: 'hwnd-42',
  capabilities: { ...ALL, fill: false, relations: false, multiWindow: true },
  nativeKeys: true,
  pages: [
    [element('ok', 'button', 'OK', { bounds: { x: -1920, y: -40, width: 200, height: 60, unit: 'px', coordinateSpace: 'screen', scale: 2 } })],
    [element('cancel', 'button', 'Cancel')],
  ],
});

export const ADAPTERS = Object.freeze({ web: createWebAdapter, mobile: createMobileAdapter, desktop: createDesktopAdapter, ...DESKTOP_SIMULATIONS });
