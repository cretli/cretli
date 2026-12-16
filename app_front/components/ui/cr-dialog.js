import { LitElement, css, html, nothing } from 'lit';

/**
 * Shared modal/dialog component (Shadow DOM).
 * Palette and geometry from --cr-* tokens (app_front/css/tokens.scss).
 * Theme values are inherited through CSS custom properties.
 * Reusable pre-auth (no dependency on app state).
 */
class CrDialog extends LitElement {
  static properties = {
    open: { type: Boolean, reflect: true },
    heading: { type: String },
    variant: { type: String, reflect: true },
    persistent: { type: Boolean, reflect: true },
    closable: { type: Boolean, reflect: true },
    closeLabel: { type: String },
  };

  static styles = css`
    :host {
      display: contents;
    }
    :host(:not([open])) .backdrop,
    :host(:not([open])) .dialog {
      display: none;
    }
    @keyframes cr-dialog-in {
      from {
        opacity: 0;
        transform: translateY(8px) scale(0.98);
      }
      to {
        opacity: 1;
        transform: translateY(0) scale(1);
      }
    }
    .backdrop {
      position: fixed;
      inset: 0;
      background: var(--cr-overlay);
      backdrop-filter: blur(4px);
      z-index: 20100;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: var(--cr-space-3);
      padding-top: max(var(--cr-space-3), env(safe-area-inset-top));
      padding-bottom: calc(
        max(var(--cr-space-3), env(safe-area-inset-bottom)) + var(--cr-keyboard-offset, 0px)
      );
    }
    .dialog {
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      width: 100%;
      max-width: var(--cr-dialog-max-width, 22rem);
      max-height: calc(
        100dvh - 2 * var(--cr-space-3) - var(--cr-keyboard-offset, 0px)
      );
      background: var(--cr-overlay-panel-bg);
      color: var(--cr-text);
      border: 1px solid var(--cr-overlay-panel-border);
      border-radius: var(--cr-overlay-panel-radius);
      box-shadow: var(--cr-overlay-panel-shadow);
      font-family: var(--cr-font-ui);
      padding: var(--cr-overlay-panel-padding);
      animation: cr-dialog-in 160ms cubic-bezier(0.22, 1, 0.36, 1) both;
    }
    @media (max-width: 768px) {
      .dialog {
        --cr-control-height: 2.25rem;
        --cr-toolbar-control-height: 2.25rem;
      }
    }
    @media (prefers-reduced-motion: reduce) {
      .dialog {
        animation: none;
      }
    }
    .heading {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      gap: var(--cr-space-2);
      margin: 0 0 var(--cr-space-3);
      font-size: 1rem;
      font-weight: 600;
    }
    .heading-text {
      flex: 1;
      min-width: 0;
    }
    .close {
      flex: 0 0 auto;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 2rem;
      height: 2rem;
      margin: -0.25rem -0.25rem -0.25rem 0;
      border: 0;
      border-radius: var(--cr-radius-sm);
      background: transparent;
      color: var(--cr-text-muted);
      font: inherit;
      font-size: 1.25rem;
      line-height: 1;
      cursor: pointer;
    }
    .close:hover {
      background: var(--cr-surface-raised, var(--cr-hover, transparent));
      color: var(--cr-text);
    }
    .heading ::slotted(.mdi) {
      font-size: 1.25rem;
      line-height: 1;
    }
    .subheading {
      margin: 0 0 var(--cr-space-2);
      color: var(--cr-text-muted);
      font-size: 0.85rem;
    }
    .body {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      margin: 0 0 var(--cr-space-3);
    }
    .actions {
      display: flex;
      gap: var(--cr-space-2);
      justify-content: flex-end;
      flex-wrap: wrap;
    }
    .actions ::slotted(cr-bar-button),
    .actions ::slotted(button) {
      flex: 1 1 auto;
    }
    .message {
      box-sizing: border-box;
      margin: 0 0 var(--cr-space-3);
      padding: var(--cr-space-2) var(--cr-space-3);
      border-radius: var(--cr-radius-sm);
      font-size: 0.85rem;
      border: 1px solid transparent;
    }
    .message[data-tone='error'] {
      background: var(--cr-error-bg);
      color: var(--cr-error);
      border-color: var(--cr-error-border);
    }
    .message[data-tone='success'] {
      background: var(--cr-success-bg);
      color: var(--cr-success);
      border-color: var(--cr-success-border);
    }
  `;

  constructor() {
    super();
    this.open = false;
    this.heading = '';
    this.variant = 'info';
    this.persistent = false;
    // Opt-in close button in the heading; confirm-style dialogs keep their own buttons.
    this.closable = false;
    this.closeLabel = 'Close';
    this._lastFocused = null;
  }

  connectedCallback() {
    super.connectedCallback();
    document.addEventListener('keydown', this._onKeyDown);
  }

  disconnectedCallback() {
    document.removeEventListener('keydown', this._onKeyDown);
    super.disconnectedCallback();
  }

  _onKeyDown = (e) => {
    if (!this.open || this.persistent) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      this.hide();
    }
  };

  show() {
    this.open = true;
    this._lastFocused = document.activeElement;
  }

  hide() {
    if (!this.open) return;
    this.open = false;
    this.dispatchEvent(new CustomEvent('cr-dialog-close', { bubbles: true, composed: true }));
    if (this._lastFocused && typeof this._lastFocused.focus === 'function') {
      this._lastFocused.focus();
    }
  }

  _onBackdropClick(e) {
    if (this.persistent) return;
    if (e.target === e.currentTarget) this.hide();
  }

  render() {
    return html`
      <div class="backdrop" @click=${this._onBackdropClick}>
        <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="cr-dialog-heading">
          <h2 class="heading" id="cr-dialog-heading">
            <slot name="icon"></slot>
            <span class="heading-text">${this.heading}</span>
            ${this.closable && !this.persistent
              ? html`<button type="button" class="close" data-agent-nav aria-label=${this.closeLabel} title=${this.closeLabel} @click=${() => this.hide()}><svg viewBox="0 0 24 24" width="1em" height="1em" focusable="false" aria-hidden="true"><path fill="currentColor" d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg></button>`
              : nothing}
          </h2>
          <slot name="subheading"></slot>
          <div class="body">
            <slot></slot>
          </div>
          <slot name="actions"></slot>
        </div>
      </div>
    `;
  }
}

if (!customElements.get('cr-dialog')) {
  customElements.define('cr-dialog', CrDialog);
}

export { CrDialog };
