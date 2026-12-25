import { LitElement, html, nothing } from 'lit';
import { closeAllOpenDropdowns, initDropdown } from '../../lib/dropdown.js';
import { haptic } from '../../lib/haptics.js';
import './cr-dropdown-menu.scss';

/**
 * @typedef {{
 *   checked: boolean,
 *   disabled?: boolean,
 *   ariaLabel?: string,
 *   title?: string,
 * }} CrDropdownMenuTrailingCheckbox
 */

/**
 * @typedef {{
 *   kind?: 'option' | 'checkbox' | 'radio' | 'heading' | 'divider',
 *   value?: string,
 *   label?: string,
 *   description?: string,
 *   count?: number | string | null,
 *   icon?: string,
 *   leading?: HTMLElement | (() => unknown),
 *   selected?: boolean,
 *   checked?: boolean,
 *   disabled?: boolean,
 *   title?: string,
 *   ariaLabel?: string,
 *   group?: string,
 *   rowClass?: string,
 *   dataset?: Record<string, string>,
 *   trailingCheckbox?: CrDropdownMenuTrailingCheckbox | null,
 * }} CrDropdownMenuItem
 */

/**
 * Reusable overlay dropdown menu primitive.
 * Supports option lists (with leading icon/marker, description, count and selection check),
 * multi-select checkboxes, radio rows, section headings and dividers.
 * Uses light DOM so global MDI icons, cr-checkbox and custom markers render natively.
 */
class CrDropdownMenu extends LitElement {
  static properties = {
    items: { attribute: false },
    value: { type: String },
    roleType: { type: String, attribute: 'role-type' },
    ariaLabel: { type: String, attribute: 'aria-label' },
    emptyText: { type: String, attribute: 'empty-text' },
    showCheck: { type: Boolean, attribute: 'show-check' },
    closeOnSelect: { type: Boolean, attribute: 'close-on-select' },
    placement: { type: String },
    minWidthPx: { type: Number, attribute: 'min-width-px' },
    maxHeightPx: { type: Number, attribute: 'max-height-px' },
    matchTriggerWidth: { type: Boolean, attribute: 'match-trigger-width' },
    triggerKeyboardNavigation: { type: Boolean, attribute: 'trigger-keyboard-navigation' },
    focusSelectedOnOpen: { type: Boolean, attribute: 'focus-selected-on-open' },
    hapticOnSelect: { type: Boolean, attribute: 'haptic-on-select' },
    density: { type: String, reflect: true },
  };

  createRenderRoot() { return this; }

