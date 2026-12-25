/**
 * Reusable `<cr-file-preview>` element supporting CSV/TSV tables, PDF documents,
 * JSON/JSONL trees & tables, Markdown, syntax-highlighted code, media and
 * binary file download fallbacks.
 */
import { LitElement, html, nothing } from 'lit';
import '../../components/ui/cr-bar-input.js';
import { unsafeHTML } from 'lit/directives/unsafe-html.js';
import { t } from '../../i18n/index.js';
import { preloadMarkdown, renderMarkdownHtml } from '../render-markdown.js';
import { highlightToLines, markdownRenderer } from '../../features/files/services/highlight.js';
import { classifyFile, formatFileBytes, formatFileDisplayName } from './fileTypes.js';
import { filterCsvRows, parseCsv, sortCsvRows } from './csvParser.js';
import { parseJsonPreview } from './jsonParser.js';

const NBSP = '\u00A0';
const INITIAL_VISIBLE_ROWS = 200;
const ROW_PAGE_STEP = 300;
const HIGHLIGHT_MAX_CHARS = 300_000;
const JSON_TREE_MAX_NODES = 1200;

class CrFilePreview extends LitElement {
  static properties = {
    filePath: { type: String },
    fileName: { type: String },
    content: { type: String },
    encoding: { type: String },
    mediaType: { type: String },
    mediaUrl: { type: String },
    downloadUrl: { type: String },
    byteSize: { type: Number },
    compact: { type: Boolean },
    onMarkdownRendered: { attribute: false },
    onOpenImage: { attribute: false },
    _viewMode: { state: true },
    _delimiter: { state: true },
    _hasHeader: { state: true },
    _skipPreamble: { state: true },
    _searchQuery: { state: true },
    _sortCol: { state: true },
    _sortDir: { state: true },
    _visibleRows: { state: true },
    _mediaFailed: { state: true },
    _jsonExpandDepth: { state: true },
    _copied: { state: true },
    _mdReady: { state: true },
    _fullscreen: { state: true },
  };

  createRenderRoot() {
    return this;
  }

  constructor() {
    super();
    this.filePath = '';
    this.fileName = '';
    this.content = '';
    this.encoding = '';
    this.mediaType = '';
    this.mediaUrl = '';
    this.downloadUrl = '';
    this.byteSize = 0;
    this.compact = false;
    /** @type {((host: HTMLElement) => void) | null} */
    this.onMarkdownRendered = null;
    /** @type {((url: string, label: string) => void) | null} */
    this.onOpenImage = null;

    this._viewMode = 'auto';
    this._delimiter = 'auto';
    this._hasHeader = true;
    this._skipPreamble = true;
    this._searchQuery = '';
    this._sortCol = -1;
    /** @type {'asc'|'desc'} */
    this._sortDir = 'asc';
    this._visibleRows = INITIAL_VISIBLE_ROWS;
    this._mediaFailed = false;
    this._jsonExpandDepth = 2;
    this._copied = false;
    this._mdReady = false;
    this._fullscreen = false;
    /** @type {any} */
    this._cachedCsv = null;
    this._cachedCsvKey = '';
    /** @type {any} */
    this._cachedJson = null;
    this._cachedJsonKey = '';
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._copyTimer = null;
    this._onLangChanged = () => this.requestUpdate();
    this._onFullscreenChange = () => {
      this._fullscreen = document.fullscreenElement === this;
    };
  }

  connectedCallback() {
    super.connectedCallback();
    this.classList.add('cr-file-preview');
    window.addEventListener('cr-lang-changed', this._onLangChanged);
    document.addEventListener('fullscreenchange', this._onFullscreenChange);
  }

  disconnectedCallback() {
    window.removeEventListener('cr-lang-changed', this._onLangChanged);
    document.removeEventListener('fullscreenchange', this._onFullscreenChange);
    if (this._copyTimer) {
      clearTimeout(this._copyTimer);
      this._copyTimer = null;
    }
    this.stopMedia();
    super.disconnectedCallback();
  }

  stopMedia() {
    this.querySelectorAll('video, audio').forEach((node) => {
      const media = /** @type {HTMLMediaElement} */ (node);
      media.pause();
      media.removeAttribute('src');
      media.load();
    });
  }

