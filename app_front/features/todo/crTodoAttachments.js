import { LitElement, css, html, nothing } from 'lit';
import { deleteTodoAttachment, postTodoAttachment, todoAttachmentSrc } from '../../core/api/index.js';
import { t } from '../../i18n/index.js';
import { crConfirm } from '../../lib/crDialogs.js';
import { getTodoWorkspaceFolder } from './todoWorkspaceScope.js';
import { TODO_ATTACHMENTS_UI_MAX, TODO_ATTACHMENT_UI_MAX_BYTES, imageFilesFrom, planAttachmentUpload } from './todoAttachmentFiles.js';
import '../../components/ui/cr-bar-button.js';
import '../../components/ui/cr-dialog.js';

/**
 * Image attachments of one todo: thumbnail strip, upload (file picker, paste,
 * drag-and-drop), lightbox preview and delete. Emits
 * `cr-todo-attachments-change` with `{ id, attachments, updatedAt }` after the
 * server accepted a change so the panel can update its in-memory row.
 */
class CrTodoAttachments extends LitElement {
  static properties = {
    item: { type: Object },
    busy: { state: true },
    error: { state: true },
    dragOver: { state: true },
    preview: { state: true },
  };

  static styles = css`
    :host { display: block; margin-top: var(--cr-space-3); color: var(--cr-text); font-size: var(--cr-font-size-sm); }
    .head { display: flex; align-items: center; justify-content: space-between; gap: var(--cr-space-2); margin-bottom: var(--cr-space-2); }
    .title { font-size: var(--cr-font-size-xs); text-transform: uppercase; letter-spacing: 0.04em; color: var(--cr-text-muted); }
    .zone {
      border: 1px dashed var(--cr-border-strong); border-radius: var(--cr-radius-md);
      padding: var(--cr-space-2); transition: border-color var(--cr-transition), background var(--cr-transition);
    }
    .zone[data-over] { border-color: var(--cr-accent); background: var(--cr-surface); }
    .strip { display: flex; flex-wrap: wrap; gap: var(--cr-space-2); }
    .thumb { position: relative; width: 5rem; height: 5rem; border-radius: var(--cr-radius-sm); overflow: hidden; border: 1px solid var(--cr-border-strong); background: var(--cr-bg); }
    .thumb button.open { all: unset; cursor: zoom-in; display: block; width: 100%; height: 100%; }
    .thumb button.open:focus-visible { outline: 1px solid var(--cr-accent); outline-offset: -2px; }
    .thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .thumb button.remove {
      all: unset; position: absolute; top: 2px; right: 2px; width: 1.25rem; height: 1.25rem; border-radius: 50%;
      display: grid; place-items: center; cursor: pointer; background: var(--cr-bg); color: var(--cr-text); opacity: 0.85;
      font-size: var(--cr-font-size-sm); line-height: 1;
    }
    .thumb button.remove:hover, .thumb button.remove:focus-visible { color: var(--cr-error); opacity: 1; outline: 1px solid var(--cr-error); }
    .hint { color: var(--cr-text-muted); margin: var(--cr-space-1) 0 0; font-size: var(--cr-font-size-xs); }
    .error { color: var(--cr-error); margin: var(--cr-space-1) 0 0; }
    input[type='file'] { display: none; }
  `;

  constructor() {
    super();
    /** @type {Record<string, any> | null} */
    this.item = null;
    this.busy = false;
    this.error = '';
    this.dragOver = false;
    /** @type {Record<string, any> | null} */
    this.preview = null;
    this._todoId = '';
    /** @type {(HTMLElement & { heading: string, show: () => void, hide: () => void }) | null} */
    this._lightbox = null;
    this._confirming = false;
    this._onPaste = (/** @type {ClipboardEvent} */ e) => this._handlePaste(e);
    this._onLangChanged = () => this.requestUpdate();
  }

  connectedCallback() {
    super.connectedCallback();
    document.addEventListener('paste', this._onPaste);
    window.addEventListener('cr-lang-changed', this._onLangChanged);
  }

  disconnectedCallback() {
    document.removeEventListener('paste', this._onPaste);
    window.removeEventListener('cr-lang-changed', this._onLangChanged);
    this._closeLightbox();
    super.disconnectedCallback();
  }

  willUpdate() {
    const id = String(this.item?.id || '');
    if (id !== this._todoId) {
      this._todoId = id;
      this.error = '';
      this.preview = null;
      this.dragOver = false;
    }
  }

  /** @returns {Array<Record<string, any>>} */
  get attachments() {
    return Array.isArray(this.item?.attachments) ? this.item.attachments.filter((row) => row && row.id) : [];
  }

