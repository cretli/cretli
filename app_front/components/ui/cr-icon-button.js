import { LitElement, css, html, nothing } from 'lit';

class CrIconButton extends LitElement {
  static properties = {
    variant: { type: String, reflect: true },
    disabled: { type: Boolean, reflect: true },
    pressed: { type: String, attribute: 'aria-pressed' },
    ariaLabel: { type: String, attribute: 'aria-label' },
    title: { type: String },
  };

  static styles = css`
    :host {
      display: inline-block;
      width: var(--cr-control-height, var(--cr-toolbar-control-height, 1.75rem));
      height: var(--cr-control-height, var(--cr-toolbar-control-height, 1.75rem));
      vertical-align: middle;
      font-family: inherit;
    }

    :host([hidden]) { display: none; }

    .control {
      box-sizing: border-box;
      width: 100%;
      height: 100%;
      padding: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border: 1px solid var(--cr-border-subtle);
      border-radius: var(--cr-radius-sm, 4px);
      background: var(--cr-control-idle-bg);
      color: var(--cr-text-subtle);
      cursor: pointer;
    }

    .control:hover {
      color: var(--cr-text);
      border-color: var(--cr-border-strong);
    }

    .control:focus {
      outline: none;
      border-color: var(--cr-field-focus-border);
    }

    .control[aria-pressed='true'] {
      border-color: var(--cr-accent);
      background: var(--cr-active);
      color: var(--cr-text);
    }

    .control:focus-visible {
      outline: 2px solid var(--cr-field-focus-border);
      outline-offset: -2px;
    }

    ::slotted(svg) {
      width: 1rem;
      height: 1rem;
    }

    :host([variant='danger']) .control:hover {
      color: var(--cr-error);
    }

    :host([disabled]) .control {
      opacity: 0.55;
      cursor: not-allowed;
    }

    ::slotted(.mdi) {
      font-size: var(--cr-font-size-lg);
      line-height: 1;
    }
  `;

  constructor() {
    super();
    // Host clicks (including programmatic activation) bypass the native disabled button.
    this.addEventListener('click', event => {
      if (!this.disabled) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
    this.variant = '';
    this.disabled = false;
    this.ariaLabel = '';
    this.title = '';
    /** @type {string | undefined} */
    this.pressed = undefined;
  }

  focus() {
    this.shadowRoot?.querySelector('.control')?.focus();
  }

  blur() {
    this.shadowRoot?.querySelector('.control')?.blur();
  }

  render() {
    return html`
      <button
        class="control"
        part="control"
        type="button"
        ?disabled=${this.disabled}
        aria-pressed=${this.pressed ?? nothing}
        aria-label=${this.ariaLabel || this.title || ''}
        title=${this.title || ''}
      >
        <slot></slot>
      </button>
    `;
  }
}

if (!customElements.get('cr-icon-button')) {
  customElements.define('cr-icon-button', CrIconButton);
}

export { CrIconButton };
