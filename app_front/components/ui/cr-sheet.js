import { LitElement, css, html } from 'lit';

/**
 * Shared responsive sheet component (Shadow DOM):
 * - Mobile (<= 768px): bottom sheet with drag-handle swipe-to-dismiss and peek/full height toggle.
 * - Desktop (> 768px): right-hand slide-over panel that keeps the main view visible behind the backdrop.
 *
 * Pure UI primitive with no app-level dependencies (reusable pre-auth).
 * Slots: `header-actions`, `top` (pinned below header), default (scrollable body), `footer` (pinned bottom).
 * Events: `cr-sheet-close` (`bubbles: true, composed: true`).
 */
class CrSheet extends LitElement {
  static properties = {
    open: { type: Boolean, reflect: true },
    heading: { type: String },
    closeLabel: { type: String, attribute: 'close-label' },
    expanded: { type: Boolean, reflect: true },
    _dragY: { state: true },
    _dragging: { state: true },
  };

  static styles = css`
    :host {
      display: contents;
    }

    :host(:not([open])) .backdrop {
      display: none;
    }

    @keyframes cr-sheet-backdrop-in {
      from { opacity: 0; }
      to { opacity: 1; }
    }

    @keyframes cr-sheet-slide-right {
      from { transform: translateX(100%); }
      to { transform: translateX(0); }
    }

    @keyframes cr-sheet-slide-up {
      from { transform: translateY(100%); }
      to { transform: translateY(0); }
    }

    .backdrop {
      position: fixed;
      inset: 0;
      z-index: 20100;
      display: flex;
      align-items: stretch;
      justify-content: flex-end;
      background: var(--cr-overlay);
      backdrop-filter: blur(3px);
      animation: cr-sheet-backdrop-in 140ms ease both;
    }

    .panel {
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      width: min(34rem, 92vw);
      max-width: 100%;
      height: 100dvh;
      background: var(--cr-overlay-panel-bg);
      color: var(--cr-text);
      border-inline-start: 1px solid var(--cr-overlay-panel-border);
      box-shadow: var(--cr-overlay-panel-shadow);
      font-family: var(--cr-font-ui);
      overflow: hidden;
      animation: cr-sheet-slide-right 180ms cubic-bezier(0.22, 1, 0.36, 1) both;
    }

    .handle-bar {
      display: none;
    }

    .head {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      gap: var(--cr-space-2);
      padding: var(--cr-space-3) var(--cr-space-4);
      border-bottom: 1px solid var(--cr-border-strong);
      min-width: 0;
    }

    .heading {
      flex: 1 1 auto;
      min-width: 0;
      margin: 0;
      font-size: var(--cr-font-size-lg, 1rem);
      font-weight: 600;
      line-height: 1.3;
      overflow-wrap: anywhere;
    }

    .head-actions {
      flex: 0 0 auto;
      display: inline-flex;
      align-items: center;
      gap: var(--cr-space-1);
    }

    .close {
      flex: 0 0 auto;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 2rem;
      height: 2rem;
      border: 0;
      border-radius: var(--cr-radius-sm);
      background: transparent;
      color: var(--cr-text-muted);
      cursor: pointer;
      transition: background var(--cr-transition), color var(--cr-transition);
    }

    .close:hover {
      background: var(--cr-surface);
      color: var(--cr-text);
    }

    .close:focus-visible {
      outline: 2px solid var(--cr-accent);
      outline-offset: 2px;
    }

    .top {
      flex: 0 0 auto;
    }

    .body {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      -webkit-overflow-scrolling: touch;
      padding: var(--cr-space-4);
    }

    .footer {
      flex: 0 0 auto;
    }

    @media (max-width: 768px) {
      .backdrop {
        align-items: flex-end;
        justify-content: center;
      }

      .panel {
        width: 100%;
        height: auto;
        max-height: 76dvh;
        min-height: 40dvh;
        border-inline-start: 0;
        border-top: 1px solid var(--cr-overlay-panel-border);
        border-radius: 1rem 1rem 0 0;
        padding-bottom: max(0px, env(safe-area-inset-bottom));
        animation: cr-sheet-slide-up 200ms cubic-bezier(0.22, 1, 0.36, 1) both;
        transition: max-height 180ms cubic-bezier(0.22, 1, 0.36, 1), transform 160ms ease;
      }

      :host([expanded]) .panel {
        max-height: 94dvh;
      }

      .panel.dragging {
        animation: none;
        transition: none;
      }

      .handle-bar {
        flex: 0 0 auto;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 0.55rem 0 0.25rem;
        touch-action: none;
        cursor: grab;
      }

      .handle-pill {
        width: 2.5rem;
        height: 0.25rem;
        border-radius: 999px;
        background: var(--cr-border-strong);
      }

      .head {
        align-items: flex-start;
        padding: var(--cr-space-2) var(--cr-space-3) var(--cr-space-3);
      }

      .heading {
        font-size: var(--cr-font-size-md);
        line-height: 1.35;
      }

      .close {
        margin-top: -0.25rem;
      }

      .body {
        padding: var(--cr-space-3);
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .backdrop,
      .panel {
        animation: none;
        transition: none;
      }
    }
  `;

