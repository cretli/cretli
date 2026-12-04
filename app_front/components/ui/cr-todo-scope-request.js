import { LitElement, html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import './cr-bar-button.js';

/**
 * Open scope proposal (`## Scope request` after a `needs_rescope` report) of a
 * todo. Light DOM so the editor styles apply. Unchecked files are kept per
 * component so a re-render of the card keeps the selection. Emits a bubbling
 * `todo-scope-request` event: `{ id, revision, action: 'accept' | 'reject', files? }`.
 */
class CrTodoScopeRequest extends LitElement {
  static properties = {
    todoId: { type: String },
    revision: { type: String },
    request: { attribute: false },
    _busy: { state: true },
  };

  constructor() {
    super();
    this.todoId = '';
    this.revision = '';
    this.request = null;
    this._busy = false;
    this._unchecked = new Set();
    this._uncheckedFor = '';
  }

  createRenderRoot() {
    return this;
  }

  connectedCallback() {
    super.connectedCallback();
    this._onLang = () => this.requestUpdate();
    window.addEventListener('cr-lang-changed', this._onLang);
  }

  disconnectedCallback() {
    window.removeEventListener('cr-lang-changed', this._onLang);
    super.disconnectedCallback();
  }

  get _files() {
    return Array.isArray(this.request?.files) ? this.request.files : [];
  }

  _selection() {
    if (this._uncheckedFor !== this.todoId) {
      this._uncheckedFor = this.todoId;
      this._unchecked = new Set();
    }
    return this._unchecked;
  }

  _decide(action) {
    const id = String(this.todoId || '');
    const files = this._files;
    if (!id || !files.length) return;
    const detail = { id, revision: String(this.revision || ''), action: action === 'reject' ? 'reject' : 'accept' };
    if (action === 'accept-selected') {
      const unchecked = this._selection();
      const picked = files.filter((file) => !unchecked.has(file));
      if (!picked.length) return;
      detail.files = picked;
    }
    if (this._busy) return;
    // The handler calls `done` when the request settles, which re-enables the controls.
    this._busy = true;
    detail.done = () => { this._busy = false; };
    this.dispatchEvent(new CustomEvent('todo-scope-request', { detail, bubbles: true, composed: true }));
  }

  _toggle(file, checked) {
    if (this._busy) return;
    const unchecked = this._selection();
    if (checked) unchecked.delete(file);
    else unchecked.add(file);
    this.requestUpdate();
  }

  render() {
    const request = this.request;
    const files = this._files;
    if (!files.length) return nothing;
    const unchecked = this._selection();
    const selected = files.filter((file) => !unchecked.has(file)).length;
    return html`
      <section class="todo-overview-card todo-scope-request todo-attention" aria-label=${t('todo.scopeRequestHeading')}>
        <div class="todo-overview-card-head"><strong>${t('todo.scopeRequestHeading')}</strong></div>
        <p class="cr-hint">${t('todo.scopeRequestHint')}</p>
        ${request.reason ? html`<p class="todo-scope-request-reason">${t('todo.scopeRequestReason')}: ${request.reason}</p>` : nothing}
        ${request.at ? html`<p class="cr-hint">${t('todo.scopeRequestAt')}: ${request.at}</p>` : nothing}
        <ul class="todo-scope-request-files">
          ${files.map((file) => html`
            <li>
              <label>
                <input type="checkbox" ?disabled=${this._busy} .checked=${!unchecked.has(file)} @change=${(e) => this._toggle(file, Boolean(e.target?.checked))} />
                <code>${file}</code>
              </label>
            </li>
          `)}
        </ul>
        <div class="todo-overview-card-actions">
          <cr-bar-button class="todo-scope-request-accept-all" ?disabled=${this._busy} @click=${() => this._decide('accept-all')}>${t('todo.scopeRequestAcceptAll')}</cr-bar-button>
          <cr-bar-button class="todo-scope-request-accept-selected" ?disabled=${this._busy || selected === 0} @click=${() => this._decide('accept-selected')}>${t('todo.scopeRequestAcceptSelected', { count: selected })}</cr-bar-button>
          <cr-bar-button class="todo-scope-request-reject" ?disabled=${this._busy} @click=${() => this._decide('reject')}>${t('todo.scopeRequestReject')}</cr-bar-button>
        </div>
      </section>
    `;
  }
}

if (!customElements.get('cr-todo-scope-request')) customElements.define('cr-todo-scope-request', CrTodoScopeRequest);