  /** @param {Map<string, unknown>} changed */
  willUpdate(changed) {
    if (changed.has('filePath') || changed.has('content') || changed.has('mediaType') || changed.has('mediaUrl')) {
      const info = classifyFile(this.filePath || this.fileName, this.mediaType);
      this._delimiter = info.kind === 'tsv' ? '\t' : 'auto';
      this._hasHeader = true;
      this._skipPreamble = true;
      this._searchQuery = '';
      this._sortCol = -1;
      this._sortDir = 'asc';
      this._visibleRows = INITIAL_VISIBLE_ROWS;
      this._mediaFailed = false;
      this._jsonExpandDepth = 2;
      this._cachedCsv = null;
      this._cachedCsvKey = '';
      this._cachedJson = null;
      this._cachedJsonKey = '';
      if (info.kind === 'csv' || info.kind === 'tsv') {
        this._viewMode = 'table';
      } else if (info.kind === 'jsonl') {
        const parsed = this._getJsonParsed(info.kind);
        this._viewMode = parsed.ok ? (parsed.isTabular ? 'table' : 'tree') : 'raw';
      } else if (info.kind === 'json') {
        const parsed = this._getJsonParsed(info.kind);
        this._viewMode = parsed.ok ? 'tree' : 'raw';
      } else if (info.kind === 'markdown') {
        this._viewMode = 'parsed';
        void preloadMarkdown().then(() => {
          this._mdReady = true;
          this.requestUpdate();
        });
      } else if (info.kind === 'html') {
        this._viewMode = 'parsed';
      } else {
        this._viewMode = 'raw';
      }
    }
  }

  updated() {
    const info = classifyFile(this.filePath || this.fileName, this.mediaType);
    if (info.kind === 'markdown' && this._viewMode === 'parsed' && typeof this.onMarkdownRendered === 'function') {
      const mdEl = this.querySelector('.cr-file-preview-markdown');
      if (mdEl instanceof HTMLElement) this.onMarkdownRendered(mdEl);
    }
  }

  _getCsvParsed(ext) {
    const key = `${this._delimiter}\0${ext}\0${this.content}`;
    if (this._cachedCsv && this._cachedCsvKey === key) return this._cachedCsv;
    this._cachedCsv = parseCsv(this.content || '', { delimiter: this._delimiter, ext });
    this._cachedCsvKey = key;
    return this._cachedCsv;
  }

  _getJsonParsed(kind) {
    const key = `${kind}\0${this.content}`;
    if (this._cachedJson && this._cachedJsonKey === key) return this._cachedJson;
    this._cachedJson = parseJsonPreview(this.content || '', kind === 'jsonl' ? 'jsonl' : 'json');
    this._cachedJsonKey = key;
    return this._cachedJson;
  }

  async _copyRaw() {
    if (!this.content || !navigator?.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(this.content);
      this._copied = true;
      if (this._copyTimer) clearTimeout(this._copyTimer);
      this._copyTimer = setTimeout(() => {
        this._copied = false;
      }, 1600);
    } catch {
      // Clipboard write may be denied on insecure origins.
    }
  }

  _toggleSort(colIndex) {
    if (this._sortCol === colIndex) {
      if (this._sortDir === 'asc') {
        this._sortDir = 'desc';
      } else {
        this._sortCol = -1;
        this._sortDir = 'asc';
      }
    } else {
      this._sortCol = colIndex;
      this._sortDir = 'asc';
    }
  }

  _renderCode(text, pathForLang) {
    const raw = String(text ?? '');
    if (raw.length > HIGHLIGHT_MAX_CHARS) {
      return html`<pre class="cr-file-preview-raw-plain">${raw}</pre>`;
    }
    const lines = highlightToLines(raw, pathForLang || '');
    return html`<pre class="cr-file-preview-code-host"><code class="hljs files-preview-code-with-lines">${lines.map((line, idx) => html`<span class="files-preview-line"><span class="files-preview-line-no">${idx + 1}</span><span class="files-preview-line-code">${line.length ? unsafeHTML(line) : NBSP}</span></span>`)}</code></pre>`;
  }

