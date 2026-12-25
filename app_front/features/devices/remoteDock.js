import { LitElement, html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import { DOCK_MARGIN } from './desktopPanelConstants.js';

/**
 * Shared shell of every remote screen (Desktop tab, Android tab and their chat cards): full screen,
 * floating bar, zoom and pointer handling. Each device owns its session and input permissions.
 * Rendered in light DOM so that all of them use the styles of desktop-panel.scss.
 */
export class RemoteDockHost extends LitElement {
  /** @type {import('lit').PropertyDeclarations} */
  static properties = {
    dockPos: { state: true }, dockCollapsed: { state: true }, dockDragging: { state: true },
    toolsOpen: { state: true }, keyboard: { state: true },
    isFullscreen: { state: true }, filled: { state: true }, pageScroll: { state: true },
  };

  constructor() {
    super();
    this.dockPos = null;
    this.dockCollapsed = false;
    this.dockDragging = false;
    this.toolsOpen = false;
    this.keyboard = false;
    this._dockDrag = null;
    this.isFullscreen = false;
    // Covers the page when the browser has no Fullscreen API (in-app WebViews, iPhone).
    this.filled = false;
    this.pageScroll = false;
    /** @type {any} Set by the subclass: DesktopGestures of its picture. */
    this.gestures = null;
    this.onResize = () => { this.gestures?.constrain(); this.clampDockPos(); this.requestUpdate(); };
    this.onLanguage = () => this.requestUpdate();
    this.onFullscreen = () => {
      const root = /** @type {Document | ShadowRoot} */ (this.getRootNode());
      const full = this.filled || Boolean(root.fullscreenElement && this.contains(root.fullscreenElement));
      if (!full && !this.isFullscreen) return;
      this.releaseInput();
      this.isFullscreen = full;
      this.toolsOpen = false;
      if (!full) {
        this.dockCollapsed = false;
        this.dockDragging = false;
        this._dockDrag = null;
      }
      this.onResize();
    };
    // The browser leaves real full screen on Escape; the covering view has to do it itself.
    this.onFilledKey = (event) => {
      if (this.filled && event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); this.setFilled(false); }
    };
  }

  createRenderRoot() { return this; }

  /** In full screen a zoomed picture may use the whole display instead of its own letterbox. */
  get fillsScreen() { return false; }

  /** Session members that only the subclass has (as fields or getters). @returns {any} */
  get own() { return this; }

  connectedCallback() {
    super.connectedCallback();
    document.addEventListener('fullscreenchange', this.onFullscreen);
    document.addEventListener('keydown', this.onFilledKey);
    window.addEventListener('resize', this.onResize);
    window.addEventListener('cr-lang-changed', this.onLanguage);
  }

  disconnectedCallback() {
    document.removeEventListener('fullscreenchange', this.onFullscreen);
    document.removeEventListener('keydown', this.onFilledKey);
    window.removeEventListener('resize', this.onResize);
    window.removeEventListener('cr-lang-changed', this.onLanguage);
    super.disconnectedCallback();
  }

  updated(_changed) {
    // The session element is gone (disconnected or reconnecting), and the covering view with it.
    if (this.filled && !this.querySelector('.desktop-session')) this.setFilled(false);
  }

  /** Let go of everything held on the device. */
  releaseInput() { this.gestures?.cancel(); }

  /** @returns {Element | null} */
  get dockSession() { return this.isFullscreen ? this.querySelector('.desktop-session') : null; }

  /** Where the picture lies at 100%, inside the padding box, plus the viewport it may use when zoomed. */
  viewportBounds() {
    const viewport = this.querySelector('.desktop-viewport');
    if (!viewport) return { left: 0, top: 0, width: 1, height: 1 };
    const rect = viewport.getBoundingClientRect();
    const view = { width: viewport.clientWidth || 1, height: viewport.clientHeight || 1 };
    const left = rect.left + viewport.clientLeft, top = rect.top + viewport.clientTop;
    // Layout offsets ignore the zoom transform.
    const screen = /** @type {HTMLElement | null} */ (this.fillsScreen && this.isFullscreen ? viewport.querySelector('.desktop-screen') : null);
    if (!screen?.offsetWidth) return { left, top, ...view };
    return { left: left + screen.offsetLeft, top: top + screen.offsetTop, width: screen.offsetWidth, height: screen.offsetHeight, view };
  }

  /** Outside full screen the page scrolls over the picture until control is on. */
  get scrollsPage() { return !this.isFullscreen && (!this.own.control || this.pageScroll); }

  pointer(event, action) {
    if (this.toolsOpen && action === 'down') this.toolsOpen = false;
    const g = this.gestures;
    g.localOnly = this.scrollsPage;
    if (event.pointerType === 'touch' && g.localOnly) {
      // One finger scrolls the page; two fingers pinch-zoom the picture locally.
      if (action === 'down') g.down(event);
      else if (g.points.size > 1) g[action](event);
      else if (action === 'up') g.up(event);
      else {
        const p = g.points.get(event.pointerId);
        if (p) {
          // touch-action is none so pinch works; a single finger scrolls the page by hand.
          if (g.scale > 1) {
            // Zoomed in: one finger drags the picture; at 100% it scrolls the page.
            g.panX += event.clientX - p.x; g.panY += event.clientY - p.y;
            g.constrain(); g.changed();
          } else scrollParent(event.currentTarget).scrollBy(0, p.y - event.clientY);
          p.x = event.clientX; p.y = event.clientY;
        }
      }
      return;
    }
    event.preventDefault();
    const viewport = event.currentTarget;
    if (action === 'down') {
      viewport.focus();
      viewport.setPointerCapture(event.pointerId);
    }
    this.gestures[action](event);
  }

  wheel(event) {
    if (this.scrollsPage) return;
    event.preventDefault();
    const g = this.gestures;
    if (event.ctrlKey || !this.own.control) { g.zoom(g.scale * (event.deltaY < 0 ? 1.1 : 1 / 1.1), event.clientX, event.clientY); return; }
    g.cursor = g.normalize(event.clientX, event.clientY);
    g.emit('wheel', 0, -Math.sign(event.deltaY));
  }

  togglePageScroll() {
    this.releaseInput();
    this.pageScroll = !this.pageScroll;
  }

  async fullscreen() {
    if (this.filled) { this.setFilled(false); return; }
    if (this.isFullscreen) { await document.exitFullscreen().catch(() => {}); return; }
    const element = this.querySelector('.desktop-session');
    if (!element) return;
    try {
      if (!document.fullscreenEnabled) throw new Error('fullscreen-unavailable');
      await element.requestFullscreen();
    } catch {
      this.setFilled(true);
      await this.updateComplete;
      // The top layer escapes clipped or transformed ancestors; without popovers CSS alone covers the page.
      const popover = /** @type {any} */ (this.querySelector('.desktop-session.filled'));
      try { popover?.showPopover?.(); } catch { /* Already shown. */ }
      this.onResize();
    }
  }

  setFilled(filled) {
    this.filled = filled;
    this.onFullscreen();
  }

  /* ---------- Draggable fullscreen floating dock ---------- */

  clampDockPos() {
    if (!this.dockPos) return;
    const session = this.dockSession;
    const dock = this.querySelector('.desktop-fs-dock');
    if (!session || !dock) return;
    const sRect = session.getBoundingClientRect();
    const dRect = dock.getBoundingClientRect();
    const maxX = Math.max(DOCK_MARGIN, sRect.width - dRect.width - DOCK_MARGIN);
    const maxY = Math.max(DOCK_MARGIN, sRect.height - dRect.height - DOCK_MARGIN);
    const x = Math.max(DOCK_MARGIN, Math.min(maxX, this.dockPos.x));
    const y = Math.max(DOCK_MARGIN, Math.min(maxY, this.dockPos.y));
    if (x !== this.dockPos.x || y !== this.dockPos.y) this.dockPos = { x, y };
  }

  onDockPointerDown(e) {
    if (!e.isPrimary || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const session = this.dockSession;
    const dock = this.querySelector('.desktop-fs-dock');
    if (!session || !dock) return;
    const sRect = session.getBoundingClientRect();
    const dRect = dock.getBoundingClientRect();
    this._dockDrag = {
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origX: dRect.left - sRect.left,
      origY: dRect.top - sRect.top,
      maxX: Math.max(DOCK_MARGIN, sRect.width - dRect.width - DOCK_MARGIN),
      maxY: Math.max(DOCK_MARGIN, sRect.height - dRect.height - DOCK_MARGIN),
    };
    this.dockDragging = true;
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  onDockPointerMove(e) {
    const drag = this._dockDrag;
    if (!drag || drag.id !== e.pointerId) return;
    e.preventDefault();
    const x = Math.max(DOCK_MARGIN, Math.min(drag.maxX, drag.origX + (e.clientX - drag.startX)));
    const y = Math.max(DOCK_MARGIN, Math.min(drag.maxY, drag.origY + (e.clientY - drag.startY)));
    this.dockPos = { x, y };
  }

  onDockPointerEnd(e) {
    if (!this._dockDrag || this._dockDrag.id !== e.pointerId) return;
    this._dockDrag = null;
    this.dockDragging = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  }

  async toggleDockCollapsed() {
    this.dockCollapsed = !this.dockCollapsed;
    if (this.dockCollapsed) this.toolsOpen = false;
    await this.updateComplete;
    this.clampDockPos();
  }

}

/** Nearest vertically scrollable ancestor, or the page itself. */
function scrollParent(node) {
  for (let el = node.parentElement; el; el = el.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight) return el;
  }
  return document.scrollingElement || document.documentElement;
}

/**
 * @param {RemoteDockHost & { control: boolean, busy: boolean, toggleControl: Function, toggleKeyboard: Function, fullscreen: Function, controlLabel?: string }} p
 * @param {import("lit").TemplateResult | typeof nothing} [pointer]
 * @param {import("lit").TemplateResult | typeof nothing} [popover]
 */
export function renderRemoteDock(p, pointer = nothing, popover = nothing) {
  const style = p.dockPos ? `left:${p.dockPos.x}px;top:${p.dockPos.y}px;right:auto;` : '';
  return html`<div class=${`desktop-fs-dock${p.dockDragging ? ' dragging' : ''}${p.control ? ' control-on' : ''}`} style=${style}>
    <button type="button" class="desktop-dock-handle"
      aria-label=${t('desktop.dragBar')} title=${t('desktop.dragBar')}
      @pointerdown=${(e) => p.onDockPointerDown(e)}
      @pointermove=${(e) => p.onDockPointerMove(e)}
      @pointerup=${(e) => p.onDockPointerEnd(e)}
      @pointercancel=${(e) => p.onDockPointerEnd(e)}>
      <span class="mdi mdi-drag-vertical"></span>
    </button>
    ${p.dockCollapsed ? html`
      ${p.control ? html`<span class="desktop-dock-dot" aria-hidden="true"></span>` : nothing}
      <cr-icon-button aria-label=${t('desktop.expandBar')} title=${t('desktop.expandBar')} @click=${() => p.toggleDockCollapsed()}>
        <span class="mdi mdi-dots-horizontal"></span>
      </cr-icon-button>
    ` : html`
      <cr-icon-button data-dock-control ?data-active=${p.control} ?disabled=${p.busy}
        aria-label=${p.controlLabel || t(p.control ? 'desktop.controlOff' : 'desktop.controlOn')}
        title=${p.controlLabel || t(p.control ? 'desktop.controlOff' : 'desktop.controlOn')}
        @click=${() => p.toggleControl()}>
        <span class=${`mdi ${p.control ? 'mdi-cursor-default-click' : 'mdi-cursor-default-outline'}`}></span>
      </cr-icon-button>
      ${pointer}
      ${p.control ? html`<cr-icon-button data-dock-keyboard ?data-active=${p.keyboard}
        aria-label=${t(p.keyboard ? 'desktop.hideKeyboard' : 'desktop.keyboard')}
        title=${t(p.keyboard ? 'desktop.hideKeyboard' : 'desktop.keyboard')}
        @click=${() => p.toggleKeyboard()}>
        <span class="mdi mdi-keyboard-outline"></span>
      </cr-icon-button>` : nothing}
      <cr-icon-button ?data-active=${p.toolsOpen} aria-expanded=${p.toolsOpen}
        aria-label=${t('desktop.tools')} title=${t('desktop.tools')}
        @click=${() => { p.toolsOpen = !p.toolsOpen; }}>
        <span class="mdi mdi-tune-variant"></span>
      </cr-icon-button>
      <cr-icon-button aria-label=${t('desktop.collapseBar')} title=${t('desktop.collapseBar')} @click=${() => p.toggleDockCollapsed()}>
        <span class="mdi mdi-chevron-right"></span>
      </cr-icon-button>
      <cr-icon-button data-dock-exit aria-label=${t('desktop.exitFullscreen')} title=${t('desktop.exitFullscreen')} @click=${() => p.fullscreen()}>
        <span class="mdi mdi-fullscreen-exit"></span>
      </cr-icon-button>
    `}
    ${popover}
  </div>`;
}

/**
 * @param {RemoteDockHost} p
 */
export function popoverClasses(p) {
  const session = p.querySelector('.desktop-session');
  const dock = p.querySelector('.desktop-fs-dock');
  if (!session || !dock) return 'desktop-fs-popover';
  const sRect = session.getBoundingClientRect();
  const dRect = dock.getBoundingClientRect();
  const above = (dRect.top - sRect.top) + dRect.height / 2 > sRect.height / 2;
  const left = (dRect.left - sRect.left) + dRect.width / 2 < sRect.width / 2;
  return `desktop-fs-popover${above ? ' open-above' : ''}${left ? ' align-left' : ''}`;
}

/**
 * @param {RemoteDockHost} p
 * @param {string} [label]
 */
export function renderZoomControls(p, label = t('desktop.navigation')) {
  return html`<div class="desktop-toolbar-group" role="group" aria-label=${label}>
    <cr-icon-button aria-label=${t('desktop.zoomOut')} title=${t('desktop.zoomOut')} @click=${() => p.gestures.zoom(p.gestures.scale / 1.3)}>
      <span class="mdi mdi-magnify-minus-outline"></span>
    </cr-icon-button>
    <span class="desktop-zoom" role="status">${Math.round(p.gestures.scale * 100)}%</span>
    <cr-icon-button aria-label=${t('desktop.zoomIn')} title=${t('desktop.zoomIn')} @click=${() => p.gestures.zoom(p.gestures.scale * 1.3)}>
      <span class="mdi mdi-magnify-plus-outline"></span>
    </cr-icon-button>
    <cr-icon-button aria-label=${t('desktop.fit')} title=${t('desktop.fit')} @click=${() => p.gestures.fit()}>
      <span class="mdi mdi-fit-to-screen-outline"></span>
    </cr-icon-button>
  </div>`;
}

/**
 * @param {RemoteDockHost} p
 */
export function renderPageScrollButton(p) {
  return html`<cr-icon-button ?data-active=${p.pageScroll} aria-pressed=${p.pageScroll}
    aria-label=${t('desktop.pageScroll')} title=${t('desktop.pageScroll')} @click=${() => p.togglePageScroll()}>
    <span class="mdi mdi-gesture-swipe-vertical"></span>
  </cr-icon-button>`;
}

/**
 * @param {RemoteDockHost} p
 */
export function renderFullscreenButton(p) {
  return html`<cr-icon-button data-remote-fullscreen aria-label=${t('desktop.fullscreen')} title=${t('desktop.fullscreen')} @click=${() => p.fullscreen()}>
    <span class="mdi mdi-fullscreen"></span>
  </cr-icon-button>`;
}

/**
 * Connect and control buttons, the same for every device.
 * @param {{ connected: boolean, control: boolean, connectLabel: string, onConnect: Function, onControl: Function,
 *   connectDisabled?: boolean, controlDisabled?: boolean, showControl?: boolean, controlLabel?: string, icon?: string }} o
 */
export function renderSessionButtons(o) {
  return html`<cr-bar-button data-remote-connect variant=${o.connected ? 'danger' : 'primary'} ?disabled=${o.connectDisabled} @click=${() => o.onConnect()}>
      <span class=${`mdi ${o.connected ? 'mdi-power-plug-off' : o.icon || 'mdi-monitor'}`}></span>
      ${o.connectLabel}
    </cr-bar-button>
    ${o.showControl ?? o.connected ? html`<cr-bar-button data-remote-control variant=${o.control ? 'primary' : ''} ?disabled=${o.controlDisabled} @click=${() => o.onControl()}>
      <span class=${`mdi ${o.control ? 'mdi-cursor-default-click' : 'mdi-cursor-default-outline'}`}></span>
      ${o.controlLabel || t(o.control ? 'desktop.controlOff' : 'desktop.controlOn')}
    </cr-bar-button>` : nothing}`;
}

/**
 * The picture with zoom, pointer and wheel handling.
 * @param {RemoteDockHost & { control: boolean }} p
 * @param {{ content: unknown, label: string, aspect: number, overlay?: unknown, onKey?: (event: KeyboardEvent, down: boolean) => void, onFocusOut?: () => void }} o
 */
export function renderRemoteViewport(p, o) {
  return html`<div class="desktop-preview"><div class=${`desktop-viewport ${p.control ? 'control' : ''} ${p.scrollsPage ? 'page-scroll' : ''}`}
    style=${`--desktop-aspect:${o.aspect}`} tabindex="0" aria-label=${o.label}
    @pointerdown=${(e) => p.pointer(e, 'down')} @pointerup=${(e) => p.pointer(e, 'up')} @pointermove=${(e) => p.pointer(e, 'move')}
    @pointercancel=${() => p.releaseInput()} @lostpointercapture=${(e) => { if (p.gestures.points.has(e.pointerId)) p.releaseInput(); }}
    @touchstart=${(e) => { if (p.scrollsPage && e.touches.length > 1 && e.cancelable) e.preventDefault(); }}
    @touchmove=${(e) => { if (p.scrollsPage && e.touches.length > 1 && e.cancelable) e.preventDefault(); }}
    @wheel=${(e) => p.wheel(e)} @contextmenu=${(e) => e.preventDefault()}
    @keydown=${(e) => o.onKey?.(e, true)} @keyup=${(e) => o.onKey?.(e, false)} @focusout=${() => o.onFocusOut?.()}>
    <div class="desktop-screen" style=${`transform:translate(${p.gestures.panX}px,${p.gestures.panY}px) scale(${p.gestures.scale})`}>${o.content}</div>
    ${o.overlay || nothing}
  </div></div>`;
}
