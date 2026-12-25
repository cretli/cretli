import { LitElement, css, html, nothing } from 'lit';
import { dismissTopDropdown } from '../../lib/dropdown.js';

const openDialogs = [];

function focusedElement() {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

// Follow slot order, including native controls inside Lit components.
function* dialogElements(root) {
  const children = root instanceof HTMLSlotElement
    ? root.assignedElements({ flatten: true })
    : (root.shadowRoot || root).children;
  for (const child of children) {
    if (child.hidden || child.inert) continue;
    yield child;
    yield* dialogElements(child);
  }
}

function handleDialogKey(event) {
  if (event.defaultPrevented || event.isComposing || !['Escape', 'Tab'].includes(event.key)) return;
  const dialog = openDialogs.at(-1);
  if (!dialog?.open || document.querySelector('cr-fs-picker[open]')) return;
  const surface = dialog.shadowRoot.querySelector('.dialog');
  const elements = [...dialogElements(surface)];
  if (dismissTopDropdown(event, elements)) {
    event.stopImmediatePropagation();
    return;
  }
  const dropdown = elements.find(el => el.matches('cr-bar-select, cr-searchable-select') && el.isDropdownOpen());
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (dropdown) {
      dropdown.closeDropdown('escape');
      dropdown.focus();
    } else if (!dialog.persistent) {
      dialog.hide();
    }
    return;
  }

  // A legacy panel underneath may also trap Tab at document capture.
  event.stopPropagation();
  if (dropdown) {
    dropdown.closeDropdown('tab');
    dropdown.focus();
  }
  const targets = elements.filter(el => el.tabIndex >= 0 && !el.matches(':disabled')
    && el.getClientRects().length && getComputedStyle(el).visibility === 'visible');
  const active = focusedElement();
  const first = targets[0];
  const last = targets.at(-1);
  if (!targets.includes(active) || active === (event.shiftKey ? first : last)) {
    event.preventDefault();
    ((event.shiftKey ? last : first) || surface).focus();
  }
}

/**
 * Shared modal/dialog component (Shadow DOM).
 * Palette and geometry from --cr-* tokens (app_front/css/tokens.scss).
 * Theme values are inherited through CSS custom properties.
 * Reusable pre-auth (no dependency on app state).
 */
class CrDialog extends LitElement {
  static properties = {
    // Existing overlays own visibility, backdrop clicks and keyboard handlers.
    panel: { type: Boolean, reflect: true },
    open: { type: Boolean, reflect: true },
    heading: { type: String },
    variant: { type: String, reflect: true },
    noBackdropClose: { type: Boolean, attribute: 'no-backdrop-close' },
    persistent: { type: Boolean, reflect: true },
    closable: { type: Boolean, reflect: true },
    closeLabel: { type: String },
  };