  _renderRowSearch() {
    return html`
      <div class="cr-file-preview-search">
        <span class="mdi mdi-magnify" aria-hidden="true"></span>
        <cr-bar-input type="search" class="cr-file-preview-search-input"
          placeholder=${t('filePreview.filterRows')}
          aria-label=${t('filePreview.filterRows')}
          .value=${this._searchQuery}
          @input=${(e) => { this._searchQuery = e.target.value; this._visibleRows = INITIAL_VISIBLE_ROWS; }}
        ></cr-bar-input>
      </div>
    `;
  }

  _renderTabularGrid({ headers, bodyRows, totalRows, truncated, preambleRows = [] }) {
    const indexed = bodyRows.map((cells, index) => ({ index, cells }));
    const filtered = filterCsvRows(indexed, this._searchQuery);
    const sorted = this._sortCol >= 0 ? sortCsvRows(filtered, this._sortCol, this._sortDir) : filtered;
    const shown = sorted.slice(0, this._visibleRows);
    const remaining = sorted.length - shown.length;

    return html`
      ${preambleRows.length > 0 ? html`
        <details class="cr-file-preview-preamble cr-disclosure">
          <summary>${t('filePreview.preambleRows', { count: preambleRows.length })}</summary>
          <div class="cr-file-preview-preamble-list">
            ${preambleRows.map((row) => html`<div class="cr-file-preview-preamble-line">${row.filter(Boolean).join(' · ')}</div>`)}
          </div>
        </details>
      ` : nothing}
      <div class="cr-file-preview-table-wrap">
        ${sorted.length === 0
          ? html`<div class="cr-file-preview-empty">${t('filePreview.noMatchingRows')}</div>`
          : html`
            <table class="cr-file-preview-table">
              <thead>
                <tr>
                  <th class="cr-file-preview-row-no" scope="col">#</th>
                  ${headers.map((header, colIdx) => html`
                    <th scope="col">
                      <button type="button" class="cr-file-preview-sort-btn ${this._sortCol === colIdx ? 'is-sorted' : ''}" @click=${() => this._toggleSort(colIdx)}>
                        <span class="cr-file-preview-col-label">${header || `${t('filePreview.column')} ${colIdx + 1}`}</span>
                        ${this._sortCol === colIdx
                          ? html`<span class="mdi ${this._sortDir === 'asc' ? 'mdi-arrow-up' : 'mdi-arrow-down'}" aria-hidden="true"></span>`
                          : nothing}
                      </button>
                    </th>
                  `)}
                </tr>
              </thead>
              <tbody>
                ${shown.map((entry) => html`
                  <tr>
                    <td class="cr-file-preview-row-no">${entry.index + 1}</td>
                    ${headers.map((_, colIdx) => {
                      const val = entry.cells[colIdx] ?? '';
                      return html`<td title=${val}>${val}</td>`;
                    })}
                  </tr>
                `)}
              </tbody>
            </table>
          `}
      </div>
      ${remaining > 0 || truncated ? html`
        <div class="cr-file-preview-table-footer">
          ${remaining > 0 ? html`
            <span class="cr-file-preview-meta">${t('filePreview.showingRows', { shown: shown.length, total: sorted.length })}</span>
            <button type="button" class="cr-file-preview-btn" @click=${() => { this._visibleRows += ROW_PAGE_STEP; }}>
              ${t('filePreview.loadMoreRows', { count: Math.min(ROW_PAGE_STEP, remaining) })}
            </button>
            ${remaining > ROW_PAGE_STEP ? html`
              <button type="button" class="cr-file-preview-btn" @click=${() => { this._visibleRows = sorted.length; }}>
                ${t('filePreview.showAllRows', { total: sorted.length })}
              </button>
            ` : nothing}
          ` : nothing}
          ${truncated ? html`<span class="cr-file-preview-meta">${t('filePreview.truncatedRows', { shown: bodyRows.length, total: totalRows })}</span>` : nothing}
        </div>
      ` : nothing}
    `;
  }

