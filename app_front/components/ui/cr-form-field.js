import { LitElement, css, html } from 'lit';

/** Keep native labels and controls in the same tree so for/id and form submission still work. */
class CrFormField extends LitElement {
  static styles = css`
    :host {
      display: grid;
      min-width: 0;
      grid-template-columns: minmax(0, 1fr) auto;
      row-gap: var(--cr-space-1);
      align-items: center;
    }
    :host([hidden]), ::slotted([hidden]), ::slotted([slot="hint"]:empty), ::slotted([slot="error"]:empty) {
      display: none;
    }
    ::slotted(*) {
      grid-column: 1 / -1;
      min-width: 0;
      max-width: 100%;
    }
    ::slotted([slot="label"]) {
      grid-column: 1;
      margin: 0;
      color: var(--cr-dialog-label-color, var(--cr-text-subtle));
      font: var(--cr-dialog-label-font, 600 var(--cr-font-size-sm)/1.4 var(--cr-font-ui));
      overflow-wrap: anywhere;
    }
    ::slotted([slot="action"]) {
      grid-column: 2;
      margin-inline-start: var(--cr-space-2);
      justify-self: end;
    }
    ::slotted([slot="hint"]), ::slotted([slot="error"]) {
      margin: 0;
      font-size: var(--cr-font-size-sm);
      line-height: 1.4;
      color: var(--cr-text-muted);
      overflow-wrap: anywhere;
    }
    ::slotted([slot="error"]) { color: var(--cr-error); }
    ::slotted(cr-bar-input), ::slotted(cr-bar-select), ::slotted(cr-searchable-select),
    ::slotted(cr-bar-textarea) { width: 100%; }
  `;

  // Native labels do not delegate focus to custom elements across a shadow root.
  _focusControl(event) {
    const label = event.target.closest('label[slot=label]');
    if (!label || label.control || event.defaultPrevented) return;
    // Repeated rows can name a single local control without generating global IDs.
    const field = /** @type {(HTMLElement & { disabled?: boolean }) | null} */ (label.htmlFor
      ? this.querySelector('#' + CSS.escape(label.htmlFor))
      : this.querySelector(':scope > :is(cr-bar-input, cr-bar-select, cr-bar-textarea, cr-searchable-select)'));
    if (field && !field.disabled) field.focus();
  }

  render() {
    return html`
      <slot name="label" @click=${this._focusControl}></slot>
      <slot name="action"></slot>
      <slot></slot>
      <slot name="hint"></slot>
      <slot name="error"></slot>
    `;
  }
}

if (!customElements.get('cr-form-field')) customElements.define('cr-form-field', CrFormField);
