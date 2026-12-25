import { LitElement, css, html } from 'lit';

class CrBarButton extends LitElement {
  static properties = {
    variant: { type: String, reflect: true },
    disabled: { type: Boolean, reflect: true },
    ariaLabel: { type: String, attribute: 'aria-label' },
    title: { type: String },
  };

  static styles = css`
    :host {
      display: inline-block;
      width: auto;
      max-width: 100%;
      font-family: inherit;
      vertical-align: middle;
    }

    .control {
      box-sizing: border-box;
      width: 100%;
      min-height: var(--cr-dialog-control-height, var(--cr-toolbar-control-height));
      padding: 0 0.85rem;
      border: 1px solid var(--cr-border-subtle);
      border-radius: var(--cr-radius-sm, 4px);
      background: var(--cr-control-idle-bg);
      color: var(--cr-text);
      font-size: var(--cr-dialog-button-size, var(--cr-font-size-legacy-082));
      line-height: 1.2;
      font-family: inherit;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.3rem;
      white-space: var(--cr-button-white-space, nowrap);
      overflow-wrap: anywhere;
    }

    :host([size='small']) { display: inline-flex; }

    :host([size='small']) .control {
      min-height: 1.5rem;
      padding-inline: var(--cr-space-2);
      font-size: var(--cr-font-size-xs);
      gap: var(--cr-space-1);
    }

    :host([size='small']) ::slotted(.mdi) { font-size: var(--cr-font-size-md); }

    .control:hover {
      background: var(--cr-hover);
      border-color: var(--cr-border-strong);
    }

    .control:active:not(:disabled) {
      transform: scale(0.96);
      filter: brightness(0.88);
    }

    .control {
      transition: transform 80ms ease, filter 80ms ease, background 120ms ease;
    }

    .control:focus {
      outline: none;
      border-color: var(--cr-input-focus-border);
    }

    :host([variant='primary']) .control {
      background: var(--cr-primary);
      color: var(--cr-text-inverse);
      border-color: var(--cr-primary-hover);
    }

    :host([variant='primary']) .control:hover {
      background: var(--cr-primary-hover);
    }

    :host([variant='danger']) .control {
      background: var(--cr-danger-bg);
      color: var(--cr-danger-text);
      border-color: var(--cr-danger-border);
    }

    :host([variant='danger']) .control:hover {
      background: var(--cr-danger-hover);
    }

    :host([disabled]) .control {
      opacity: 0.55;
      cursor: not-allowed;
    }

    ::slotted(.mdi) {
      font-size: 1rem;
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
    this.variant = 'secondary';
    this.disabled = false;
    this.ariaLabel = '';
    this.title = '';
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
        aria-label=${this.ariaLabel || ''}
        title=${this.title || ''}
      >
        <slot></slot>
      </button>
    `;
  }
}

if (!customElements.get('cr-bar-button')) {
  customElements.define('cr-bar-button', CrBarButton);
}

export { CrBarButton };