  _renderCsv(info) {
    const parsed = this._getCsvParsed(info.ext);
    const preambleEnd = this._skipPreamble ? parsed.suggestedHeaderRow : 0;
    const preambleRows = preambleEnd > 0 ? parsed.rows.slice(0, preambleEnd) : [];
    const tableRows = parsed.rows.slice(preambleEnd);
    const colCount = Math.max(parsed.columnCount, ...tableRows.slice(0, 50).map((r) => r.length), 0);
    const headers = this._hasHeader && tableRows.length > 0
      ? Array.from({ length: colCount }, (_, i) => tableRows[0][i] ?? '')
      : Array.from({ length: colCount }, (_, i) => `${t('filePreview.column')} ${i + 1}`);
    const bodyRows = this._hasHeader && tableRows.length > 0 ? tableRows.slice(1) : tableRows;
    const delimLabel = parsed.delimiter === '\t' ? 'TAB' : parsed.delimiter;

    return html`
      <div class="cr-file-preview-toolbar">
        <div class="cr-file-preview-mode-group" role="tablist">
          <button type="button" role="tab" aria-selected=${this._viewMode === 'table' ? 'true' : 'false'}
            class="cr-file-preview-tab ${this._viewMode === 'table' ? 'is-active' : ''}"
            @click=${() => { this._viewMode = 'table'; }}>
            <span class="mdi mdi-table" aria-hidden="true"></span>
            ${t('filePreview.modeTable')}
          </button>
          <button type="button" role="tab" aria-selected=${this._viewMode === 'raw' ? 'true' : 'false'}
            class="cr-file-preview-tab ${this._viewMode === 'raw' ? 'is-active' : ''}"
            @click=${() => { this._viewMode = 'raw'; }}>
            <span class="mdi mdi-code-tags" aria-hidden="true"></span>
            ${t('filePreview.modeRaw')}
          </button>
        </div>

        ${this._viewMode === 'table' ? html`
          <label class="cr-file-preview-control" title=${t('filePreview.delimiterTitle')}>
            <span>${t('filePreview.delimiter')}</span>
            <select class="cr-file-preview-select" .value=${this._delimiter}
              @change=${(e) => { this._delimiter = e.target.value; this._sortCol = -1; this._visibleRows = INITIAL_VISIBLE_ROWS; }}>
              <option value="auto">${t('filePreview.delimiterAuto', { detected: delimLabel })}</option>
              <option value=",">,</option>
              <option value=";">;</option>
              <option value="&#9;">TAB</option>
              <option value="|">|</option>
            </select>
          </label>
          <label class="cr-file-preview-check">
            <input type="checkbox" .checked=${this._hasHeader} @change=${(e) => { this._hasHeader = e.target.checked; this._sortCol = -1; }} />
            <span>${t('filePreview.firstRowHeader')}</span>
          </label>
          ${parsed.suggestedHeaderRow > 0 ? html`
            <label class="cr-file-preview-check">
              <input type="checkbox" .checked=${this._skipPreamble} @change=${(e) => { this._skipPreamble = e.target.checked; this._sortCol = -1; }} />
              <span>${t('filePreview.skipPreamble')}</span>
            </label>
          ` : nothing}
          ${this._renderRowSearch()}
        ` : nothing}

        <div class="cr-file-preview-spacer"></div>
        <span class="cr-file-preview-meta">${t('filePreview.tableStats', { rows: bodyRows.length, cols: colCount })}</span>
        ${this.encoding && this.encoding !== 'utf-8' ? html`<span class="cr-file-preview-badge">${this.encoding}</span>` : nothing}
        ${this._renderCommonActions()}
      </div>

      <div class="cr-file-preview-stage">
        ${this._viewMode === 'table'
          ? this._renderTabularGrid({ headers, bodyRows, totalRows: parsed.totalRows, truncated: parsed.truncated, preambleRows })
          : this._renderCode(this.content, this.filePath || this.fileName)}
      </div>
    `;
  }

