/**
 * cr-emoji-picker — full Unicode emoji picker with search and category tabs (Lit, shadow DOM).
 *
 * Fires `cr-change` with `detail.value` when an emoji is picked, or '' when the
 * clear button is used. The full emoji dataset (`emojibase-data`) is lazy-loaded
 * on connect so initial SPA and login bundles stay small.
 */
import { LitElement, css, html, nothing } from 'lit';
import { getCurrentLang, t } from '../../i18n/index.js';
import { EMOJI_CATEGORY_DEFS, loadEmojiCatalog, searchEmojiCatalog } from './emojiCatalog.js';

export { EMOJI_CATEGORY_DEFS as EMOJI_CATEGORIES };

class CrEmojiPicker extends LitElement {
  static properties = {
    value: { type: String },
    _category: { state: true },
    _query: { state: true },
    _catalog: { state: true },
    _loading: { state: true },
    _loadError: { state: true },
    _hoveredLabel: { state: true },
  };

  static styles = css`
    :host {
      display: block;
      max-width: 100%;
      box-sizing: border-box;
      border: 1px solid var(--cr-field-border);
      border-radius: var(--cr-radius-sm);
      background: var(--cr-field-bg);
      padding: var(--cr-space-2);
    }
    .search-row {
      position: relative;
      display: flex;
      align-items: center;
      margin-bottom: var(--cr-space-2);
    }
    .search-input {
      box-sizing: border-box;
      width: 100%;
      height: var(--cr-control-height, 1.75rem);
      padding: 0 1.75rem 0 var(--cr-space-2);
      border: 1px solid var(--cr-field-border);
      border-radius: var(--cr-radius-sm);
      background: var(--cr-field-bg);
      color: var(--cr-text);
      font-family: var(--cr-font-ui);
      font-size: var(--cr-font-size-sm);
      outline: none;
      transition: border-color var(--cr-transition);
    }
    .search-input:hover {
      border-color: var(--cr-field-border-hover);
    }
    .search-input:focus {
      border-color: var(--cr-field-focus-border);
    }
    .search-input::placeholder {
      color: var(--cr-text-muted);
    }
    .search-input::-webkit-search-cancel-button {
      -webkit-appearance: none;
      appearance: none;
    }
    @media (max-width: 768px) {
      .search-input {
        font-size: 16px;
      }
    }
    .search-clear {
      position: absolute;
      right: 0.2rem;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 1.4rem;
      height: 1.4rem;
      padding: 0;
      border: 0;
      border-radius: var(--cr-radius-sm);
      background: transparent;
      color: var(--cr-text-muted);
      font-size: var(--cr-font-size-md);
      line-height: 1;
      cursor: pointer;
    }
    .search-clear:hover {
      background: var(--cr-hover);
      color: var(--cr-text);
    }
    .tabs {
      display: flex;
      gap: 2px;
      margin-bottom: var(--cr-space-2);
      overflow-x: auto;
      scrollbar-width: none;
    }
    .tabs::-webkit-scrollbar {
      display: none;
    }
    .tab, .emoji, .clear {
      font: inherit;
      color: var(--cr-text);
      background: transparent;
      border: 1px solid transparent;
      border-radius: var(--cr-radius-sm);
      cursor: pointer;
    }
    .tab, .emoji {
      font-family: 'Apple Color Emoji', 'Segoe UI Emoji', 'Segoe UI Symbol', 'Noto Color Emoji', var(--cr-font-ui);
    }
    .tab {
      flex: 1 0 2rem;
      min-width: 2rem;
      height: 2rem;
      font-size: var(--cr-font-size-lg);
      line-height: 1;
      padding: 0;
    }
    .tab[aria-selected='true'] {
      background: var(--cr-active);
      border-color: var(--cr-border-strong);
    }
    .grid-wrap {
      height: 13.5rem;
      overflow-y: auto;
      overscroll-behavior: contain;
      padding-right: 2px;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(2.25rem, 1fr));
      gap: 2px;
      align-content: start;
    }
    .emoji {
      height: 2.25rem;
      font-size: 1.3rem;
      line-height: 1;
      padding: 0;
    }
    .tab:hover, .emoji:hover, .clear:hover { background: var(--cr-hover); }
    .emoji[aria-pressed='true'] {
      background: var(--cr-active);
      border-color: var(--cr-accent);
    }
    .tab:focus-visible, .emoji:focus-visible, .clear:focus-visible, .search-clear:focus-visible {
      outline: 2px solid var(--cr-accent);
      outline-offset: 1px;
    }
    .empty {
      display: flex;
      align-items: center;
      justify-content: center;
      height: 100%;
      padding: var(--cr-space-3);
      box-sizing: border-box;
      text-align: center;
      font-size: var(--cr-font-size-sm);
      color: var(--cr-text-muted);
    }
    .footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--cr-space-2);
      margin-top: var(--cr-space-2);
    }
    .status {
      flex: 1 1 auto;
      min-width: 0;
      font-size: var(--cr-font-size-xs);
      color: var(--cr-text-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .clear {
      flex: 0 0 auto;
      font-size: var(--cr-font-size-sm);
      color: var(--cr-text-muted);
      padding: var(--cr-space-1) var(--cr-space-2);
      border-color: var(--cr-border-strong);
    }
  `;

