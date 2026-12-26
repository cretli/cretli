import { LitElement, html, nothing } from 'lit';
import { repeat } from 'lit/directives/repeat.js';
import { getSidebarArchiveGroupRegistration } from './sidebarArchiveGroupPass.js';
import { stashSidebarChatRowPayloadOnHost } from './sidebarChatRowMount.js';
import {
  applyArchiveScrollAnchor,
  buildArchiveRowIndexById,
  buildArchiveRowOffsetPrefix,
  computeArchiveListScrollTopForAnchor,
  computeSidebarArchiveMountedRowLimit,
  selectArchiveVisibleWindow,
  shouldArchiveScrollAnchorCompensate,
  SIDEBAR_ARCHIVE_DEFAULT_ROW_HEIGHT_PX,
  SIDEBAR_ARCHIVE_OVERSCAN_ROWS,
} from './sidebarArchiveVirtualizer.js';
import {
  getSidebarArchiveVirtualWindow,
  setSidebarArchiveVirtualWindow,
} from './sidebarArchiveVirtualState.js';
import { registerArchiveChatRowSliceDirect } from './sidebarArchiveChatRows.js';
import {
  getSidebarArchiveVirtualFocus,
  isSidebarArchiveGestureActive,
  reconcileArchiveFocusAfterWindowChange,
  setSidebarArchiveVirtualFocus,
  shouldRestoreArchiveFocusAfterGesture,
} from './sidebarArchiveVirtualFocus.js';
import { addSidebarScrollShift } from './sidebarScrollShift.js';
import { resolveArchiveStoredLogicalIndex } from './sidebarArchiveVirtualNavigation.js';
import { t } from '../../i18n/index.js';
import './cr-sidebar-chat-row.js';

/** Rows left below the mounted window that start the next archive page. */
const NEXT_PAGE_ROWS = 10;

/** @type {WeakMap<Element, import('./sidebarArchiveGroupPass.js').SidebarArchiveGroupRegistration>} */
const hostPayload = new WeakMap();

/**
 * @param {Element} host
 * @returns {import('./sidebarArchiveGroupPass.js').SidebarArchiveGroupRegistration | null}
 */
function readPayload(host) {
  const sidebarKey = String(host.getAttribute?.('sidebar-key') || '').trim();
  if (sidebarKey) {
    const reg = getSidebarArchiveGroupRegistration(sidebarKey);
    if (reg) return reg;
  }
  return hostPayload.get(host) || null;
}

/**
 * @param {Element} listEl
 * @returns {Element | null}
 */
function resolveArchiveScrollContainer(listEl) {
  if (!listEl) return null;
  const body = listEl.closest('.sidebar-body');
  return body || listEl;
}

/**
 * @param {Element} listEl
 * @param {Element} scrollContainer
 * @returns {{ scrollTopPx: number, viewportHeightPx: number }}
 */
/**
 * @param {Element} el
 * @param {Element} ancestor
 * @returns {number}
 */
function offsetTopWithin(el, ancestor) {
  let y = 0;
  let node = el;
  while (node && node !== ancestor) {
    y += node.offsetTop;
    const parent = node.offsetParent;
    if (!(parent instanceof Element) || !ancestor.contains(parent)) break;
    node = parent;
  }
  return y;
}

function readArchiveScrollMetrics(listEl, scrollContainer) {
  if (!listEl || !scrollContainer) {
    return { scrollTopPx: 0, viewportHeightPx: 400 };
  }
  const viewportHeightPx = Math.max(1, scrollContainer.clientHeight);
  const listTop = offsetTopWithin(listEl, scrollContainer);
  const scrollTopPx = Math.max(0, scrollContainer.scrollTop - listTop);
  return { scrollTopPx, viewportHeightPx };
}

class CrSidebarArchiveGroup extends LitElement {
  static properties = {
    sidebarKey: { type: String, attribute: 'sidebar-key' },
    /** @internal */
    _windowStart: { type: Number, state: true },
    /** @internal */
    _windowEnd: { type: Number, state: true },
    /** @internal */
    _topSpacerPx: { type: Number, state: true },
    /** @internal */
    _bottomSpacerPx: { type: Number, state: true },
  };

