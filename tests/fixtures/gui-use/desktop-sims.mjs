/**
 * Simulations of Windows UI Automation, macOS Accessibility and Linux AT-SPI on
 * top of the adapter template. Node shapes only imitate the property names of
 * those APIs; no operating system is called and nothing here shows that a real
 * system behaves like this.
 *
 * Every simulation has the same fictitious session: an editor window on the
 * primary monitor, a tool window on a monitor left of and above it, and a window
 * the system protects. The extra members drive the session from a test.
 */

import { createAdapterTemplate } from '../../../lib/gui-use/adapter-template.js';

const CAPABILITIES = { read: true, elements: true, click: true, fill: true, bounds: true, relations: true, multiWindow: true };
export const SECRET = 'fictional-password';

/** Shared fake session: windows, focus, permission and availability. */
function createFakeSystem(pages) {
  let generation = 1;
  let permission = true;
  let available = true;
  let page = 0;
  let revision = 1;
  let focused = 'editor';
  const open = new Set(['editor', 'tools', 'protected']);
  const backend = {
    session: () => (!available ? { state: 'unavailable', generation, retryAfterMs: 1000 }
      : { state: permission ? 'ready' : 'denied', generation }),
    windows: () => ['editor', 'tools', 'protected'].filter((id) => open.has(id)).map((id) => ({
      id, context: `fictional-app:${id}`, revision: id === 'editor' ? revision : 1, protected: id === 'protected',
    })),
    nodes: (windowId) => structuredClone(windowId === 'editor' ? pages.editor[page] : pages.tools).map((node) => ({
      ...node, hasFocus: windowId === focused && node.focusTarget === true,
    })),
  };
  const controls = {
    focus: (windowId) => { focused = windowId; },
    closeWindow: (windowId) => { open.delete(windowId); },
    navigate: () => { page = (page + 1) % pages.editor.length; revision += 1; },
    restart: () => { generation += 1; },
    // Losing and regaining access both move the generation.
    revoke: () => { permission = false; generation += 1; },
    grant: () => { permission = true; generation += 1; },
    suspend: () => { available = false; generation += 1; },
    resume: () => { available = true; generation += 1; },
  };
  return { backend, controls };
}

function createSimulation({ platform, pages, toElement }) {
  const system = createFakeSystem(pages);
  const adapter = createAdapterTemplate({ platform, targetId: 'session-fictional', capabilities: CAPABILITIES, backend: system.backend, toElement });
  return { ...adapter, ...system.controls };
}

const actions = (click, fill) => [...(click ? ['click'] : []), ...(fill ? ['fill'] : [])];

// --- Windows UI Automation: physical pixels of the virtual screen, DPI per monitor. ---

const UIA_ROLES = { Pane: 'group', Button: 'button', Edit: 'textbox' };
const uia = (RuntimeId, ControlType, Name, rect, dpi, extra = {}) => ({
  RuntimeId, ControlType, Name, BoundingRectangle: rect, Dpi: dpi, IsEnabled: true, IsOffscreen: false, Patterns: [], ...extra,
});

function fromUia(node) {
  const [x, y, width, height] = node.BoundingRectangle;
  const editable = node.Patterns.includes('Value');
  return {
    key: node.RuntimeId,
    parentKey: node.ParentRuntimeId,
    element: {
      role: UIA_ROLES[node.ControlType] || 'unknown',
      // Never ValuePattern.Value.
      label: node.Name,
      state: {
        enabled: node.IsEnabled,
        visible: !node.IsOffscreen,
        focused: node.hasFocus,
        ...(editable ? { editable: true } : {}),
        ...(node.IsPassword ? { password: true } : {}),
      },
      actions: actions(node.Patterns.includes('Invoke') || editable, editable),
      bounds: { x, y, width, height, unit: 'px', coordinateSpace: 'screen', scale: node.Dpi / 96 },
    },
  };
}

export const createUiaSimulation = () => createSimulation({
  platform: 'windows',
  toElement: fromUia,
  pages: {
    editor: [
      [
        uia('42.1', 'Pane', 'Form', [100, 100, 800, 600], 144),
        uia('42.2', 'Button', 'Save', [120, 620, 150, 48], 144, { ParentRuntimeId: '42.1', Patterns: ['Invoke'], focusTarget: true }),
        uia('42.3', 'Edit', 'Password', [120, 200, 300, 48], 144, { ParentRuntimeId: '42.1', Patterns: ['Value'], IsPassword: true, Value: SECRET }),
        uia('42.4', 'Button', 'Sync', [300, 620, 150, 48], 144, { ParentRuntimeId: '42.1', Patterns: ['Invoke'], IsEnabled: false }),
      ],
      [uia('43.1', 'Button', 'Close', [120, 620, 150, 48], 144, { Patterns: ['Invoke'] })],
    ],
    tools: [uia('50.1', 'Button', 'Pin', [-2560, -200, 100, 32], 96, { Patterns: ['Invoke'], focusTarget: true })],
  },
});

// --- macOS Accessibility: global points from the primary display's top left, backing scale per display. ---

const AX_ROLES = { AXGroup: 'group', AXButton: 'button', AXTextField: 'textbox' };
const ax = (handle, AXRole, AXTitle, AXPosition, AXSize, backingScaleFactor, extra = {}) => ({
  handle, AXRole, AXTitle, AXPosition, AXSize, backingScaleFactor, AXEnabled: true, AXActions: [], ...extra,
});