  constructor() {
    super();
    this.value = '';
    this._category = EMOJI_CATEGORY_DEFS[0].id;
    this._query = '';
    /** @type {import('./emojiCatalog.js').EmojiCatalog | null} */
    this._catalog = null;
    this._loading = false;
    this._loadError = false;
    this._hoveredLabel = '';
    this._loadSeq = 0;
    this._onLangChanged = () => {
      void this._loadCatalog();
    };
  }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('cr-lang-changed', this._onLangChanged);
    void this._loadCatalog();
  }

  disconnectedCallback() {
    window.removeEventListener('cr-lang-changed', this._onLangChanged);
    super.disconnectedCallback();
  }

  async _loadCatalog() {
    const seq = ++this._loadSeq;
    this._loading = !this._catalog;
    this._loadError = false;
    try {
      const catalog = await loadEmojiCatalog(getCurrentLang());
      if (seq !== this._loadSeq) return;
      this._catalog = catalog;
      this._loading = false;
    } catch {
      if (seq !== this._loadSeq) return;
      this._loading = false;
      this._loadError = true;
    }
  }

  /** @param {string} value */
  _pick(value) {
    this.value = value;
    this.dispatchEvent(new CustomEvent('cr-change', { detail: { value }, bubbles: true, composed: true }));
  }

  /** @param {string} categoryId */
  _selectCategory(categoryId) {
    this._category = categoryId;
    this._query = '';
    this._hoveredLabel = '';
    const wrap = this.shadowRoot?.querySelector('.grid-wrap');
    if (wrap) wrap.scrollTop = 0;
  }

  /** @param {Event} event */
  _onSearchInput(event) {
    const input = /** @type {HTMLInputElement} */ (event.target);
    this._query = input.value;
    this._hoveredLabel = '';
    const wrap = this.shadowRoot?.querySelector('.grid-wrap');
    if (wrap) wrap.scrollTop = 0;
  }

  _clearSearch() {
    this._query = '';
    this._hoveredLabel = '';
    const input = /** @type {HTMLInputElement | null} */ (this.shadowRoot?.querySelector('.search-input'));
    if (input) input.focus();
  }

  render() {
    const searching = this._query.trim().length > 0;
    const activeCat = this._catalog?.categories.find((cat) => cat.id === this._category)
      || this._catalog?.categories[0]
      || null;
    const items = !this._catalog
      ? []
      : searching
        ? searchEmojiCatalog(this._catalog, this._query)
        : (activeCat?.emojis || []);

    const activeCategoryLabel = t(`emojiPicker.category.${activeCat?.id || this._category}`);
    const statusText = this._hoveredLabel
      || (searching
        ? t('emojiPicker.resultsCount', { count: items.length })
        : activeCategoryLabel);

    return html`
      <div class="search-row">
        <input
          type="search"
          class="search-input"
          .value=${this._query}
          placeholder=${t('emojiPicker.searchPlaceholder')}
          aria-label=${t('emojiPicker.searchPlaceholder')}
          autocomplete="off"
          spellcheck="false"
          @input=${this._onSearchInput}
        />
        ${this._query ? html`
          <button
            type="button"
            class="search-clear"
            aria-label=${t('emojiPicker.clearSearch')}
            title=${t('emojiPicker.clearSearch')}
            @click=${this._clearSearch}
          >&times;</button>
        ` : nothing}
      </div>
      <div class="tabs" role="tablist" aria-label=${t('emojiPicker.categories')}>
        ${EMOJI_CATEGORY_DEFS.map((cat) => html`
          <button
            type="button"
            class="tab"
            role="tab"
            aria-selected=${!searching && cat.id === (activeCat?.id || this._category) ? 'true' : 'false'}
            title=${t(`emojiPicker.category.${cat.id}`)}
            aria-label=${t(`emojiPicker.category.${cat.id}`)}
            @click=${() => this._selectCategory(cat.id)}
          >${cat.icon}</button>
        `)}
      </div>
      <div class="grid-wrap">
        ${this._loading ? html`
          <div class="empty">${t('emojiPicker.loading')}</div>
        ` : this._loadError ? html`
          <div class="empty">${t('emojiPicker.loadError')}</div>
        ` : items.length === 0 ? html`
          <div class="empty">${t('emojiPicker.noResults')}</div>
        ` : html`
          <div
            class="grid"
            role="listbox"
            aria-label=${searching ? t('emojiPicker.searchResults') : activeCategoryLabel}
            @pointerleave=${() => { this._hoveredLabel = ''; }}
          >
            ${items.map((item) => html`
              <button
                type="button"
                class="emoji"
                aria-pressed=${item.emoji === this.value ? 'true' : 'false'}
                aria-label=${item.label}
                title=${item.label}
                @pointerenter=${() => { this._hoveredLabel = item.label; }}
                @focus=${() => { this._hoveredLabel = item.label; }}
                @click=${() => this._pick(item.emoji)}
              >${item.emoji}</button>
            `)}
          </div>
        `}
      </div>
      <div class="footer">
        <span class="status">${statusText}</span>
        <button type="button" class="clear" @click=${() => this._pick('')}>${t('emojiPicker.clear')}</button>
      </div>
    `;
  }
}

if (!customElements.get('cr-emoji-picker')) customElements.define('cr-emoji-picker', CrEmojiPicker);
export { CrEmojiPicker };