  _renderJsonTreeNode(key, value, depth, counter) {
    if (counter.count >= JSON_TREE_MAX_NODES) {
      if (!counter.truncatedNoted) {
        counter.truncatedNoted = true;
        return html`<div class="cr-json-node cr-json-truncated">${t('filePreview.jsonTreeTruncated')}</div>`;
      }
      return nothing;
    }
    counter.count += 1;
    const keyPart = key !== null ? html`<span class="cr-json-key">${key}</span><span class="cr-json-punct">: </span>` : nothing;

    if (value === null) {
      return html`<div class="cr-json-leaf">${keyPart}<span class="cr-json-null">null</span></div>`;
    }
    if (typeof value === 'boolean') {
      return html`<div class="cr-json-leaf">${keyPart}<span class="cr-json-bool">${String(value)}</span></div>`;
    }
    if (typeof value === 'number') {
      return html`<div class="cr-json-leaf">${keyPart}<span class="cr-json-num">${String(value)}</span></div>`;
    }
    if (typeof value === 'string') {
      return html`<div class="cr-json-leaf">${keyPart}<span class="cr-json-str">"${value}"</span></div>`;
    }

    const isArray = Array.isArray(value);
    const entries = isArray ? value.map((item, idx) => [String(idx), item]) : Object.entries(value);
    const open = depth < this._jsonExpandDepth;
    const summaryLabel = isArray ? `[${entries.length}]` : `{${entries.length}}`;

    return html`
      <details class="cr-json-branch cr-disclosure cr-disclosure--compact" ?open=${open}>
        <summary class="cr-json-summary">${keyPart}<span class="cr-json-meta">${summaryLabel}</span></summary>
        <div class="cr-json-children">
          ${entries.map(([childKey, childVal]) => this._renderJsonTreeNode(childKey, childVal, depth + 1, counter))}
        </div>
      </details>
    `;
  }

  _renderJson(info) {
    const parsed = this._getJsonParsed(info.kind);
    const counter = { count: 0, truncatedNoted: false };

    return html`
      <div class="cr-file-preview-toolbar">
        <div class="cr-file-preview-mode-group" role="tablist">
          ${parsed.ok && parsed.isTabular ? html`
            <button type="button" role="tab" aria-selected=${this._viewMode === 'table' ? 'true' : 'false'}
              class="cr-file-preview-tab ${this._viewMode === 'table' ? 'is-active' : ''}"
              @click=${() => { this._viewMode = 'table'; }}>
              <span class="mdi mdi-table" aria-hidden="true"></span>
              ${t('filePreview.modeTable')}
            </button>
          ` : nothing}
          ${parsed.ok ? html`
            <button type="button" role="tab" aria-selected=${this._viewMode === 'tree' ? 'true' : 'false'}
              class="cr-file-preview-tab ${this._viewMode === 'tree' ? 'is-active' : ''}"
              @click=${() => { this._viewMode = 'tree'; }}>
              <span class="mdi mdi-format-list-bulleted-type" aria-hidden="true"></span>
              ${t('filePreview.modeTree')}
            </button>
          ` : nothing}
          <button type="button" role="tab" aria-selected=${this._viewMode === 'raw' ? 'true' : 'false'}
            class="cr-file-preview-tab ${this._viewMode === 'raw' ? 'is-active' : ''}"
            @click=${() => { this._viewMode = 'raw'; }}>
            <span class="mdi mdi-code-tags" aria-hidden="true"></span>
            ${t('filePreview.modeRaw')}
          </button>
        </div>

        ${parsed.ok && this._viewMode === 'tree' ? html`
          <button type="button" class="cr-file-preview-btn" @click=${() => { this._jsonExpandDepth = 99; }}>
            <span class="mdi mdi-unfold-more-horizontal" aria-hidden="true"></span>
            ${t('filePreview.expandAll')}
          </button>
          <button type="button" class="cr-file-preview-btn" @click=${() => { this._jsonExpandDepth = 1; }}>
            <span class="mdi mdi-unfold-less-horizontal" aria-hidden="true"></span>
            ${t('filePreview.collapseAll')}
          </button>
        ` : nothing}

        ${parsed.ok && this._viewMode === 'table' ? html`
          ${this._renderRowSearch()}
        ` : nothing}

        <div class="cr-file-preview-spacer"></div>
        ${parsed.ok && parsed.summary ? html`<span class="cr-file-preview-meta">${parsed.summary}</span>` : nothing}
        ${!parsed.ok ? html`<span class="cr-file-preview-error-pill" title=${parsed.error || ''}>${t('filePreview.invalidJson')}</span>` : nothing}
        ${this._renderCommonActions()}
      </div>

      <div class="cr-file-preview-stage">
        ${parsed.ok && this._viewMode === 'table' && parsed.isTabular
          ? this._renderTabularGrid({ headers: parsed.columns || [], bodyRows: parsed.rows || [], totalRows: (parsed.rows || []).length, truncated: false })
          : parsed.ok && this._viewMode === 'tree'
            ? html`<div class="cr-json-tree">${this._renderJsonTreeNode(null, parsed.value, 0, counter)}</div>`
            : this._renderCode(parsed.ok && info.kind === 'json' && this._viewMode !== 'raw' ? parsed.pretty : this.content, 'data.json')}
      </div>
    `;
  }

