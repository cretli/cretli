import { LitElement, css, html } from 'lit';
import { initDropdown } from '../../lib/dropdown.js';

/**
 * Select styled like the chat-bar-trigger (e.g. chat picker). Variants: sm | md | lg.
 * API: options = [{ value, label, disabled? }], value, disabled; event cr-change { detail.value }.
 */
class CrBarSelect extends LitElement {
  static properties = {
    value: { type: String, reflect: true },
    size: { type: String, reflect: true },
    disabled: { type: Boolean, reflect: true },
    placeholder: { type: String },
    ariaLabel: { type: String, attribute: 'aria-label' },
    options: { type: Array },
  };

  static styles = css`
    :host {
      display: inline-block;
      max-width: 100%;
      font-family: inherit;
      vertical-align: middle;
    }

    :host([disabled]) {
      opacity: 0.55;
      pointer-events: none;
    }

    .trigger {
      box-sizing: border-box;
      width: 100%;
      display: inline-flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      padding: 0 0.5rem;
      background: var(--cr-field-bg);
      color: var(--cr-text);
      border: 1px solid var(--cr-field-border);
      border-radius: var(--cr-radius-sm, 4px);
      font-size: var(--cr-dialog-field-size, var(--cr-font-size-sm));
      line-height: 1.2;
      cursor: pointer;
      font-family: inherit;
    }

    .trigger:hover {
      border-color: var(--cr-field-border-hover);
    }

    .trigger:focus {
      outline: none;
      border-color: var(--cr-field-focus-border);
    }

    .label {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
      text-align: left;
    }

    .arrow {
      flex-shrink: 0;
      display: inline-flex;
      width: var(--cr-select-chevron-size, 0.875rem);
      height: var(--cr-select-chevron-size, 0.875rem);
      opacity: 0.8;
      line-height: 1;
    }
    .arrow svg {
      display: block;
      width: 100%;
      height: 100%;
    }

    :host([size='sm']) .trigger {
      height: 1.5rem;
      min-width: 6.5rem;
      font-size: var(--cr-dialog-field-size, var(--cr-font-size-legacy-075));
      padding: 0 0.4rem;
    }

    :host([size='md']) .trigger,
    :host(:not([size])) .trigger {
      height: var(--cr-dialog-control-height, var(--cr-toolbar-control-height, 1.75rem));
      min-width: 8rem;
      font-size: var(--cr-dialog-field-size, var(--cr-font-size-sm));
    }

    :host([size='lg']) .trigger {
      height: var(--cr-dialog-control-height, 2rem);
      min-width: 10rem;
      font-size: var(--cr-dialog-field-size, var(--cr-font-size-legacy-09));
      padding: 0 0.55rem;
    }

    @media (max-width: 768px) {
      .trigger,
      :host([size='md']) .trigger,
      :host(:not([size])) .trigger,
      :host([size='lg']) .trigger {
        font-size: var(--cr-dialog-field-size, var(--cr-font-size-legacy-0875));
      }
    }
  `;

  constructor() {
    super();
    this.value = '';
    this.size = 'md';
    this.disabled = false;
    this.placeholder = '—';
    this.ariaLabel = '';
    this.options = [];
    this._dropdownApi = null;
    this._panel = null;
    this._listEl = null;
    this._triggerEl = null;
    this._dropdownReady = false;
  }

  connectedCallback() {
    super.connectedCallback();
    if (!this.size) this.size = 'md';
    // Moving a dialog to its portal disconnects its children after their first render.
    if (this.hasUpdated) void this.updateComplete.then(() => { if (this.isConnected) this._ensureDropdown(); });
  }

  disconnectedCallback() {
    this._destroyDropdown();
    super.disconnectedCallback();
  }

  firstUpdated() {
    this._ensureDropdown();
  }

  updated(changed) {
    if (!this._dropdownReady) return;
    if (changed.has('value')) {
      this._syncTriggerLabel();
      this._renderPanelItems();
    }
    if (changed.has('options')) {
      this._syncTriggerLabel();
      this._renderPanelItems();
    }
    if (changed.has('disabled') && this._triggerEl) {
      this._triggerEl.disabled = !!this.disabled;
    }
  }

  _labelForValue() {
    const opts = Array.isArray(this.options) ? this.options : [];
    const hit = opts.find((o) => o && String(o.value) === String(this.value));
    if (hit && hit.label) return String(hit.label);
    if (this.value) return String(this.value);
    return this.placeholder || '—';
  }

  _syncTriggerLabel() {
    // `.label` holds a Lit binding: writing its textContent here ejects the
    // part's marker nodes, and every later render throws instead of updating.
    // `value` and `options` are reactive, so Lit renders the text itself.
    if (this._triggerEl) this._triggerEl.title = this._labelForValue();
  }