  constructor() {
    super();
    /** @type {string} */
    this.sidebarKey = '';
    this._windowStart = 0;
    this._windowEnd = 0;
    this._topSpacerPx = 0;
    this._bottomSpacerPx = 0;
    /** @type {(() => void) | null} */
    this._onScroll = null;
    /** @type {Element | null} */
    this._scrollContainer = null;
    /** @type {number[]} */
    this._rowHeightsPx = [];
    /** @type {number} */
    this._previousTopSpacerPx = 0;
    /** @type {number} */
    this._previousStartIndex = 0;
    /** @type {boolean} */
    this._scrollListenerAttached = false;
    /** @type {boolean} */
    this._ignoringScroll = false;
    /** @type {boolean} */
    this._skipNextScrollSync = false;
    /** @type {number} */
    this._suppressScrollSyncUntilMs = 0;
    /** @type {ResizeObserver | null} */
    this._resizeObserver = null;
    /** @type {number} */
    this._lastArchiveTreeLength = 0;
    /** @type {any[]} Rows of the last render. */
    this._rows = [];
    /** @type {{ id: string, top: number } | null} */
    this._anchor = null;
    /** Settles once the visible row is back in place after a render. @type {Promise<unknown>} */
    this._anchorPlaced = Promise.resolve();
  }

  /** The sidebar restores its scroll position and animates rows after this. */
  async getUpdateComplete() {
    const result = await super.getUpdateComplete();
    await this._anchorPlaced;
    return result;
  }

  createRenderRoot() {
    return this;
  }

  /**
   * @returns {string}
   */
  _resolveSidebarKey() {
    return String(this.sidebarKey || this.getAttribute('sidebar-key') || '').trim();
  }

  connectedCallback() {
    super.connectedCallback();
    this.style.display = 'contents';
  }

  disconnectedCallback() {
    this._detachScrollListener();
    this._detachResizeObserver();
    hostPayload.delete(this);
    super.disconnectedCallback();
  }

  _detachScrollListener() {
    if (this._scrollContainer && this._onScroll) {
      this._scrollContainer.removeEventListener('scroll', this._onScroll, { passive: true });
    }
    this._scrollListenerAttached = false;
    this._scrollContainer = null;
    this._onScroll = null;
  }

  _detachResizeObserver() {
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
  }