  async _toggleFullscreen() {
    try {
      if (document.fullscreenElement === this) {
        await document.exitFullscreen?.();
      } else if (typeof this.requestFullscreen === 'function') {
        await this.requestFullscreen();
      }
    } catch {
      // Fullscreen may be blocked by browser permissions or unsupported on this device.
    }
  }

  _renderMarkdown() {
    return html`
      <div class="cr-file-preview-toolbar">
        <div class="cr-file-preview-mode-group" role="tablist">
          <button type="button" role="tab" aria-selected=${this._viewMode === 'parsed' ? 'true' : 'false'}
            class="cr-file-preview-tab ${this._viewMode === 'parsed' ? 'is-active' : ''}"
            @click=${() => { this._viewMode = 'parsed'; }}>
            <span class="mdi mdi-eye-outline" aria-hidden="true"></span>
            ${t('filePreview.modePreview')}
          </button>
          <button type="button" role="tab" aria-selected=${this._viewMode === 'raw' ? 'true' : 'false'}
            class="cr-file-preview-tab ${this._viewMode === 'raw' ? 'is-active' : ''}"
            @click=${() => { this._viewMode = 'raw'; }}>
            <span class="mdi mdi-code-tags" aria-hidden="true"></span>
            ${t('filePreview.modeRaw')}
          </button>
        </div>
        <div class="cr-file-preview-spacer"></div>
        ${this._renderCommonActions()}
      </div>
      <div class="cr-file-preview-stage">
        ${this._viewMode === 'parsed'
          ? html`<div class="cr-file-preview-markdown files-preview-markdown">${unsafeHTML(renderMarkdownHtml(this.content || '', markdownRenderer))}</div>`
          : this._renderCode(this.content, this.filePath || this.fileName || 'doc.md')}
      </div>
    `;
  }

  _renderHtml(info, label) {
    const canFullscreen = typeof this.requestFullscreen === 'function';
    return html`
      <div class="cr-file-preview-toolbar">
        <div class="cr-file-preview-mode-group" role="tablist">
          <button type="button" role="tab" aria-selected=${this._viewMode === 'parsed' ? 'true' : 'false'}
            class="cr-file-preview-tab ${this._viewMode === 'parsed' ? 'is-active' : ''}"
            @click=${() => { this._viewMode = 'parsed'; }}>
            <span class="mdi mdi-eye-outline" aria-hidden="true"></span>
            ${t('filePreview.modePreview')}
          </button>
          <button type="button" role="tab" aria-selected=${this._viewMode === 'raw' ? 'true' : 'false'}
            class="cr-file-preview-tab ${this._viewMode === 'raw' ? 'is-active' : ''}"
            @click=${() => { this._viewMode = 'raw'; }}>
            <span class="mdi mdi-code-tags" aria-hidden="true"></span>
            ${t('filePreview.modeRaw')}
          </button>
        </div>
        ${this.byteSize ? html`<span class="cr-file-preview-meta">${formatFileBytes(this.byteSize)}</span>` : nothing}
        ${this.encoding && this.encoding !== 'utf-8' ? html`<span class="cr-file-preview-badge">${this.encoding}</span>` : nothing}
        <div class="cr-file-preview-spacer"></div>
        ${this._viewMode === 'parsed' && canFullscreen ? html`
          <button type="button" class="cr-file-preview-btn" @click=${() => void this._toggleFullscreen()}>
            <span class="mdi ${this._fullscreen ? 'mdi-fullscreen-exit' : 'mdi-fullscreen'}" aria-hidden="true"></span>
            ${this._fullscreen ? t('filePreview.exitFullscreen') : t('filePreview.fullscreen')}
          </button>
        ` : nothing}
        ${this._renderCommonActions()}
      </div>
      <div class="cr-file-preview-stage ${this._viewMode === 'parsed' ? 'cr-file-preview-stage--html' : ''}">
        ${this._viewMode === 'parsed'
          // Sandbox without allow-same-origin keeps interactive HTML isolated in an opaque origin.
          ? html`<iframe class="cr-file-preview-html-frame"
              sandbox="allow-scripts allow-forms allow-downloads"
              referrerpolicy="no-referrer"
              .srcdoc=${this.content || ''}
              title=${label}></iframe>`
          : this._renderCode(this.content, this.filePath || this.fileName || 'index.html')}
      </div>
    `;
  }

