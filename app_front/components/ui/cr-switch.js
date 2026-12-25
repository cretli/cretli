import { LitElement, css, html } from 'lit';

/** Immediate on/off preference. The slotted text labels the native control. */
export class CrSwitch extends LitElement {
  static properties = {
    checked: { type: Boolean, reflect: true },
    disabled: { type: Boolean, reflect: true },
  };

  static styles = css`
    :host { display: inline-block; max-width: 100%; vertical-align: middle; }
    label {
      display: flex;
      align-items: center;
      gap: var(--cr-space-2);
      min-height: var(--cr-control-height);
      font-size: var(--cr-font-size-sm);
      color: var(--cr-text);
      cursor: pointer;
    }
    input {
      appearance: none;
      flex: none;
      box-sizing: border-box;
      width: 2rem;
      height: 1.125rem;
      margin: 0;
      border-radius: 1rem;
      background: var(--cr-border-strong);
      cursor: inherit;
    }
    input::before {
      content: '';
      display: block;
      width: 0.875rem;
      height: 0.875rem;
      margin: 0.125rem;
      border-radius: 50%;
      background: var(--cr-text);
    }
    input:checked { background: var(--cr-accent); }
    input:checked::before { transform: translateX(0.875rem); background: var(--cr-text-inverse); }
    input:focus-visible { outline: 2px solid var(--cr-field-focus-border); outline-offset: 2px; }
    :host([disabled]) label { opacity: 0.55; cursor: not-allowed; }
    @media (prefers-reduced-motion: no-preference) {
      input { transition: background var(--cr-transition); }
      input::before { transition: transform var(--cr-transition); }
    }
    @media (forced-colors: active) {
      input { appearance: auto; }
      input::before { display: none; }
    }
  `;

  constructor() {
    super();
    this.checked = false;
    this.disabled = false;
  }

  render() {
    return html`<label>
      <input part="control" type="checkbox" role="switch" .checked=${this.checked}
        ?disabled=${this.disabled} @change=${this._onChange}>
      <slot></slot>
    </label>`;
  }

  _onChange(event) {
    this.checked = event.target.checked;
    this.dispatchEvent(new CustomEvent('cr-change', {
      detail: { checked: this.checked }, bubbles: true, composed: true,
    }));
  }
}

if (!customElements.get('cr-switch')) customElements.define('cr-switch', CrSwitch);