  constructor() {
    super();
    this.open = false;
    this.heading = '';
    this.closeLabel = 'Close';
    this.expanded = false;
    this._dragY = 0;
    this._dragging = false;
    this._dragStartY = 0;
    this._dragStartAt = 0;
    this._dragPointerId = -1;
    this._onKeyDown = (event) => {
      if (this.open && event.key === 'Escape') {
        event.preventDefault();
        this.hide();
      }
    };
  }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('keydown', this._onKeyDown);
  }

  disconnectedCallback() {
    window.removeEventListener('keydown', this._onKeyDown);
    super.disconnectedCallback();
  }

  show() {
    this.open = true;
    this.expanded = false;
    this._dragY = 0;
    this._dragging = false;
  }

  hide() {
    if (!this.open) return;
    this.open = false;
    this.expanded = false;
    this._dragY = 0;
    this._dragging = false;
    this.dispatchEvent(new CustomEvent('cr-sheet-close', { bubbles: true, composed: true }));
  }

  _onBackdropClick(event) {
    if (event.target === event.currentTarget) this.hide();
  }

  _onHandlePointerDown(event) {
    if (event.button && event.button !== 0) return;
    this._dragging = true;
    this._dragStartY = event.clientY;
    this._dragStartAt = Date.now();
    this._dragPointerId = event.pointerId;
    this._dragY = 0;
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  _onHandlePointerMove(event) {
    if (!this._dragging || event.pointerId !== this._dragPointerId) return;
    const dy = event.clientY - this._dragStartY;
    // Allow dragging down freely, and a small upward resistance to expand.
    this._dragY = dy >= 0 ? dy : Math.max(-48, dy * 0.45);
  }

  _onHandlePointerUp(event) {
    if (!this._dragging || event.pointerId !== this._dragPointerId) return;
    const dy = event.clientY - this._dragStartY;
    const dt = Math.max(1, Date.now() - this._dragStartAt);
    const velocity = dy / dt;
    this._dragging = false;
    this._dragY = 0;
    this._dragPointerId = -1;

    if (dy > 90 || (dy > 40 && velocity > 0.45)) {
      if (this.expanded && dy < 180 && velocity <= 0.7) {
        this.expanded = false;
      } else {
        this.hide();
      }
      return;
    }
    if (dy < -45) {
      this.expanded = true;
    }
  }

  _onHandleClick() {
    if (Math.abs(this._dragY) < 4) {
      this.expanded = !this.expanded;
    }
  }

  render() {
    const panelStyle = this._dragging && this._dragY !== 0 ? `transform: translateY(${Math.round(this._dragY)}px)` : '';
    return html`<div class="backdrop" @click=${this._onBackdropClick}>
      <section
        class=${`panel${this._dragging ? ' dragging' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label=${this.heading || this.closeLabel}
        style=${panelStyle}
      >
        <div
          class="handle-bar"
          @pointerdown=${this._onHandlePointerDown}
          @pointermove=${this._onHandlePointerMove}
          @pointerup=${this._onHandlePointerUp}
          @pointercancel=${() => { this._dragging = false; this._dragY = 0; }}
          @click=${this._onHandleClick}
        >
          <span class="handle-pill" aria-hidden="true"></span>
        </div>
        <header class="head">
          <h2 class="heading">${this.heading}</h2>
          <div class="head-actions"><slot name="header-actions"></slot></div>
          <button type="button" class="close" aria-label=${this.closeLabel} title=${this.closeLabel} @click=${() => this.hide()}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </header>
        <div class="top"><slot name="top"></slot></div>
        <div class="body"><slot></slot></div>
        <div class="footer"><slot name="footer"></slot></div>
      </section>
    </div>`;
  }
}

if (!customElements.get('cr-sheet')) customElements.define('cr-sheet', CrSheet);
export { CrSheet };