  _renderPdf(label) {
    const openUrl = this.mediaUrl || this.downloadUrl;
    return html`
      <div class="cr-file-preview-toolbar">
        <span class="cr-file-preview-badge">PDF</span>
        ${this.byteSize ? html`<span class="cr-file-preview-meta">${formatFileBytes(this.byteSize)}</span>` : nothing}
        <div class="cr-file-preview-spacer"></div>
        ${openUrl ? html`
          <a class="cr-file-preview-btn" href=${openUrl} target="_blank" rel="noopener noreferrer">
            <span class="mdi mdi-open-in-new" aria-hidden="true"></span>
            ${t('files.openMedia')}
          </a>
        ` : nothing}
        ${this.downloadUrl ? html`
          <a class="cr-file-preview-btn" href=${this.downloadUrl} download>
            <span class="mdi mdi-download" aria-hidden="true"></span>
            ${t('files.downloadMedia')}
          </a>
        ` : nothing}
      </div>
      <div class="cr-file-preview-stage cr-file-preview-stage--pdf">
        ${this._mediaFailed || !this.mediaUrl
          ? html`
            <div class="cr-file-preview-binary-card">
              <span class="mdi mdi-file-pdf-box cr-file-preview-binary-icon" aria-hidden="true"></span>
              <p class="cr-file-preview-binary-name">${label}</p>
              <p class="cr-file-preview-binary-hint">${t('filePreview.pdfFallbackHint')}</p>
            </div>
          `
          : html`
            <iframe class="cr-file-preview-pdf-frame" src=${this.mediaUrl} title=${label}
              @error=${() => { this._mediaFailed = true; }}></iframe>
          `}
      </div>
    `;
  }

  _renderMedia(info, label) {
    const openUrl = this.mediaUrl || this.downloadUrl;
    return html`
      <div class="cr-file-preview-toolbar">
        <span class="cr-file-preview-badge">${info.badge}</span>
        ${this.byteSize ? html`<span class="cr-file-preview-meta">${formatFileBytes(this.byteSize)}</span>` : nothing}
        <div class="cr-file-preview-spacer"></div>
        ${openUrl ? html`
          <a class="cr-file-preview-btn" href=${openUrl} target="_blank" rel="noopener noreferrer">
            <span class="mdi mdi-open-in-new" aria-hidden="true"></span>
            ${t('files.openMedia')}
          </a>
        ` : nothing}
        ${this.downloadUrl ? html`
          <a class="cr-file-preview-btn" href=${this.downloadUrl} download>
            <span class="mdi mdi-download" aria-hidden="true"></span>
            ${t('files.downloadMedia')}
          </a>
        ` : nothing}
      </div>
      <div class="cr-file-preview-stage cr-file-preview-stage--media">
        ${this._mediaFailed
          ? html`<p role="status" class="cr-file-preview-empty">${t('files.mediaPreviewError')}</p>`
          : info.kind === 'image'
            ? html`<img class="cr-file-preview-img" src=${this.mediaUrl} alt=${label}
                @click=${() => this.onOpenImage?.(this.mediaUrl, label)}
                @error=${() => { this._mediaFailed = true; }} />`
            : info.kind === 'video'
              ? html`<video class="cr-file-preview-video" src=${this.mediaUrl} controls playsinline preload="metadata" aria-label=${label}
                  @error=${() => { this._mediaFailed = true; }}></video>`
              : html`<audio class="cr-file-preview-audio" src=${this.mediaUrl} controls preload="metadata" aria-label=${label}
                  @error=${() => { this._mediaFailed = true; }}></audio>`}
      </div>
    `;
  }