  constructor() {
    super();
    /** @type {CrDropdownMenuItem[]} */
    this.items = [];
    this.value = '';
    /** @type {'menu' | 'listbox'} */
    this.roleType = 'menu';
    this.ariaLabel = '';
    this.emptyText = '';
    this.showCheck = true;
    this.closeOnSelect = true;
    this.placement = 'bottom-start';
    this.embedded = false;
    this.minWidthPx = 220;
    this.maxHeightPx = 320;
    this.matchTriggerWidth = false;
    this.triggerKeyboardNavigation = true;
    this.optionSelector = '';
    this.focusSelectedOnOpen = false;
    this.hapticOnSelect = false;
    this.density = 'compact';
    this.dropdown = null;
    this.trigger = null;
    this.openRevision = 0;
    this.opening = false;
    this.onLanguageChange = () => this.requestUpdate();
    this.addEventListener('keydown', (event) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.close('escape');
      } else if (event.key === 'Tab' && !this.embedded) {
        this.close('tab');
      }
    });
  }

  connectedCallback() {
    super.connectedCallback();
    this.hidden = true;
    window.addEventListener('cr-lang-changed', this.onLanguageChange);
  }

  disconnectedCallback() {
    this.close();
    this.dropdown?.destroy();
    this.dropdown = null;
    this.trigger = null;
    window.removeEventListener('cr-lang-changed', this.onLanguageChange);
    super.disconnectedCallback();
  }

  isOpen() { return this.opening || this.dropdown?.isOpen() === true; }

  close(reason = '') {
    this.openRevision += 1;
    this.opening = false;
    this.dropdown?.close(reason);
  }

  /**
   * Open the menu anchored to `trigger` (including a native button inside a shadow root).
   * @param {HTMLElement} trigger
   */
  async show(trigger) {
    const revision = ++this.openRevision;
    this.opening = true;
    await this.updateComplete;
    if (revision !== this.openRevision || !this.isConnected) return;
    if (this.trigger !== trigger || !this.dropdown) {
      this.dropdown?.destroy();
      this.trigger = trigger;
      trigger.setAttribute('aria-haspopup', this.roleType === 'listbox' ? 'listbox' : 'menu');
      if (this.id) trigger.setAttribute('aria-controls', this.id);
      this.dropdown = initDropdown({
        triggerEl: trigger,
        embedded: this.embedded,
        floatingEl: this,
        compact: true,
        placement: this.placement,
        minWidthPx: this.minWidthPx,
        maxHeightPx: this.maxHeightPx,
        matchTriggerWidth: this.matchTriggerWidth,
        triggerKeyboardNavigation: this.triggerKeyboardNavigation,
        optionSelector: this.optionSelector,
        onOpen: () => {
          this.dispatchEvent(new CustomEvent('cr-menu-open', { bubbles: true, composed: true }));
          if (!this.focusSelectedOnOpen) return;
          requestAnimationFrame(() => {
            if (!this.dropdown?.isOpen()) return;
            const option = this.querySelector('[aria-selected="true"]')
              || this.querySelector('[aria-checked="true"]')
              || this.querySelector(':is([role="option"], [role="menuitemradio"], [role="menuitem"]):not([disabled])');
            if (option instanceof HTMLElement) {
              option.focus({ preventScroll: true });
              option.scrollIntoView({ block: 'nearest' });
            }
          });
        },
        onClose: (reason) => {
          if (reason === 'escape' || (reason === 'select' && this.focusSelectedOnOpen)) {
            this.trigger?.focus({ preventScroll: true });
          }
          this.dispatchEvent(new CustomEvent('cr-menu-close', { detail: { reason }, bubbles: true, composed: true }));
        },
      });
    }
    this.opening = false;
    closeAllOpenDropdowns();
    this.dropdown.open();
  }

  /**
   * Toggle the menu anchored to `trigger`.
   * @param {HTMLElement} trigger
   */
  toggle(trigger) {
    if (this.isOpen()) {
      this.close();
      return;
    }
    void this.show(trigger);
  }

  /** @param {CrDropdownMenuItem} item */
  _onSelectItem(item) {
    if (item.disabled) return;
    const value = String(item.value ?? '');
    if (this.closeOnSelect) this.close('select');
    if (this.hapticOnSelect && value !== this.value) haptic('tick');
    this.dispatchEvent(new CustomEvent('cr-menu-select', {
      detail: { value, item },
      bubbles: true,
      composed: true,
    }));
  }

  /**
   * @param {CrDropdownMenuItem} item
   * @param {Event} event
   */
  _onToggleCheckbox(item, event) {
    event.stopPropagation();
    const box = /** @type {any} */ (event.currentTarget);
    const checked = box?.checked === true;
    const value = String(item.value ?? '');
    this.dispatchEvent(new CustomEvent('cr-menu-toggle', {
      detail: { value, checked, item },
      bubbles: true,
      composed: true,
    }));
  }

  /** @param {CrDropdownMenuItem} item */
  _renderLeading(item) {
    if (typeof item.leading === 'function') {
      return html`<span class="cr-menu-leading">${item.leading()}</span>`;
    }
    if (item.leading) {
      return html`<span class="cr-menu-leading">${item.leading}</span>`;
    }
    if (item.icon) {
      return html`<span class="cr-menu-leading"><span class=${`mdi ${item.icon}`} aria-hidden="true"></span></span>`;
    }
    return nothing;
  }

  /** @param {CrDropdownMenuItem} item */
  _renderCount(item) {
    if (item.count === undefined || item.count === null || item.count === '') return nothing;
    return html`<span class="cr-menu-count" aria-hidden="true">${item.count}</span>`;
  }

  /** @param {CrDropdownMenuItem} item */
  _renderItem(item) {
    const kind = item.kind || 'option';
    if (kind === 'divider') {
      return html`<div class="cr-menu-divider" role="separator"></div>`;
    }
    if (kind === 'heading') {
      return html`<div class="cr-menu-heading" role="presentation">${item.label || ''}</div>`;
    }
    if (kind === 'checkbox') {
      const checked = item.checked === true;
      const rowCls = ['cr-menu-row', 'cr-menu-row--checkbox', item.rowClass || ''].filter(Boolean).join(' ');
      return html`<div class=${rowCls} title=${item.title || nothing}>
        <cr-checkbox
          .checked=${checked}
          ?disabled=${item.disabled === true}
          aria-label=${item.ariaLabel || item.label || ''}
          @cr-change=${(/** @type {Event} */ e) => this._onToggleCheckbox(item, e)}
        ><span>${item.label || ''}</span></cr-checkbox>
        ${this._renderCount(item)}
      </div>`;
    }
    if (kind === 'radio') {
      const checked = item.checked !== undefined ? item.checked === true : String(item.value ?? '') === this.value;
      const rowCls = ['cr-menu-row', 'cr-menu-row--radio', item.rowClass || ''].filter(Boolean).join(' ');
      return html`<button
        type="button"
        class=${rowCls}
        role="menuitemradio"
        aria-checked=${checked ? 'true' : 'false'}
        aria-label=${item.ariaLabel || item.label || ''}
        title=${item.title || nothing}
        ?disabled=${item.disabled === true}
        data-value=${String(item.value ?? '')}
        data-sort-mode=${item.dataset?.sortMode || nothing}
        @click=${() => this._onSelectItem(item)}
      >
        <span class="cr-radio-mark" aria-hidden="true"></span>
        <span class="cr-menu-copy">
          <span class="cr-menu-label">${item.label || ''}</span>
          ${item.description ? html`<span class="cr-menu-description">${item.description}</span>` : nothing}
        </span>
        ${this._renderCount(item)}
      </button>`;
    }
    const selected = item.selected !== undefined ? item.selected === true : String(item.value ?? '') === this.value;
    const role = this.roleType === 'listbox' ? 'option' : 'menuitem';
    const trailingCheckbox = item.trailingCheckbox && typeof item.trailingCheckbox === 'object'
      ? item.trailingCheckbox
      : null;
    if (trailingCheckbox) {
      const rowCls = [
        'cr-menu-row',
        'cr-menu-row--option',
        'cr-menu-row--with-trailing-checkbox',
        item.rowClass || '',
      ].filter(Boolean).join(' ');
      return html`<div class=${rowCls} data-value=${String(item.value ?? '')}>
        <button
          type="button"
          class="cr-menu-option-main"
          role=${role}
          aria-selected=${this.roleType === 'listbox' ? (selected ? 'true' : 'false') : nothing}
          aria-label=${item.ariaLabel || item.label || ''}
          title=${item.title || item.label || nothing}
          ?disabled=${item.disabled === true}
          data-value=${String(item.value ?? '')}
          @click=${() => this._onSelectItem(item)}
        >
          ${this._renderLeading(item)}
          <span class="cr-menu-copy">
            <span class="cr-menu-label">${item.label || ''}</span>
            ${item.description ? html`<span class="cr-menu-description">${item.description}</span>` : nothing}
          </span>
          ${this._renderCount(item)}
          ${this.showCheck ? html`<span class="mdi mdi-check cr-menu-check" aria-hidden="true"></span>` : nothing}
        </button>
        <cr-checkbox
          class="cr-menu-trailing-checkbox"
          .checked=${trailingCheckbox.checked === true}
          ?disabled=${trailingCheckbox.disabled === true || item.disabled === true}
          aria-label=${trailingCheckbox.ariaLabel || item.label || ''}
          title=${trailingCheckbox.title || nothing}
          @click=${(/** @type {Event} */ e) => e.stopPropagation()}
          @cr-change=${(/** @type {Event} */ e) => this._onToggleCheckbox(item, e)}
        ></cr-checkbox>
      </div>`;
    }
    const rowCls = ['cr-menu-row', 'cr-menu-row--option', item.rowClass || ''].filter(Boolean).join(' ');
    return html`<button
      type="button"
      class=${rowCls}
      role=${role}
      aria-selected=${this.roleType === 'listbox' ? (selected ? 'true' : 'false') : nothing}
      aria-label=${item.ariaLabel || item.label || ''}
      title=${item.title || item.label || nothing}
      ?disabled=${item.disabled === true}
      data-value=${String(item.value ?? '')}
      @click=${() => this._onSelectItem(item)}
    >
      ${this._renderLeading(item)}
      <span class="cr-menu-copy">
        <span class="cr-menu-label">${item.label || ''}</span>
        ${item.description ? html`<span class="cr-menu-description">${item.description}</span>` : nothing}
      </span>
      ${this._renderCount(item)}
      ${this.showCheck ? html`<span class="mdi mdi-check cr-menu-check" aria-hidden="true"></span>` : nothing}
    </button>`;
  }

  /** @returns {CrDropdownMenuItem[]} */
  getRenderItems() {
    return Array.isArray(this.items) ? this.items : [];
  }

  /** @returns {string} */
  getListAriaLabel() {
    return this.ariaLabel || '';
  }

  /** @returns {string} */
  getEmptyText() {
    return this.emptyText || '';
  }

  render() {
    const items = this.getRenderItems();
    const role = this.roleType === 'listbox' ? 'listbox' : 'menu';
    const listLabel = this.getListAriaLabel();
    const emptyText = this.getEmptyText();
    return html`<div class="cr-menu-list" role=${role} aria-label=${listLabel || nothing}>
      ${items.length
        ? items.map((item) => this._renderItem(item))
        : (emptyText ? html`<p class="cr-menu-empty">${emptyText}</p>` : nothing)}
    </div>`;
  }
}

if (!customElements.get('cr-dropdown-menu')) customElements.define('cr-dropdown-menu', CrDropdownMenu);
export { CrDropdownMenu };