  static styles = css`
    :host {
      display: contents;
      --cr-dialog-field-size: var(--cr-form-value-size);
      --cr-dialog-control-height: var(--cr-standard-control-height);
      --cr-dialog-button-size: var(--cr-form-value-size);
      --cr-dialog-label-font: 600 var(--cr-font-size-sm)/1.4 var(--cr-font-ui);
      --cr-dialog-label-color: var(--cr-text-subtle);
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
      align-items: safe center;
      overflow-y: auto;
      justify-content: center;
      padding: var(--cr-space-3);
      padding-left: max(var(--cr-space-3), env(safe-area-inset-left));
      padding-right: max(var(--cr-space-3), env(safe-area-inset-right));
      padding-top: max(var(--cr-space-3), env(safe-area-inset-top));
      padding-bottom: calc(
        max(var(--cr-space-3), env(safe-area-inset-bottom)) + var(--cr-keyboard-offset, 0px)
      );
    }
    :host([panel]) {
      display: flex;
      flex-direction: column;
      max-height: 100%;
      position: relative;
      z-index: 1;
    }
    :host([size="form"]) { --cr-dialog-max-width: var(--cr-dialog-width-form); }
    :host([size="wide"]) { --cr-dialog-max-width: var(--cr-dialog-width-wide); }
    ::slotted(.chat-settings-form) {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
    }
    .dialog {
      display: flex;
      flex-direction: column;
      max-height: 100%;
    }
    :host([panel]),
    .dialog {
      box-sizing: border-box;
      min-width: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      width: 100%;
      max-width: var(--cr-dialog-max-width, var(--cr-dialog-width-compact));
      background: var(--cr-overlay-panel-bg);
      color: var(--cr-text);
      border: 1px solid var(--cr-overlay-panel-border);
      border-radius: var(--cr-overlay-panel-radius);
      box-shadow: var(--cr-overlay-panel-shadow);
      font-family: var(--cr-font-ui);
      padding: var(--cr-space-4);
      animation: cr-dialog-in 160ms cubic-bezier(0.22, 1, 0.36, 1) both;
    }
    /* Focused only by script on open; a ring around the whole panel says nothing. */
    .dialog:focus { outline: none; }
    @media (prefers-reduced-motion: reduce) {
      :host([panel]),
      .dialog {
        animation: none;
      }
    }
    ::slotted(.chat-settings-title),
    .heading {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      gap: var(--cr-space-2);
      margin: 0 0 var(--cr-space-3);
      font-size: var(--cr-font-size-lg);
      line-height: 1.3;
      overflow-wrap: anywhere;
      font-weight: 600;
    }
    ::slotted([slot="title"]) {
      margin: 0;
      font: inherit;
    }
    ::slotted([slot="title"]),
    .heading-text {
      flex: 1;
      min-width: 0;
    }
    ::slotted([slot="close"]),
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
    ::slotted([slot="close"]:hover),
    .close:hover {
      background: var(--cr-surface-raised, var(--cr-hover, transparent));
      color: var(--cr-text);
    }
    .heading ::slotted(.mdi) {
      font-size: 1.25rem;
      line-height: 1;
    }
    slot[name="subheading"]::slotted(*) {
      margin: 0 0 var(--cr-space-2);
      color: var(--cr-text-muted);
      font-size: var(--cr-font-size-md);
    }
    .body {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
    }
    .body ::slotted(cr-form-field:not(:first-child)) {
      margin-top: var(--cr-space-3);
    }
    .body ::slotted(p) {
      margin: 0 0 var(--cr-space-2);
      font-size: var(--cr-font-size-md);
      line-height: 1.5;
      overflow-wrap: anywhere;
    }
    .body ::slotted(p:last-of-type) {
      margin-bottom: 0;
    }
    .actions,
    .actions::slotted(div),
    ::slotted(.chat-settings-actions) {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      flex-wrap: wrap;
      gap: var(--cr-space-2);
      min-width: 0;
      --cr-button-white-space: normal;
    }
    .actions.has-actions,
    ::slotted(.chat-settings-actions) {
      flex: none;
      margin-top: var(--cr-space-3);
      padding-top: var(--cr-space-3);
      border-top: 1px solid var(--cr-border-subtle);
    }
    @media (max-height: 480px) {
      :host([panel]), .dialog { padding-block: var(--cr-space-2); }
      .heading, ::slotted(.chat-settings-title) { margin-bottom: var(--cr-space-2); }
      .actions.has-actions, ::slotted(.chat-settings-actions) {
        margin-top: var(--cr-space-2);
        padding-top: var(--cr-space-2);
      }
    }
    .actions::slotted(div) {
      width: 100%;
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
    // An async launcher can lose focus during navigation before the dialog mounts.
    this.returnFocusTo = null;
  }

  connectedCallback() {
    super.connectedCallback();
    if (this.open) this.requestUpdate();
  }

  disconnectedCallback() {
    this._leaveStack();
    super.disconnectedCallback();
  }

  updated() {
    if (!this.isConnected || this.panel || !this.open) {
      this._leaveStack();
      return;
    }
    if (openDialogs.includes(this)) return;
    openDialogs.push(this);
    window.addEventListener('keydown', handleDialogKey, true);
    const surface = this.shadowRoot.querySelector('.dialog');
    const active = focusedElement();
    if (![...dialogElements(surface)].includes(active)) {
      this._lastFocused = this.returnFocusTo || active;
      surface.focus({ preventScroll: true });
    }
  }

  _leaveStack() {
    const index = openDialogs.indexOf(this);
    if (index < 0) return;
    openDialogs.splice(index, 1);
    if (!openDialogs.length) window.removeEventListener('keydown', handleDialogKey, true);
    if (index === openDialogs.length && this._lastFocused?.isConnected) {
      this._lastFocused.focus({ preventScroll: true });
    }
    this._lastFocused = null;
  }

  show() {
    this.open = true;
  }

  hide() {
    if (!this.open) return;
    this.open = false;
    this._leaveStack();
    this.dispatchEvent(new CustomEvent('cr-dialog-close', { bubbles: true, composed: true }));
  }

  _onBackdropClick(e) {
    if (this.persistent || this.noBackdropClose) return;
    if (e.target === e.currentTarget) this.hide();
  }

  _syncActions(event) {
    const slot = event.currentTarget;
    slot.classList.toggle('has-actions', slot.assignedElements().length > 0);
  }

  render() {
    if (this.panel) return html`
      ${this.closable ? html`
        <div class="heading">
          <slot name="title"></slot>
          <slot name="close"></slot>
        </div>
      ` : nothing}
      <slot></slot>
    `;
    return html`
      <div class="backdrop" @click=${this._onBackdropClick}>
        <div class="dialog" tabindex="-1" role="dialog" aria-modal="true" aria-labelledby="cr-dialog-heading">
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
          <slot class="actions" name="actions" @slotchange=${this._syncActions}></slot>
        </div>
      </div>
    `;
  }
}

if (!customElements.get('cr-dialog')) {
  customElements.define('cr-dialog', CrDialog);
}

export { CrDialog };