function fromAx(node) {
  const password = node.AXSubrole === 'AXSecureTextField';
  const editable = node.AXValueSettable === true;
  return {
    key: node.handle,
    parentKey: node.AXParent,
    element: {
      role: AX_ROLES[node.AXRole] || 'unknown',
      // Title or description, never AXValue.
      label: node.AXTitle || node.AXDescription || '',
      state: {
        enabled: node.AXEnabled,
        visible: true,
        focused: node.hasFocus,
        ...(editable ? { editable: true } : {}),
        ...(password ? { password: true } : {}),
      },
      actions: actions(node.AXActions.includes('AXPress') || editable, editable),
      bounds: {
        x: node.AXPosition.x, y: node.AXPosition.y, width: node.AXSize.width, height: node.AXSize.height,
        unit: 'pt', coordinateSpace: 'screen', scale: node.backingScaleFactor,
      },
    },
  };
}

export const createAxSimulation = () => createSimulation({
  platform: 'macos',
  toElement: fromAx,
  pages: {
    editor: [
      [
        ax('ax-1', 'AXGroup', 'Form', { x: 50, y: 60 }, { width: 500, height: 400 }, 2),
        ax('ax-2', 'AXButton', 'Save', { x: 60, y: 420 }, { width: 80, height: 28 }, 2, { AXParent: 'ax-1', AXActions: ['AXPress'], focusTarget: true }),
        ax('ax-3', 'AXTextField', '', { x: 60, y: 120 }, { width: 200, height: 28 }, 2, {
          AXParent: 'ax-1', AXDescription: 'Password', AXSubrole: 'AXSecureTextField', AXValueSettable: true, AXValue: SECRET,
        }),
        ax('ax-4', 'AXButton', 'Sync', { x: 160, y: 420 }, { width: 80, height: 28 }, 2, { AXParent: 'ax-1', AXActions: ['AXPress'], AXEnabled: false }),
      ],
      [ax('ax-9', 'AXButton', 'Close', { x: 60, y: 420 }, { width: 80, height: 28 }, 2, { AXActions: ['AXPress'] })],
    ],
    tools: [ax('ax-20', 'AXButton', 'Pin', { x: -1920, y: -180 }, { width: 60, height: 22 }, 1, { AXActions: ['AXPress'], focusTarget: true })],
  },
});

// --- Linux AT-SPI: screen extents on X11, only window-relative extents on Wayland. ---

const ATSPI_ROLES = { panel: 'group', 'push button': 'button', text: 'textbox', 'password text': 'textbox' };
const atspi = (path, role, name, extents, scale, extra = {}) => ({
  path, role, name, extents, scale, states: ['enabled', 'sensitive', 'showing', 'visible'], interfaces: [], ...extra,
});

const fromAtspi = (displayServer) => (node) => {
  const editable = node.interfaces.includes('EditableText');
  const [x, y, width, height] = node.extents[displayServer === 'x11' ? 'screen' : 'window'];
  return {
    key: node.path,
    parentKey: node.parent,
    element: {
      role: ATSPI_ROLES[node.role] || 'unknown',
      // Accessible name, never the Text or Value interface.
      label: node.name,
      state: {
        enabled: node.states.includes('enabled') && node.states.includes('sensitive'),
        visible: node.states.includes('showing'),
        focused: node.hasFocus,
        ...(editable ? { editable: true } : {}),
        ...(node.role === 'password text' ? { password: true } : {}),
      },
      actions: actions(node.interfaces.includes('Action') || editable, editable),
      bounds: {
        x, y, width, height, unit: 'px', coordinateSpace: displayServer === 'x11' ? 'screen' : 'window', scale: node.scale,
      },
    },
  };
};

const at = (screen, window) => ({ screen, window });

/** @param {{ displayServer?: 'x11'|'wayland' }} [options] */
export const createAtspiSimulation = ({ displayServer = 'x11' } = {}) => createSimulation({
  platform: 'linux',
  toElement: fromAtspi(displayServer),
  pages: {
    editor: [
      [
        atspi('/a11y/1', 'panel', 'Form', at([10, 30, 640, 480], [0, 0, 640, 480]), 2),
        atspi('/a11y/2', 'push button', 'Save', at([20, 460, 90, 32], [10, 430, 90, 32]), 2, {
          parent: '/a11y/1', interfaces: ['Action'], focusTarget: true,
        }),
        atspi('/a11y/3', 'password text', 'Password', at([20, 90, 220, 32], [10, 60, 220, 32]), 2, {
          parent: '/a11y/1', interfaces: ['EditableText'], text: SECRET,
        }),
        atspi('/a11y/4', 'push button', 'Sync', at([120, 460, 90, 32], [110, 430, 90, 32]), 2, {
          parent: '/a11y/1', interfaces: ['Action'], states: ['showing', 'visible'],
        }),
      ],
      [atspi('/a11y/9', 'push button', 'Close', at([20, 460, 90, 32], [10, 430, 90, 32]), 2, { interfaces: ['Action'] })],
    ],
    tools: [atspi('/a11y/20', 'push button', 'Pin', at([-1280, -64, 64, 24], [4, 4, 64, 24]), 1, { interfaces: ['Action'], focusTarget: true })],
  },
});

export const DESKTOP_SIMULATIONS = Object.freeze({
  'windows-uia': createUiaSimulation,
  'macos-ax': createAxSimulation,
  'linux-atspi': createAtspiSimulation,
});