  /** Paste anywhere while the editor holding this strip is open uploads clipboard images. */
  _handlePaste(/** @type {ClipboardEvent} */ e) {
    if (!this.item?.id || !this.isConnected) return;
    const dialog = this.closest('cr-dialog');
    if (dialog && !(/** @type {any} */ (dialog).open)) return;
    const files = imageFilesFrom(e.clipboardData);
    if (!files.length) return;
    // Plain text keeps pasting normally; only image content is taken over.
    e.preventDefault();
    void this._upload(files);
  }

  /** @param {DragEvent} e */
  _onDragOver(e) {
    if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    this.dragOver = true;
  }

  _onDragLeave() {
    this.dragOver = false;
  }

  /** @param {DragEvent} e */
  _onDrop(e) {
    this.dragOver = false;
    const files = imageFilesFrom(e.dataTransfer);
    if (!files.length) return;
    e.preventDefault();
    void this._upload(files);
  }

  _pickFiles() {
    const input = /** @type {HTMLInputElement | null} */ (this.renderRoot.querySelector('input[type="file"]'));
    input?.click();
  }

  /** @param {Event} e */
  _onFileInput(e) {
    const input = /** @type {HTMLInputElement} */ (e.target);
    const files = Array.from(input.files || []).filter((file) => String(file.type || '').startsWith('image/'));
    input.value = '';
    if (files.length) void this._upload(files);
  }

  /**
   * Uploads one file at a time so a refused image (format, size, limit) does
   * not drop the ones before it.
   *
   * @param {File[]} files
   */
  async _upload(files) {
    const id = String(this.item?.id || '');
    if (!id || this.busy) return;
    const plan = planAttachmentUpload(files, this.attachments.length);
    if (plan.error === 'limit') {
      this.error = t('todo.attachments.limitReached', { max: TODO_ATTACHMENTS_UI_MAX });
      return;
    }
    if (plan.error === 'size') {
      this.error = t('todo.attachments.tooLarge', { name: plan.file?.name || 'image', max: TODO_ATTACHMENT_UI_MAX_BYTES / 1024 / 1024 });
      return;
    }
    const accepted = plan.accepted;
    this.busy = true;
    this.error = plan.truncated ? t('todo.attachments.limitReached', { max: TODO_ATTACHMENTS_UI_MAX }) : '';
    const folder = getTodoWorkspaceFolder();
    try {
      for (const file of accepted) {
        const data = await postTodoAttachment(id, file, folder);
        if (!data?.ok) {
          this.error = t('todo.attachments.uploadFailed', { detail: data?.error || '' });
          break;
        }
        this._emitChange(id, data);
      }
    } catch (err) {
      this.error = t('todo.attachments.uploadFailed', { detail: /** @type {Error} */ (err)?.message || '' });
    } finally {
      this.busy = false;
    }
  }

  /** @param {Record<string, any>} meta */
  async _remove(meta) {
    const id = String(this.item?.id || '');
    if (!id || this.busy) return;
    this._confirming = true;
    let ok = false;
    try {
      ok = await crConfirm(t('todo.attachments.confirmRemove', { name: meta.filename || '' }), {
        heading: t('todo.attachments.removeHeading'),
        confirmLabel: t('todo.attachments.remove'),
        danger: true,
      });
    } finally {
      this._confirming = false;
    }
    if (!ok) return;
    this.busy = true;
    this.error = '';
    try {
      const data = await deleteTodoAttachment(id, meta.id, getTodoWorkspaceFolder());
      if (!data?.ok) this.error = t('todo.attachments.removeFailed', { detail: data?.error || '' });
      else {
        if (this.preview?.id === meta.id) this.preview = null;
        this._emitChange(id, data);
      }
    } catch (err) {
      this.error = t('todo.attachments.removeFailed', { detail: /** @type {Error} */ (err)?.message || '' });
    } finally {
      this.busy = false;
    }
  }

  /**
   * @param {string} id
   * @param {Record<string, any>} data server response
   */
  _emitChange(id, data) {
    // Keep metadata only; absolute paths are for agents, not the browser state.
    const attachments = (Array.isArray(data.attachments) ? data.attachments : [])
      .map(({ path: _path, url: _url, ...meta }) => meta);
    this.dispatchEvent(new CustomEvent('cr-todo-attachments-change', {
      detail: { id, attachments, updatedAt: String(data.updatedAt || '') },
      bubbles: true,
      composed: true,
    }));
  }

  /** @param {Record<string, any>} meta */
  _src(meta) {
    return todoAttachmentSrc(String(this.item?.id || ''), meta.id, getTodoWorkspaceFolder());
  }

  /** @param {Record<string, any>} meta */
  _renderThumb(meta) {
    const name = String(meta.filename || '');
    return html`
      <div class="thumb">
        <button type="button" class="open" title=${name} aria-label=${t('todo.attachments.open', { name })}
          @click=${() => { this.preview = meta; }}>
          <img src=${this._src(meta)} alt=${name} loading="lazy" />
        </button>
        <button type="button" class="remove" ?disabled=${this.busy}
          title=${t('todo.attachments.remove')} aria-label=${t('todo.attachments.removeNamed', { name })}
          @click=${() => this._remove(meta)}>×</button>
      </div>
    `;
  }