  _renderBinary(info, label) {
    return html`
      <div class="cr-file-preview-stage cr-file-preview-stage--media">
        <div class="cr-file-preview-binary-card">
          <span class="mdi ${info.icon} cr-file-preview-binary-icon" aria-hidden="true"></span>
          <div class="cr-file-preview-binary-name">${label}</div>
          <div class="cr-file-preview-binary-meta">
            <span class="cr-file-preview-badge">${info.badge}</span>
            ${this.byteSize ? html`<span>${formatFileBytes(this.byteSize)}</span>` : nothing}
          </div>
          <p class="cr-file-preview-binary-hint">${t('filePreview.binaryNoPreview')}</p>
          ${this.downloadUrl ? html`
            <a class="cr-file-preview-btn cr-file-preview-btn--primary" href=${this.downloadUrl} download>
              <span class="mdi mdi-download" aria-hidden="true"></span>
              ${t('files.downloadMedia')}
            </a>
          ` : nothing}
        </div>
      </div>
    `;
  }

  _renderCommonActions() {
    return html`
      ${this.content ? html`
        <button type="button" class="cr-file-preview-btn" @click=${() => void this._copyRaw()}>
          <span class="mdi mdi-content-copy" aria-hidden="true"></span>
          ${this._copied ? t('sdkView.copied') : t('filePreview.copyContent')}
        </button>
      ` : nothing}
      ${this.downloadUrl ? html`
        <a class="cr-file-preview-btn" href=${this.downloadUrl} download>
          <span class="mdi mdi-download" aria-hidden="true"></span>
          ${t('files.downloadMedia')}
        </a>
      ` : nothing}
    `;
  }

  render() {
    this.classList.toggle('is-compact', !!this.compact);
    const pathRef = this.filePath || this.fileName;
    const label = formatFileDisplayName(pathRef, this.fileName);
    const info = classifyFile(pathRef, this.mediaType);

    if (info.kind === 'pdf' && this.mediaUrl) {
      return this._renderPdf(label);
    }
    if ((info.kind === 'image' || info.kind === 'video' || info.kind === 'audio') && this.mediaUrl) {
      return this._renderMedia(info, label);
    }
    if (this.mediaType === 'binary' || info.kind === 'archive' || info.kind === 'binary') {
      return this._renderBinary(info, label);
    }
    if (info.kind === 'csv' || info.kind === 'tsv') {
      return this._renderCsv(info);
    }
    if (info.kind === 'json' || info.kind === 'jsonl') {
      return this._renderJson(info);
    }
    if (info.kind === 'markdown') {
      return this._renderMarkdown();
    }
    if (info.kind === 'html') {
      return this._renderHtml(info, label);
    }

    return html`
      <div class="cr-file-preview-toolbar">
        <span class="cr-file-preview-badge">${info.badge}</span>
        ${this.byteSize ? html`<span class="cr-file-preview-meta">${formatFileBytes(this.byteSize)}</span>` : nothing}
        ${this.encoding && this.encoding !== 'utf-8' ? html`<span class="cr-file-preview-badge">${this.encoding}</span>` : nothing}
        <div class="cr-file-preview-spacer"></div>
        ${this._renderCommonActions()}
      </div>
      <div class="cr-file-preview-stage">
        ${this._renderCode(this.content, pathRef)}
      </div>
    `;
  }
}

if (!customElements.get('cr-file-preview')) {
  customElements.define('cr-file-preview', CrFilePreview);
}

export { CrFilePreview };