  _escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  _renderPanelItems() {
    if (!this._listEl) return;
    const opts = Array.isArray(this.options) ? this.options : [];
    this._listEl.innerHTML = opts
      .map((opt) => {
        const val = opt?.value != null ? String(opt.value) : '';
        const label = opt?.label != null ? String(opt.label) : val;
        const description = opt?.description != null ? String(opt.description).trim() : '';
        const selected = val === String(this.value);
        const optDisabled = opt?.disabled === true;
        const bodyHtml = description
          ? '<span class="cr-bar-select-item-body">' +
            '<span class="chat-list-item-title">' +
            this._escapeHtml(label) +
            '</span>' +
            '<span class="cr-bar-select-item-desc">' +
            this._escapeHtml(description) +
            '</span></span>'
          : '<span class="chat-list-item-title">' +
            this._escapeHtml(label) +
            '</span>';
        return (
          '<li class="chat-list-item cr-bar-select-item' +
          (selected ? ' is-active' : '') +
          (optDisabled ? ' is-disabled' : '') +
          (description ? ' has-description' : '') +
          '" role="option" tabindex="-1" data-value="' +
          this._escapeHtml(val) +
          '" aria-selected="' +
          (selected ? 'true' : 'false') +
          '"' +
          (optDisabled ? ' aria-disabled="true"' : '') +
          '>' +
          bodyHtml +
          '</li>'
        );
      })
      .join('');

    this._listEl.querySelectorAll('.cr-bar-select-item').forEach((item) => {
      item.addEventListener('click', () => {
        if (item.getAttribute('aria-disabled') === 'true') return;
        const next = item.getAttribute('data-value') || '';
        this._selectValue(next);
      });
    });
  }

  _selectValue(nextValue) {
    if (this.disabled) return;
    const normalized = nextValue != null ? String(nextValue) : '';
    if (normalized === String(this.value)) {
      this.closeDropdown('select');
      return;
    }
    this.value = normalized;
    this._syncTriggerLabel();
    this._renderPanelItems();
    this.closeDropdown('select');
    this.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    this.dispatchEvent(
      new CustomEvent('cr-change', {
        detail: { value: normalized },
        bubbles: true,
        composed: true,
      })
    );
  }

  _destroyDropdown() {
    if (this._dropdownApi) {
      this._dropdownApi.destroy();
      this._dropdownApi = null;
    }
    if (this._panel) {
      this._panel.remove();
      this._panel = null;
    }
    this._listEl = null;
    this._triggerEl = null;
    this._dropdownReady = false;
  }

  _ensureDropdown() {
    if (this._dropdownReady) return;
    this._triggerEl = this.shadowRoot?.querySelector('.trigger');
    if (!this._triggerEl) return;

    this._panel = document.createElement('div');
    this._panel.className = 'chat-list-modal cr-bar-select-modal';
    this._panel.hidden = true;
    this._panel.innerHTML =
      '<div class="chat-list-panel dropdown-panel--compact">' +
      '<ul class="chat-list-items cr-bar-select-items" role="listbox"></ul>' +
      '</div>';
    document.body.appendChild(this._panel);
    this._listEl = this._panel.querySelector('.cr-bar-select-items');

    this._dropdownApi = initDropdown({
      triggerEl: this._triggerEl,
      floatingEl: this._panel,
      compact: true,
      placement: 'bottom-start',
      matchTriggerWidth: true,
      offsetPx: 6,
      viewportPadding: 8,
      minWidthPx: 140,
      maxHeightPx: 280,
      onOpen: () => this._renderPanelItems(),
      onClose: (reason) => {
        if (reason === 'escape' || reason === 'select') this._triggerEl?.focus({ preventScroll: true });
      },
    });

    this._dropdownReady = true;
    this._syncTriggerLabel();
    this._renderPanelItems();
  }

  /** A fullscreen element or open popover is painted above the body, so the menu has to live inside it. */
  _mountPanel() {
    if (!this._panel) return;
    let host = null;
    for (const selector of [':fullscreen', ':popover-open']) {
      try { host ||= this.closest(selector); } catch { /* Selector unknown to this browser. */ }
    }
    host ||= document.body;
    if (this._panel.parentNode !== host) host.appendChild(this._panel);
  }

  openDropdown() {
    if (this.disabled) return;
    this._ensureDropdown();
    this._mountPanel();
    this._dropdownApi?.open();
  }

  closeDropdown(reason = '') {
    this._dropdownApi?.close(reason);
  }

  isDropdownOpen() {
    return this._dropdownApi?.isOpen() === true;
  }

  // Lit owns trigger listeners so moving the host cannot duplicate them.
  _handleTriggerClick(event) {
    event.preventDefault();
    event.stopPropagation();
    if (this.disabled) return;
    this._ensureDropdown();
    this._mountPanel();
    this._dropdownApi?.toggle();
  }

  _handleTriggerKeydown(event) {
    this._mountPanel(); // Arrow Down opens the menu without a click.
    if (event.key !== 'Enter' && event.key !== ' ') return;
    this._handleTriggerClick(event);
  }

  focus(options) {
    (/** @type {HTMLElement | null} */ (this._triggerEl))?.focus(options);
  }

  render() {
    return html`
      <button
        type="button"
        class="trigger"
        part="control"
        aria-haspopup="listbox"
        aria-expanded="false"
        aria-label=${this.ariaLabel || this._labelForValue()}
        ?disabled=${this.disabled}
        @click=${this._handleTriggerClick}
        @keydown=${this._handleTriggerKeydown}
      >
        <span class="label">${this._labelForValue()}</span>
        <span class="arrow" aria-hidden="true">
          <svg viewBox="0 0 24 24" focusable="false"><path fill="currentColor" d="M7.41 8.58L12 13.17l4.59-4.59L18 10l-6 6-6-6z" /></svg>
        </span>
      </button>
    `;
  }
}

if (!customElements.get('cr-bar-select')) {
  customElements.define('cr-bar-select', CrBarSelect);
}

export { CrBarSelect };