  _ensureScrollListener() {
    const listEl = this.querySelector('.sidebar-archive-list');
    const container = resolveArchiveScrollContainer(listEl);
    if (!listEl || !container) return;
    if (this._scrollListenerAttached && this._scrollContainer === container) return;
    this._detachScrollListener();
    this._detachResizeObserver();
    this._scrollContainer = container;
    this._onScroll = () => {
      if (this._ignoringScroll) return;
      if (this._skipNextScrollSync) {
        this._skipNextScrollSync = false;
        return;
      }
      if (typeof performance !== 'undefined' && performance.now() < this._suppressScrollSyncUntilMs) {
        return;
      }
      if (isSidebarArchiveGestureActive()) return;
      this._syncVirtualWindow(false, { fromUserScroll: true });
    };
    container.addEventListener('scroll', this._onScroll, { passive: true });
    this._scrollListenerAttached = true;
    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObserver = new ResizeObserver(() => {
        if (isSidebarArchiveGestureActive()) return;
        this._syncVirtualWindow(false);
      });
      this._resizeObserver.observe(container);
    }
  }

  /**
   * Scroll the archive list so `logicalIndex` is inside the mounted window and optionally focus it.
   *
   * @param {number} logicalIndex
   * @param {{ focus?: boolean }} [options]
   * @returns {Promise<boolean>}
   */
  async revealLogicalIndex(logicalIndex, options = {}) {
    const sidebarKey = this._resolveSidebarKey();
    const reg = readPayload(this);
    if (!sidebarKey || !reg || reg.openSection !== true) return false;
    const rows = Array.isArray(reg.archiveTree) ? reg.archiveTree : [];
    const total = rows.length;
    if (!total) return false;
    const index = Math.max(0, Math.min(Math.round(Number(logicalIndex) || 0), total - 1));
    const chatId = String(rows[index]?.chat?.id || '').trim();
    setSidebarArchiveVirtualFocus(sidebarKey, { chatId, logicalIndex: index });
    const listEl = this.querySelector('.sidebar-archive-list');
    const container = resolveArchiveScrollContainer(listEl);
    if (!listEl || !container) return false;
    this._measureMountedRowHeights(rows, buildArchiveRowIndexById(rows));
    const viewportHeightPx = Math.max(1, container.clientHeight || 400);
    const scrollTopPx = computeArchiveListScrollTopForAnchor(
      total,
      index,
      viewportHeightPx,
      this._rowHeightsPx,
    );
    const listTop = offsetTopWithin(listEl, container);
    this._skipNextScrollSync = true;
    this._suppressScrollSyncUntilMs = typeof performance !== 'undefined'
      ? performance.now() + 120
      : 0;
    this._ignoringScroll = true;
    try {
      container.scrollTop = Math.max(0, listTop + scrollTopPx);
      this._syncVirtualWindow(false, { anchorIndex: index });
      await this.updateComplete;
      await new Promise((resolve) => requestAnimationFrame(resolve));
    } finally {
      this._ignoringScroll = false;
    }
    if (options.focus !== false && chatId) {
      this._focusArchiveChatId(chatId);
    }
    return true;
  }

  /**
   * @param {string} chatId
   */
  _focusArchiveChatId(chatId) {
    const id = String(chatId || '').trim();
    if (!id) return;
    const host = this.querySelector(`cr-sidebar-chat-row[chat-id="${id}"]`);
    const li = host?.querySelector?.('.sidebar-chat-item');
    if (!(li instanceof HTMLElement)) return;
    const list = li.closest('.sidebar-archive-list');
    list?.querySelectorAll('.sidebar-chat-item').forEach((el) => el.setAttribute('tabindex', '-1'));
    li.setAttribute('tabindex', '0');
    try {
      li.focus({ preventScroll: true });
    } catch (_) {
      li.focus?.();
    }
  }

  /**
   * @param {boolean} forceDefault
   * @param {{ fromUserScroll?: boolean, anchorIndex?: number }} [syncOptions]
   */
  _syncVirtualWindow(forceDefault, syncOptions = {}) {
    const sidebarKey = this._resolveSidebarKey();
    const reg = readPayload(this);
    if (!sidebarKey || !reg || reg.openSection !== true) return;
    const rows = Array.isArray(reg.archiveTree) ? reg.archiveTree : [];
    const total = rows.length;
    if (!total) return;
    const listEl = this.querySelector('.sidebar-archive-list');
    const container = resolveArchiveScrollContainer(listEl);
    if (!listEl || !container) return;
    const indexById = buildArchiveRowIndexById(rows);
    this._measureMountedRowHeights(rows, indexById);
    const viewportHeightPx = Math.max(1, container.clientHeight || 400);
    let scrollTopPx = forceDefault
      ? 0
      : readArchiveScrollMetrics(listEl, container).scrollTopPx;
    const maxMounted = computeSidebarArchiveMountedRowLimit(viewportHeightPx);
    const explicitAnchor = Number.isFinite(Number(syncOptions.anchorIndex))
      ? Math.round(Number(syncOptions.anchorIndex))
      : -1;
    let anchorIndex = explicitAnchor;
    const activeId = String(reg.activeChatId || '').trim();
    if (anchorIndex < 0 && forceDefault && activeId) {
      const activeIndex = indexById.get(activeId);
      anchorIndex = activeIndex === undefined ? -1 : activeIndex;
    }
    const useAnchor = (forceDefault && anchorIndex >= 0) || explicitAnchor >= 0;
    if (useAnchor) {
      scrollTopPx = computeArchiveListScrollTopForAnchor(
        total,
        anchorIndex,
        viewportHeightPx,
        this._rowHeightsPx,
      );
    }
    const nextWindow = selectArchiveVisibleWindow(
      total,
      scrollTopPx,
      viewportHeightPx,
      this._rowHeightsPx,
      {
        overscanRows: SIDEBAR_ARCHIVE_OVERSCAN_ROWS,
        maxMounted,
        anchorIndex: useAnchor ? anchorIndex : -1,
      },
    );
    reconcileArchiveFocusAfterWindowChange({
      sidebarKey,
      archiveTree: rows,
      startIndex: nextWindow.startIndex,
      endIndex: nextWindow.endIndex,
      fromUserScroll: syncOptions.fromUserScroll === true,
      listEl,
    });
    let anchoredScroll = scrollTopPx;
    if (
      !forceDefault
      && shouldArchiveScrollAnchorCompensate(
        this._previousStartIndex,
        nextWindow.startIndex,
        this._previousTopSpacerPx,
        nextWindow.topSpacerPx,
      )
    ) {
      anchoredScroll = applyArchiveScrollAnchor(
        this._previousTopSpacerPx,
        nextWindow.topSpacerPx,
        scrollTopPx,
      );
    }
    this._previousTopSpacerPx = nextWindow.topSpacerPx;
    this._previousStartIndex = nextWindow.startIndex;
    if (useAnchor) {
      const listTop = offsetTopWithin(listEl, container);
      this._skipNextScrollSync = true;
      this._ignoringScroll = true;
      container.scrollTop = Math.max(0, listTop + scrollTopPx);
      this._ignoringScroll = false;
    } else if (!forceDefault && anchoredScroll !== scrollTopPx) {
      this._skipNextScrollSync = true;
      this._ignoringScroll = true;
      container.scrollTop = Math.max(0, container.scrollTop + (anchoredScroll - scrollTopPx));
      this._ignoringScroll = false;
    }
    setSidebarArchiveVirtualWindow(sidebarKey, {
      startIndex: nextWindow.startIndex,
      endIndex: nextWindow.endIndex,
      topSpacerPx: nextWindow.topSpacerPx,
      bottomSpacerPx: nextWindow.bottomSpacerPx,
      scrollTopPx: anchoredScroll,
    });
    registerArchiveChatRowSliceDirect(
      rows,
      nextWindow.startIndex,
      nextWindow.endIndex,
      activeId,
      reg.deps || { t },
    );
    this._windowStart = nextWindow.startIndex;
    this._windowEnd = nextWindow.endIndex;
    this._topSpacerPx = nextWindow.topSpacerPx;
    this._bottomSpacerPx = nextWindow.bottomSpacerPx;
    this._maybeLoadMore(nextWindow.endIndex, total);
  }

  /**
   * Ask for the next archive page once the window nears the loaded end. A page may
   * add no row to this group, so the element re-checks after each one.
   *
   * @param {number} endIndex
   * @param {number} total
   */
  _maybeLoadMore(endIndex, total) {
    const reg = readPayload(this);
    const paging = reg?.openSection === true ? reg.paging : null;
    if (!paging || paging.done || paging.error || paging.loading) return;
    if (total > 0 && endIndex < total - NEXT_PAGE_ROWS) return;
    void paging.loadMore()?.then(() => this._recheckAfterRender(paging));
  }

  /**
   * Re-check once the sidebar has registered the loaded page. Checking against the
   * previous snapshot would fetch page after page without any scrolling.
   *
   * @param {object} previous paging snapshot the request was made from
   * @param {number} [frames]
   */
  _recheckAfterRender(previous, frames = 0) {
    requestAnimationFrame(() => {
      if (!this.isConnected) return;
      if (readPayload(this)?.paging === previous && frames < 30) {
        this._recheckAfterRender(previous, frames + 1);
        return;
      }
      this.requestUpdate();
    });
  }

  /**
   * @param {Array<{ chat?: { id?: string } }>} rows
   * @param {Map<string, number>} [indexById] built once per sync by the caller;
   *   avoids one `rows.findIndex` per mounted host (was O(n · mountedRows)).
   */
  _measureMountedRowHeights(rows, indexById) {
    const total = rows.length;
    if (!this._rowHeightsPx.length) {
      this._rowHeightsPx = Array.from({ length: total }, () => SIDEBAR_ARCHIVE_DEFAULT_ROW_HEIGHT_PX);
    } else if (this._rowHeightsPx.length < total) {
      const pad = Array.from(
        { length: total - this._rowHeightsPx.length },
        () => SIDEBAR_ARCHIVE_DEFAULT_ROW_HEIGHT_PX,
      );
      this._rowHeightsPx = this._rowHeightsPx.concat(pad);
    }
    const lookup = indexById || buildArchiveRowIndexById(rows);
    const hosts = this.querySelectorAll('cr-sidebar-chat-row');
    hosts.forEach((host) => {
      const chatId = String(host.getAttribute('chat-id') || '').trim();
      if (!chatId) return;
      const index = lookup.get(chatId);
      if (index === undefined || index < 0) return;
      const li = host.querySelector('.sidebar-chat-item');
      const measured = li ? Math.round(li.getBoundingClientRect().height) : 0;
      if (measured > 0) this._rowHeightsPx[index] = measured;
    });
  }

  /**
   * A page is ordered by last activity and the list usually by creation date, so its rows
   * can land above the visible ones. Heights and the mounted window follow the rows, and
   * the first visible row is put back where it was after the render.
   */
  willUpdate() {
    const reg = readPayload(this);
    /** @type {any[]} */
    const rows = reg?.openSection === true && Array.isArray(reg.archiveTree) ? reg.archiveTree : [];
    const previous = this._rows;
    if (rows === previous) return;
    this._rows = rows;
    if (!previous.length || !rows.length) return;
    if (rows.length === previous.length && rows.every((row, index) => row?.chat?.id === previous[index]?.chat?.id)) return;
    const oldIndex = buildArchiveRowIndexById(previous);
    this._measureMountedRowHeights(previous, oldIndex);
    const heights = this._rowHeightsPx;
    this._rowHeightsPx = rows.map((row) => (
      heights[oldIndex.get(row?.chat?.id) ?? -1] || SIDEBAR_ARCHIVE_DEFAULT_ROW_HEIGHT_PX
    ));
    if (!reg?.paging || isSidebarArchiveGestureActive()) return;
    const newIndex = buildArchiveRowIndexById(rows);
    this._anchor = this._readFirstVisibleRow(newIndex);
    if (!this._anchor) return;
    const { id } = this._anchor;
    const size = this._windowEnd - this._windowStart;
    const start = Math.max(0, newIndex.get(id) - (oldIndex.get(id) - this._windowStart));
    const end = Math.min(rows.length, start + size);
    const prefix = buildArchiveRowOffsetPrefix(this._rowHeightsPx);
    this._windowStart = start;
    this._windowEnd = end;
    this._topSpacerPx = prefix[start];
    this._bottomSpacerPx = prefix[rows.length] - prefix[end];
    this._previousStartIndex = start;
    this._previousTopSpacerPx = this._topSpacerPx;
    registerArchiveChatRowSliceDirect(rows, start, end, String(reg.activeChatId || '').trim(), reg.deps || { t });
  }

  /**
   * First row under the top edge that the new list still has. Null while the start of the
   * list is on screen: what the user sees first is then above the list and does not move.
   *
   * @param {Map<string, number>} indexById
   * @returns {{ id: string, top: number } | null}
   */
  _readFirstVisibleRow(indexById) {
    const listEl = this.querySelector('.sidebar-archive-list');
    const container = resolveArchiveScrollContainer(listEl);
    if (!listEl || !container) return null;
    const edge = container.getBoundingClientRect().top;
    if (listEl.getBoundingClientRect().top >= edge) return null;
    for (const host of this.querySelectorAll('cr-sidebar-chat-row')) {
      const id = String(host.getAttribute('chat-id') || '').trim();
      const rect = host.querySelector('.sidebar-chat-item')?.getBoundingClientRect();
      if (rect && rect.bottom > edge && indexById.has(id)) return { id, top: rect.top - edge };
    }
    return null;
  }

  /** Row hosts paint after this element, so the correction waits for them. */
  _rowsPainted() {
    return Promise.all([...this.querySelectorAll('cr-sidebar-chat-row')].map((host) => /** @type {any} */ (host).updateComplete));
  }

  /** @param {{ id: string, top: number }} anchor @returns {number | null} the scroll position after it */
  _putBack(anchor) {
    const container = this._scrollContainer;
    const row = this.querySelector(`cr-sidebar-chat-row[chat-id="${CSS.escape(anchor.id)}"] .sidebar-chat-item`);
    if (!container || !row) return null;
    const shift = row.getBoundingClientRect().top - container.getBoundingClientRect().top - anchor.top;
    if (Math.abs(shift) >= 1) {
      this._skipNextScrollSync = true;
      const from = container.scrollTop;
      container.scrollTop = from + shift;
      addSidebarScrollShift(container, container.scrollTop - from);
    }
    return container.scrollTop;
  }

  /** @param {{ id: string, top: number }} anchor */
  async _restoreAnchor(anchor) {
    const placing = this._rowsPainted().then(() => this._putBack(anchor));
    this._anchorPlaced = placing;
    const placed = await placing;
    await new Promise((resolve) => requestAnimationFrame(resolve));
    if (!this.isConnected || isSidebarArchiveGestureActive()) return;
    // The window around the new position may mount rows of another height above the anchor.
    const scrolled = placed === null || this._scrollContainer?.scrollTop !== placed;
    this._syncVirtualWindow(false);
    if (scrolled) return;
    await this.updateComplete;
    await this._rowsPainted();
    if (this._scrollContainer?.scrollTop === placed) this._putBack(anchor);
  }

  updated(changed) {
    this.querySelectorAll('cr-sidebar-chat-row').forEach((rowHost) => {
      stashSidebarChatRowPayloadOnHost(rowHost);
      if (typeof rowHost.requestUpdate === 'function') rowHost.requestUpdate();
    });
    if (changed.has('sidebarKey') || changed.has('_windowEnd')) {
      this._ensureScrollListener();
    }
    const reg = readPayload(this);
    const rowCount = reg?.openSection === true && Array.isArray(reg.archiveTree) ? reg.archiveTree.length : 0;
    const anchor = this._anchor;
    this._anchor = null;
    if (anchor) {
      this._lastArchiveTreeLength = rowCount;
      void this._restoreAnchor(anchor);
    } else if (rowCount !== this._lastArchiveTreeLength) {
      // An appended page keeps the scroll position; anything else starts over.
      const keepScroll = Boolean(reg?.paging) && this._lastArchiveTreeLength > 0;
      this._lastArchiveTreeLength = rowCount;
      if (rowCount > 0) {
        requestAnimationFrame(() => this._syncVirtualWindow(!keepScroll));
      }
    } else if (rowCount === 0 || this._windowEnd >= rowCount - NEXT_PAGE_ROWS) {
      this._maybeLoadMore(this._windowEnd, rowCount);
    }
  }

  firstUpdated() {
    const sidebarKey = this._resolveSidebarKey();
    const reg = readPayload(this);
    if (!sidebarKey || !reg || reg.openSection !== true) return;
    const stored = getSidebarArchiveVirtualWindow(sidebarKey);
    const rows = Array.isArray(reg.archiveTree) ? reg.archiveTree : [];
    const listEl = this.querySelector('.sidebar-archive-list');
    const container = resolveArchiveScrollContainer(listEl);
    const viewportHeightPx = Math.max(1, container?.clientHeight || 400);
    const maxMounted = computeSidebarArchiveMountedRowLimit(viewportHeightPx);
    if (stored && stored.endIndex > stored.startIndex && stored.endIndex <= rows.length) {
      const span = stored.endIndex - stored.startIndex;
      if (span > maxMounted) {
        if (container instanceof HTMLElement && listEl) {
          const listTop = offsetTopWithin(listEl, container);
          container.scrollTop = Math.max(0, listTop + (stored.scrollTopPx || 0));
        }
        this._syncVirtualWindow(false);
      } else {
        this._windowStart = stored.startIndex;
        this._windowEnd = stored.endIndex;
        this._topSpacerPx = stored.topSpacerPx;
        this._bottomSpacerPx = stored.bottomSpacerPx;
        this._previousTopSpacerPx = stored.topSpacerPx;
        this._previousStartIndex = stored.startIndex;
      }
    } else {
      this._syncVirtualWindow(true);
    }
    this._ensureScrollListener();
  }

  _renderPageStatus(reg, translate) {
    const paging = reg.paging;
    if (paging?.error) {
      return html`<div class="sidebar-archive-status" role="alert">
        <span>${translate('sidebar.archiveLoadFailed')}</span>
        <button type="button" class="sidebar-archive-retry" @click=${this._onRetry}>
          ${translate('sidebar.archiveRetry')}
        </button>
      </div>`;
    }
    if (!paging?.loading) return nothing;
    return html`<div class="sidebar-archive-status" role="status">${translate('sidebar.archiveLoading')}</div>`;
  }

  _onRetry(event) {
    event.stopPropagation();
    void readPayload(this)?.paging?.retry();
  }

  render() {
    const sidebarKey = this._resolveSidebarKey();
    if (!sidebarKey) return nothing;
    const reg = readPayload(this);
    if (!reg) return nothing;
    hostPayload.set(this, reg);
    const translate = reg.deps?.t || t;
    const openSection = reg.openSection === true;
    const count = Number(reg.count) || 0;
    if (!count) return nothing;
    const rows = openSection && Array.isArray(reg.archiveTree) ? reg.archiveTree : [];
    let start = Math.max(0, Math.min(this._windowStart, rows.length));
    let end = Math.max(start, Math.min(this._windowEnd, rows.length));
    let topSpacer = openSection ? Math.max(0, Math.round(this._topSpacerPx)) : 0;
    let bottomSpacer = openSection ? Math.max(0, Math.round(this._bottomSpacerPx)) : 0;
    if (openSection && rows.length > 0 && end <= start) {
      const maxMounted = computeSidebarArchiveMountedRowLimit(
        this._scrollContainer?.clientHeight || 400,
      );
      const fallback = selectArchiveVisibleWindow(rows.length, 0, 400, null, { maxMounted });
      start = fallback.startIndex;
      end = fallback.endIndex;
      topSpacer = fallback.topSpacerPx;
      bottomSpacer = fallback.bottomSpacerPx;
    }
    const slice = rows.slice(start, end);
    return html`
      <li class="sidebar-archive-group" data-sidebar-key=${sidebarKey}>
        <div
          class="sidebar-archive-header"
          role="button"
          tabindex="0"
          aria-expanded="${openSection ? 'true' : 'false'}"
        >
          <span
            class="sidebar-workspace-chevron mdi mdi-chevron-${openSection ? 'down' : 'right'}"
            aria-hidden="true"
          ></span>
          <span class="mdi mdi-archive-outline" aria-hidden="true"></span>
          <span class="sidebar-archive-title">${translate('sidebar.archiveSection')}</span>
          <span class="sidebar-workspace-count">${String(count)}</span>
        </div>
        <ul
          class="sidebar-archive-list"
          role="listbox"
          aria-label="${translate('sidebar.archiveSection')}"
          ?hidden="${!openSection}"
        >
          ${openSection && topSpacer > 0
            ? html`<li
                class="sidebar-archive-virtual-spacer"
                aria-hidden="true"
                style="height:${topSpacer}px"
              ></li>`
            : nothing}
          ${repeat(
            slice,
            (item) => String(item?.chat?.id || ''),
            (item) => html`
              <cr-sidebar-chat-row chat-id=${String(item.chat.id)}></cr-sidebar-chat-row>
            `,
          )}
          ${openSection && bottomSpacer > 0
            ? html`<li
                class="sidebar-archive-virtual-spacer"
                aria-hidden="true"
                style="height:${bottomSpacer}px"
              ></li>`
            : nothing}
        </ul>
        ${openSection ? this._renderPageStatus(reg, translate) : nothing}
      </li>
    `;
  }

  /**
   * Resync mounted window after sidebar drag/swipe; restore logical keyboard focus.
   */
  flushVirtualWindowAfterGesture() {
    const sidebarKey = this._resolveSidebarKey();
    const restoreFocus = sidebarKey ? shouldRestoreArchiveFocusAfterGesture(sidebarKey) : false;
    this._syncVirtualWindow(false, { fromUserScroll: false });
    if (!restoreFocus) return;
    const stored = getSidebarArchiveVirtualFocus(sidebarKey);
    if (!stored?.chatId) return;
    const reg = readPayload(this);
    const rows = Array.isArray(reg?.archiveTree) ? reg.archiveTree : [];
    const logicalIndex = resolveArchiveStoredLogicalIndex(stored, rows);
    if (logicalIndex < 0) return;
    void this.revealLogicalIndex(logicalIndex, { focus: true });
  }
}

if (!customElements.get('cr-sidebar-archive-group')) {
  customElements.define('cr-sidebar-archive-group', CrSidebarArchiveGroup);
}

export { CrSidebarArchiveGroup };