  updated() {
    this._syncLightbox();
  }

  /**
   * The lightbox lives on document.body: the editor's cr-dialog box keeps a
   * transform from its open animation, which would clip a nested fixed overlay.
   */
  _syncLightbox() {
    const meta = this.preview && this.attachments.find((row) => row.id === this.preview?.id);
    if (!meta) {
      this._closeLightbox();
      return;
    }
    if (!this._lightbox) {
      const dialog = /** @type {HTMLElement & { heading: string, show: () => void, hide: () => void, open: boolean }} */ (
        document.createElement('cr-dialog'));
      dialog.className = 'todo-attachment-lightbox';
      dialog.style.setProperty('--cr-dialog-max-width', '64rem');
      dialog.addEventListener('cr-dialog-close', () => {
        if (this._lightbox === dialog) this._lightbox = null;
        dialog.remove();
        window.removeEventListener('keydown', this._onLightboxKey, true);
        this.preview = null;
      });
      document.body.appendChild(dialog);
      this._lightbox = dialog;
      // Capture phase: Escape must close only the lightbox, not the editor below it.
      window.addEventListener('keydown', this._onLightboxKey, true);
      dialog.show();
    }
    const dialog = this._lightbox;
    dialog.heading = String(meta.filename || t('todo.attachments.title'));
    const size = meta.width && meta.height ? `${meta.width}×${meta.height} · ` : '';
    const kb = meta.bytes ? `${Math.max(1, Math.round(Number(meta.bytes) / 1024))} KB` : '';
    const img = document.createElement('img');
    img.src = this._src(meta);
    img.alt = String(meta.filename || '');
    img.style.cssText = 'display:block;max-width:100%;max-height:75vh;margin:0 auto;object-fit:contain;';
    const info = document.createElement('div');
    info.style.cssText = 'color:var(--cr-text-muted);font-size:var(--cr-font-size-xs);margin-top:var(--cr-space-2);overflow-wrap:anywhere;';
    info.textContent = `${size}${kb}`;
    const remove = document.createElement('cr-bar-button');
    remove.setAttribute('slot', 'actions');
    remove.setAttribute('variant', 'danger');
    remove.textContent = t('todo.attachments.remove');
    remove.addEventListener('click', () => { void this._remove(meta); });
    const close = document.createElement('cr-bar-button');
    close.setAttribute('slot', 'actions');
    close.setAttribute('variant', 'secondary');
    close.textContent = t('common.close');
    close.addEventListener('click', () => dialog.hide());
    dialog.replaceChildren(img, info, remove, close);
  }

  _onLightboxKey = (/** @type {KeyboardEvent} */ e) => {
    // While the delete confirmation is open, Escape belongs to that dialog.
    if (e.key !== 'Escape' || !this._lightbox || this._confirming) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    this._lightbox.hide();
  };

  _closeLightbox() {
    const dialog = this._lightbox;
    if (!dialog) return;
    this._lightbox = null;
    window.removeEventListener('keydown', this._onLightboxKey, true);
    dialog.remove();
  }

  render() {
    if (!this.item?.id) return nothing;
    const rows = this.attachments;
    const full = rows.length >= TODO_ATTACHMENTS_UI_MAX;
    return html`
      <div class="head">
        <span class="title">${t('todo.attachments.title')} (${rows.length}/${TODO_ATTACHMENTS_UI_MAX})</span>
        <cr-bar-button variant="secondary" ?disabled=${this.busy || full} @click=${() => this._pickFiles()}>
          ${this.busy ? t('todo.attachments.uploading') : t('todo.attachments.add')}
        </cr-bar-button>
        <input type="file" accept="image/*" multiple @change=${(/** @type {Event} */ e) => this._onFileInput(e)} />
      </div>
      <div class="zone" ?data-over=${this.dragOver}
        @dragover=${(/** @type {DragEvent} */ e) => this._onDragOver(e)}
        @dragleave=${() => this._onDragLeave()}
        @drop=${(/** @type {DragEvent} */ e) => this._onDrop(e)}>
        ${rows.length ? html`<div class="strip">${rows.map((meta) => this._renderThumb(meta))}</div>` : nothing}
        <p class="hint">${t('todo.attachments.hint')}</p>
      </div>
      ${this.error ? html`<p class="error" role="alert">${this.error}</p>` : nothing}
    `;
  }
}

if (!customElements.get('cr-todo-attachments')) customElements.define('cr-todo-attachments', CrTodoAttachments);
export { CrTodoAttachments };
