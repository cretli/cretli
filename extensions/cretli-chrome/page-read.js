// DOM reading helper injected alongside content-script.js into approved tabs.
// Produces either paginated Markdown text or a compact landmark/block wireframe
// with rounded geometry and interactive element refs. Never reads password
// fields, input/textarea/select values, contenteditable text, hidden elements,
// scripts, or styles.
(() => {
  if (globalThis.__cretliPageRead) return;

  const DEFAULT_MAX_CHARS = 20_000;
  const MAX_CHARS_CAP = 60_000;
  const DEFAULT_MAX_NODES = 250;
  const MAX_NODES_CAP = 500;
  const MAX_NODE_TEXT = 120;
  // Wrapper elements consume DOM depth but do not consume bridge wireframe levels.
  const MAX_DOM_DEPTH = 96;
  const MAX_WIREFRAME_DEPTH = 20;
  const MAX_TAG_LEN = 32;
  const MAX_URL_LEN = 2000;
  const MAX_TITLE_LEN = 200;
  const MAX_ROLE_LEN = 32;
  const MAX_TYPE_LEN = 32;
  const MAX_NAME_LEN = 100;
  // Keep serialized page_read payloads well below the bridge's 1 MiB WebSocket text frame limit.
  const MAX_RESULT_BYTES = 512 * 1024;

  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'TITLE',
  ]);
  const FORM_VALUE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
  const EXCLUDED_SUB_TAGS = new Set(['OPTION', 'OPTGROUP', 'DATALIST']);
  const EXCLUDED_TEXT_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'OPTGROUP', 'DATALIST']);
  const VIRTUAL_TABLES = new Set(['ESS-TABLE', 'CONSOLE-TABLE', 'ESS-PARTICLE-TABLE']);
  const LANDMARK_TAGS = new Set([
    'HEADER', 'NAV', 'MAIN', 'ASIDE', 'FOOTER', 'SECTION', 'ARTICLE', 'FORM', 'TABLE', 'DIALOG',
  ]);
  const LANDMARK_ROLES = new Set([
    'banner', 'navigation', 'main', 'complementary', 'contentinfo', 'region', 'search',
    'form', 'dialog', 'alertdialog', 'table', 'grid', 'treegrid', 'row', 'tabpanel', 'tablist', 'toolbar', 'menu',
    'menubar', 'status', 'alert',
  ]);
  const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option',
    'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
    'menuitemradio', 'slider', 'spinbutton',
  ]);
  const BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DETAILS', 'DIALOG', 'DIV',
    'DL', 'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV',
    'OL', 'P', 'PRE', 'SECTION', 'SUMMARY', 'TABLE', 'UL',
  ]);

  function cssEscape(value) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(String(value));
    }
    return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  function getAttr(el, name) {
    if (!el || typeof el.getAttribute !== 'function') return null;
    const val = el.getAttribute(name);
    return val === undefined ? null : val;
  }

  function hasAttr(el, name) {
    if (!el) return false;
    if (typeof el.hasAttribute === 'function') return el.hasAttribute(name);
    return getAttr(el, name) !== null;
  }

  function tagOf(el) {
    return String(el?.tagName || '').toUpperCase();
  }

  function clampInt(value, min, max, fallback) {
    if (!Number.isInteger(value)) return fallback;
    return Math.min(max, Math.max(min, value));
  }

  function isPasswordOrHiddenInput(el) {
    if (tagOf(el) !== 'INPUT') return false;
    const type = String(getAttr(el, 'type') || el.type || '').toLowerCase();
    return type === 'password' || type === 'hidden';
  }

  function isFormValueTag(el) {
    return FORM_VALUE_TAGS.has(tagOf(el));
  }

  function isContentEditable(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable === true) return true;
    const attr = getAttr(el, 'contenteditable');
    if (attr === null) return false;
    const lower = String(attr).toLowerCase();
    return lower === '' || lower === 'true' || lower === 'plaintext-only';
  }

  function isExcludedTextElement(el) {
    if (!el || el.nodeType !== 1) return false;
    return EXCLUDED_TEXT_TAGS.has(tagOf(el)) || isContentEditable(el);
  }

  // Content scripts may reach closed shadow roots through chrome.dom; fall back to the open root.
  function shadowOf(el) {
    if (!el || el.nodeType !== 1) return null;
    try {
      const root = globalThis.chrome?.dom?.openOrClosedShadowRoot?.(el);
      if (root) return root;
    } catch {
      // Ignore and use the page-visible open root.
    }
    return el.shadowRoot || null;
  }

  // Follow the rendered tree across shadow roots and assigned slots.
  function composedParent(node) {
    return node?.assignedSlot || node?.parentElement || node?.getRootNode?.()?.host || null;
  }

  function queryAll(selector, root = document) {
    const found = new Set(root.querySelectorAll(selector));
    const visit = (scope) => {
      const own = shadowOf(scope);
      if (own) visit(own);
      for (const el of scope.querySelectorAll('*')) {
        const inner = shadowOf(el);
        if (inner) visit(inner);
      }
      if (scope !== root) {
        for (const el of scope.querySelectorAll(selector)) found.add(el);
      }
    };
    visit(root);
    return [...found];
  }

  function hasExcludedTextAncestor(node) {
    for (let cur = composedParent(node); cur && cur.nodeType === 1; cur = composedParent(cur)) {
      if (isExcludedTextElement(cur)) return true;
    }
    return false;
  }

  function isInExcludedTextSubtree(node) {
    let cur = node && node.nodeType === 1 ? node : composedParent(node);
    for (; cur && cur.nodeType === 1; cur = composedParent(cur)) {
      if (isExcludedTextElement(cur)) return true;
    }
    return false;
  }

  function isHiddenElement(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = tagOf(el);
    if (SKIP_TAGS.has(tag)) return true;
    if (shadowOf(el.parentElement) && !el.assignedSlot) return true;
    if (isPasswordOrHiddenInput(el)) return true;
    if (el.hidden === true || hasAttr(el, 'hidden')) return true;
    if (String(getAttr(el, 'aria-hidden') || '').toLowerCase() === 'true') return true;

    const inlineDisplay = String(el.style?.display || '').toLowerCase();
    const inlineVis = String(el.style?.visibility || '').toLowerCase();
    if (inlineDisplay === 'none' || inlineVis === 'hidden' || inlineVis === 'collapse') return true;

    if (typeof globalThis.getComputedStyle === 'function') {
      try {
        const cs = globalThis.getComputedStyle(el);
        if (cs) {
          const display = String(cs.display || '').toLowerCase();
          const visibility = String(cs.visibility || '').toLowerCase();
          if (display === 'none' || visibility === 'hidden' || visibility === 'collapse') return true;
        }
      } catch {
        // Ignore computed-style errors on detached or non-standard nodes.
      }
    }
    return false;
  }

  function isHiddenOrHasHiddenAncestor(node) {
    let cur = node && node.nodeType === 1 ? node : composedParent(node);
    for (; cur && cur.nodeType === 1; cur = composedParent(cur)) {
      if (isHiddenElement(cur)) return true;
    }
    return false;
  }

  const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

  function utf8ByteLength(str) {
    if (utf8Encoder) return utf8Encoder.encode(str).length;
    let bytes = 0;
    for (let i = 0; i < str.length; i += 1) {
      const code = str.charCodeAt(i);
      if (code <= 0x7f) bytes += 1;
      else if (code <= 0x7ff) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    }
    return bytes;
  }

  function jsonByteLength(value) {
    return utf8ByteLength(JSON.stringify(value));
  }

  function safeTag(el, fallback = '') {
    return cleanInlineText(tagOf(el).toLowerCase(), MAX_TAG_LEN) || fallback;
  }

  function getViewport() {
    const w = Number.isFinite(globalThis.innerWidth) && globalThis.innerWidth > 0
      ? globalThis.innerWidth
      : (Number.isFinite(document?.documentElement?.clientWidth) && document.documentElement.clientWidth > 0
        ? document.documentElement.clientWidth
        : 1280);
    const h = Number.isFinite(globalThis.innerHeight) && globalThis.innerHeight > 0
      ? globalThis.innerHeight
      : (Number.isFinite(document?.documentElement?.clientHeight) && document.documentElement.clientHeight > 0
        ? document.documentElement.clientHeight
        : 800);
    return { w, h };
  }

  function getRect(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    const r = el.getBoundingClientRect();
    if (!r || typeof r !== 'object') return null;
    const x = Number.isFinite(r.left) ? r.left : (Number.isFinite(r.x) ? r.x : 0);
    const y = Number.isFinite(r.top) ? r.top : (Number.isFinite(r.y) ? r.y : 0);
    const w = Number.isFinite(r.width) ? r.width : 0;
    const h = Number.isFinite(r.height) ? r.height : 0;
    const right = Number.isFinite(r.right) ? r.right : x + w;
    const bottom = Number.isFinite(r.bottom) ? r.bottom : y + h;
    return { x, y, w, h, right, bottom };
  }

  function isInViewport(rect, vp) {
    if (!rect) return true;
    // Allow zero-box wrappers positioned at origin (e.g. display:contents) so visible children still walk.
    if (rect.w <= 0 && rect.h <= 0) {
      if (rect.x === 0 && rect.y === 0) return true;
      return rect.x >= 0 && rect.x < vp.w && rect.y >= 0 && rect.y < vp.h;
    }
    return rect.bottom > 0 && rect.right > 0 && rect.y < vp.h && rect.x < vp.w;
  }

  function isInteractiveElement(el) {
    if (!el || el.nodeType !== 1 || isHiddenOrHasHiddenAncestor(el)) return false;
    const tag = tagOf(el);
    if (tag === 'A') {
      const href = getAttr(el, 'href') || el.href || '';
      return String(href).length > 0;
    }
    if (tag === 'BUTTON' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'SUMMARY') return true;
    if (tag === 'INPUT') return !isPasswordOrHiddenInput(el);
    const role = String(getAttr(el, 'role') || '').trim().toLowerCase();
    return INTERACTIVE_ROLES.has(role);
  }

  function isZeroSizedInteractive(el, rect) {
    if (!rect) return false;
    const tag = tagOf(el);
    const type = String(getAttr(el, 'type') || el.type || '').toLowerCase();
    if (tag === 'INPUT' && type === 'file') return false;
    return rect.w <= 0 && rect.h <= 0;
  }

  function childNodesOf(node) {
    if (tagOf(node) === 'SLOT' && typeof node.assignedNodes === 'function') {
      const assigned = node.assignedNodes({ flatten: true });
      if (assigned.length) return [...assigned];
    }
    const shadow = shadowOf(node);
    if (shadow) return childNodesOf(shadow);
    if (node?.childNodes && typeof node.childNodes[Symbol.iterator] === 'function') {
      return [...node.childNodes];
    }
    if (node?.children && typeof node.children[Symbol.iterator] === 'function') {
      return [...node.children];
    }
    return [];
  }

  function elementChildrenOf(node) {
    return childNodesOf(node).filter((child) => child && child.nodeType === 1);
  }

  function extractSafeText(node, skipSet, viewportOnly, vp, depth = 0) {
    if (!node || depth > MAX_DOM_DEPTH) return '';
    if (depth === 0) {
      if (isHiddenOrHasHiddenAncestor(node) || isInExcludedTextSubtree(node)) return '';
    }
    if (node.nodeType === 3) {
      return String(node.nodeValue ?? node.textContent ?? '');
    }
    if (node.nodeType !== 1) return '';
    if (skipSet && skipSet.has(node)) return '';
    if (depth > 0 && (isHiddenElement(node) || isExcludedTextElement(node))) return '';
    if (viewportOnly && !isInViewport(getRect(node), vp)) return '';

    const parts = [];
    for (const child of childNodesOf(node)) {
      if (!child) continue;
      const chunk = extractSafeText(child, skipSet, viewportOnly, vp, depth + 1);
      if (!chunk) continue;
      const isBlock = child.nodeType === 1 && BLOCK_TAGS.has(tagOf(child));
      if (isBlock && parts.length) parts.push(' ');
      parts.push(chunk);
      if (isBlock) parts.push(' ');
    }
    return parts.join('');
  }

  function cleanInlineText(raw, maxLen = 0) {
    const collapsed = String(raw || '').replace(/\s+/g, ' ').trim();
    return maxLen > 0 ? collapsed.slice(0, maxLen) : collapsed;
  }

  function extractLabel(el, vp) {
    if (!el || el.nodeType !== 1 || isHiddenOrHasHiddenAncestor(el)) return '';

    const ariaLabel = cleanInlineText(getAttr(el, 'aria-label'), MAX_NODE_TEXT);
    if (ariaLabel) return ariaLabel;

    const labelRoot = el.getRootNode?.() || document;
    const labelledBy = cleanInlineText(getAttr(el, 'aria-labelledby'));
    if (labelledBy && typeof labelRoot?.getElementById === 'function') {
      const pieces = [];
      for (const id of labelledBy.split(/\s+/)) {
        const refEl = labelRoot.getElementById(id);
        if (refEl && !isHiddenOrHasHiddenAncestor(refEl) && !isInExcludedTextSubtree(refEl)) {
          const text = cleanInlineText(extractSafeText(refEl, null, false, vp));
          if (text) pieces.push(text);
        }
      }
      const joined = cleanInlineText(pieces.join(' '), MAX_NODE_TEXT);
      if (joined) return joined;
    }

    const tag = tagOf(el);
    if (FORM_VALUE_TAGS.has(tag)) {
      let labelEl = null;
      if (el.id && typeof labelRoot?.querySelectorAll === 'function') {
        try {
          const matches = labelRoot.querySelectorAll(`label[for="${cssEscape(el.id)}"]`);
          for (const candidate of matches) {
            if (!isHiddenOrHasHiddenAncestor(candidate) && !isInExcludedTextSubtree(candidate)) {
              labelEl = candidate;
              break;
            }
          }
        } catch {
          labelEl = null;
        }
      } else if (el.id && typeof labelRoot?.querySelector === 'function') {
        try {
          labelEl = labelRoot.querySelector(`label[for="${cssEscape(el.id)}"]`);
        } catch {
          labelEl = null;
        }
      }
      if (!labelEl && typeof el.closest === 'function') {
        labelEl = el.closest('label');
      }
      if (labelEl && !isHiddenOrHasHiddenAncestor(labelEl) && !isInExcludedTextSubtree(labelEl)) {
        const labelText = cleanInlineText(extractSafeText(labelEl, null, false, vp), MAX_NODE_TEXT);
        if (labelText) return labelText;
      }
    }

    return cleanInlineText(getAttr(el, 'title'), MAX_NODE_TEXT);
  }

  function collectTableRows(tableEl, viewportOnly, vp) {
    const rows = [];
    function scan(container) {
      for (const child of elementChildrenOf(container)) {
        if (isHiddenElement(child) || isExcludedTextElement(child)) continue;
        if (viewportOnly && !isInViewport(getRect(child), vp)) continue;
        const t = tagOf(child);
        if (t === 'TR') {
          rows.push(child);
        } else if (t === 'THEAD' || t === 'TBODY' || t === 'TFOOT') {
          scan(child);
        }
      }
    }
    scan(tableEl);
    return rows;
  }

  function renderTable(tableEl, viewportOnly, vp) {
    if (!tableEl || tableEl.nodeType !== 1) return '';
    if (isHiddenOrHasHiddenAncestor(tableEl) || isInExcludedTextSubtree(tableEl)) return '';
    if (viewportOnly && !isInViewport(getRect(tableEl), vp)) return '';
    const trList = collectTableRows(tableEl, viewportOnly, vp);
    const matrix = [];
    let maxCols = 0;
    for (const tr of trList) {
      const cells = [];
      for (const cell of elementChildrenOf(tr)) {
        const ct = tagOf(cell);
        if (ct !== 'TH' && ct !== 'TD') continue;
        if (isHiddenElement(cell) || isExcludedTextElement(cell)) continue;
        if (viewportOnly && !isInViewport(getRect(cell), vp)) continue;
        const cellText = cleanInlineText(extractSafeText(cell, null, viewportOnly, vp)).replace(/\|/g, '\\|');
        cells.push(cellText);
      }
      if (cells.some((c) => c.length > 0)) {
        matrix.push(cells);
        if (cells.length > maxCols) maxCols = cells.length;
      }
    }
    if (!matrix.length || maxCols === 0) return '';
    const lines = [];
    for (let i = 0; i < matrix.length; i += 1) {
      const row = matrix[i];
      while (row.length < maxCols) row.push('');
      lines.push(`| ${row.join(' | ')} |`);
      if (i === 0) {
        lines.push(`| ${Array(maxCols).fill('---').join(' | ')} |`);
      }
    }
    return `\n\n${lines.join('\n')}\n\n`;
  }

  function renderList(listEl, listDepth, viewportOnly, vp) {
    if (!listEl || listEl.nodeType !== 1) return '';
    if (isHiddenOrHasHiddenAncestor(listEl) || isInExcludedTextSubtree(listEl)) return '';
    if (viewportOnly && !isInViewport(getRect(listEl), vp)) return '';
    const ordered = tagOf(listEl) === 'OL';
    const indent = '  '.repeat(listDepth);
    const lines = [];
    let index = 0;

    for (const child of elementChildrenOf(listEl)) {
      if (tagOf(child) !== 'LI') continue;
      if (isHiddenElement(child) || isExcludedTextElement(child)) continue;
      if (viewportOnly && !isInViewport(getRect(child), vp)) continue;

      const inlineParts = [];
      const nestedBlocks = [];
      for (const liChild of childNodesOf(child)) {
        if (!liChild) continue;
        if (liChild.nodeType === 1 && (tagOf(liChild) === 'UL' || tagOf(liChild) === 'OL')) {
          const nested = renderList(liChild, listDepth + 1, viewportOnly, vp).trimEnd();
          if (nested) nestedBlocks.push(nested.replace(/^\n+/, ''));
        } else {
          inlineParts.push(extractSafeText(liChild, null, viewportOnly, vp));
        }
      }
      const itemText = cleanInlineText(inlineParts.join(' '));
      if (!itemText && !nestedBlocks.length) continue;
      index += 1;
      const marker = ordered ? `${index}.` : '-';
      if (itemText) {
        lines.push(`${indent}${marker} ${itemText}`);
      }
      for (const nested of nestedBlocks) {
        lines.push(nested);
      }
    }
    if (!lines.length) return '';
    return listDepth === 0 ? `\n\n${lines.join('\n')}\n\n` : `\n${lines.join('\n')}`;
  }

  const CELL_ROLES = new Set(['cell', 'gridcell', 'rowheader', 'columnheader']);

  // Keep virtualized ARIA rows together, including when a selector targets just one row.
  // Mixed or wrapped content falls back to the ordinary recursive reader.
  function renderAriaRow(row, viewportOnly, vp, depth) {
    const cells = [];
    for (const child of childNodesOf(row)) {
      if (child.nodeType === 3 && child.nodeValue.trim()) return null;
      if (child.nodeType !== 1 || isHiddenElement(child) || isExcludedTextElement(child)) continue;
      if (!CELL_ROLES.has(getAttr(child, 'role'))) return null;
      if (viewportOnly && !isInViewport(getRect(child), vp)) continue;
      cells.push(cleanInlineText(extractSafeText(child, null, viewportOnly, vp, depth + 1)).replace(/\|/g, '\\|'));
    }
    return cells.some(Boolean) ? `\n| ${cells.join(' | ')} |\n` : null;
  }

  function renderMarkdownNode(node, viewportOnly, vp, depth = 0) {
    if (!node || depth > MAX_DOM_DEPTH) return '';
    if (depth === 0) {
      if (isHiddenOrHasHiddenAncestor(node) || isInExcludedTextSubtree(node)) return '';
    }
    if (node.nodeType === 3) {
      const raw = String(node.nodeValue ?? node.textContent ?? '');
      if (!raw) return '';
      return raw.replace(/\s+/g, ' ');
    }
    if (node.nodeType !== 1) return '';
    if (depth > 0 && (isHiddenElement(node) || isExcludedTextElement(node))) return '';
    if (viewportOnly && !isInViewport(getRect(node), vp)) return '';

    const tag = tagOf(node);
    if (HEADING_TAGS.has(tag)) {
      const level = Number(tag[1]);
      const heading = cleanInlineText(extractSafeText(node, null, viewportOnly, vp));
      return heading ? `\n\n${'#'.repeat(level)} ${heading}\n\n` : '';
    }
    if (tag === 'HR') return '\n\n---\n\n';
    if (tag === 'BR') return '\n';
    if (tag === 'UL' || tag === 'OL') return renderList(node, 0, viewportOnly, vp);
    if (tag === 'TABLE') {
      const table = renderTable(node, viewportOnly, vp);
      if (table) return table;
      // Custom row hosts may wrap ARIA rows instead of using native tr/td.
    }
    if (getAttr(node, 'role') === 'row') {
      const row = renderAriaRow(node, viewportOnly, vp, depth);
      if (row !== null) return row;
    }
    if (tag === 'PRE') {
      const preText = extractSafeText(node, null, viewportOnly, vp).trim();
      return preText ? `\n\n${preText}\n\n` : '';
    }

    const parts = [];
    for (const child of childNodesOf(node)) {
      const chunk = renderMarkdownNode(child, viewportOnly, vp, depth + 1);
      if (chunk) parts.push(chunk);
    }
    const content = parts.join('');
    if (!content.trim()) return '';
    if (BLOCK_TAGS.has(tag)) {
      return `\n\n${content.trim()}\n\n`;
    }
    return content;
  }

  function normalizeMarkdown(raw) {
    const lines = String(raw || '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => {
        // Keep leading indentation on nested list items; normalize other lines cleanly.
        const listIndent = /^(\s+)(?:[-*] |\d+\. )/.exec(line);
        if (listIndent) {
          return `${listIndent[1]}${line.slice(listIndent[1].length).replace(/[ \t]+/g, ' ').trimEnd()}`;
        }
        return line.replace(/[ \t]+/g, ' ').trim();
      });
    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  function fitTextResultToBudget(result, fullText, start, maxBytes) {
    if (jsonByteLength(result) <= maxBytes) return result;
    let lo = 0;
    let hi = result.text.length;
    let best = null;
    while (lo <= hi) {
      const rawMid = Math.floor((lo + hi) / 2);
      let cut = rawMid;
      if (cut > 0 && cut < result.text.length) {
        const lastCode = result.text.charCodeAt(cut - 1);
        if (lastCode >= 0xd800 && lastCode <= 0xdbff) cut -= 1;
      }
      const text = fullText.slice(start, start + cut);
      const truncated = start + text.length < result.total_chars;
      const candidate = {
        ...result,
        text,
        truncated,
        next_offset: truncated ? start + text.length : null,
      };
      if (jsonByteLength(candidate) <= maxBytes) {
        best = candidate;
        lo = rawMid + 1;
      } else {
        hi = rawMid - 1;
      }
    }
    return best || { error: 'E_LIMIT' };
  }

  function pruneWireframeNodes(nodes, limit) {
    let remaining = limit;
    let count = 0;
    function take(list) {
      const out = [];
      for (const node of list) {
        if (remaining <= 0) break;
        remaining -= 1;
        count += 1;
        const copy = { ...node };
        if (Array.isArray(node.children) && node.children.length) {
          const kids = take(node.children);
          if (kids.length) copy.children = kids;
          else delete copy.children;
        }
        out.push(copy);
      }
      return out;
    }
    return { nodes: take(nodes), count };
  }

  function fitWireframeResultToBudget(result, maxBytes) {
    if (jsonByteLength(result) <= maxBytes) return result;
    let lo = 0;
    let hi = result.node_count;
    let best = null;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const pruned = pruneWireframeNodes(result.nodes, mid);
      const candidate = {
        ...result,
        nodes: pruned.nodes,
        node_count: pruned.count,
        truncated: true,
      };
      if (jsonByteLength(candidate) <= maxBytes) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best || { error: 'E_LIMIT' };
  }

  function buildTextResult(roots, opts, vp, meta) {
    const viewportOnly = opts.viewport_only === true;
    const maxChars = clampInt(opts.max_chars, 1, MAX_CHARS_CAP, DEFAULT_MAX_CHARS);
    const offset = clampInt(opts.offset, 0, Number.MAX_SAFE_INTEGER, 0);

    const chunks = [];
    for (const root of roots) {
      const rendered = renderMarkdownNode(root, viewportOnly, vp, 0);
      if (rendered.trim()) chunks.push(rendered);
    }
    const fullText = normalizeMarkdown(chunks.join('\n\n'));
    const totalChars = fullText.length;
    const start = Math.min(offset, totalChars);
    const text = fullText.slice(start, start + maxChars);
    const truncated = start + text.length < totalChars;
    const nextOffset = truncated ? start + text.length : null;

    return fitTextResultToBudget({
      mode: 'text',
      url: meta.url,
      title: meta.title,
      ...(meta.tables_pending ? { tables_pending: true } : {}),
      text,
      offset: start,
      next_offset: nextOffset,
      total_chars: totalChars,
      truncated,
    }, fullText, start, MAX_RESULT_BYTES);
  }

  function buildWireframeResult(roots, opts, vp, meta, registerRef) {
    const viewportOnly = opts.viewport_only === true;
    const maxNodes = clampInt(opts.max_nodes, 1, MAX_NODES_CAP, DEFAULT_MAX_NODES);
    let nodeCount = 0;
    let truncated = false;
    const emittedEls = new Set();

    function walk(el, depth, level = 0) {
      if (!el || el.nodeType !== 1) return [];
      if (depth === 0 ? isHiddenOrHasHiddenAncestor(el) : isHiddenElement(el)) return [];
      const tag = tagOf(el);
      if (EXCLUDED_SUB_TAGS.has(tag) || hasExcludedTextAncestor(el)) return [];
      const rect = getRect(el);
      if (viewportOnly && !isInViewport(rect, vp)) return [];

      const role = cleanInlineText(getAttr(el, 'role'), MAX_ROLE_LEN).toLowerCase();
      const interactive = isInteractiveElement(el);
      const landmark = (meta.tables_pending && VIRTUAL_TABLES.has(tag)) || LANDMARK_TAGS.has(tag) || LANDMARK_ROLES.has(role);
      const heading = HEADING_TAGS.has(tag) || role === 'heading';
      const labeledBlock = Boolean(getAttr(el, 'aria-label') || getAttr(el, 'aria-labelledby')) && BLOCK_TAGS.has(tag);
      const significant = interactive || landmark || heading || labeledBlock;

      if (!significant) {
        if (isExcludedTextElement(el)) return [];
        if (depth >= MAX_DOM_DEPTH) {
          truncated = true;
          return [];
        }
        const out = [];
        for (const child of elementChildrenOf(el)) {
          out.push(...walk(child, depth + 1, level));
        }
        return out;
      }

      if (interactive && isZeroSizedInteractive(el, rect)) return [];
      if (nodeCount >= maxNodes) {
        truncated = true;
        return [];
      }

      nodeCount += 1;
      emittedEls.add(el);

      const children = [];
      if (!isInExcludedTextSubtree(el)) {
        for (const child of elementChildrenOf(el)) {
          if (depth >= MAX_DOM_DEPTH || level >= MAX_WIREFRAME_DEPTH) {
            truncated = true;
            break;
          }
          children.push(...walk(child, depth + 1, level + 1));
        }
      }

      const node = {
        tag: safeTag(el, 'div'),
        x: rect ? Math.round(rect.x) : 0,
        y: rect ? Math.round(rect.y) : 0,
        w: rect ? Math.round(rect.w) : 0,
        h: rect ? Math.round(rect.h) : 0,
      };
      if (role) node.role = role;
      if (tag === 'INPUT' || tag === 'BUTTON') {
        const type = cleanInlineText(getAttr(el, 'type') || el.type || '', MAX_TYPE_LEN).toLowerCase();
        if (type) node.type = type;
      }
      const name = cleanInlineText(getAttr(el, 'name'), MAX_NAME_LEN);
      if (name) node.name = name;

      const label = extractLabel(el, vp);
      if (tag === 'INPUT' || tag === 'TEXTAREA') {
        const placeholder = cleanInlineText(getAttr(el, 'placeholder'), MAX_NODE_TEXT);
        if (placeholder) node.placeholder = placeholder;
      }

      // Never read text/values from input, textarea, select, option/optgroup/datalist, or contenteditable subtrees.
      let ownText = '';
      if (!isInExcludedTextSubtree(el)) {
        const skipChildren = new Set();
        for (const child of elementChildrenOf(el)) {
          collectEmitted(child, skipChildren);
        }
        ownText = cleanInlineText(extractSafeText(el, skipChildren, viewportOnly, vp), MAX_NODE_TEXT);
      }

      if (label && label !== ownText) node.label = label;
      if (ownText) node.text = ownText;
      if (interactive && typeof registerRef === 'function') {
        node.ref = registerRef(el);
      }
      if (el.disabled === true || String(getAttr(el, 'aria-disabled') || '').toLowerCase() === 'true') {
        node.disabled = true;
      }
      if (children.length) node.children = children;
      return [node];
    }

    function collectEmitted(el, targetSet, depth = 0) {
      if (depth > MAX_DOM_DEPTH) return;
      if (!el || el.nodeType !== 1) return;
      if (emittedEls.has(el)) {
        targetSet.add(el);
        return;
      }
      for (const child of elementChildrenOf(el)) {
        collectEmitted(child, targetSet, depth + 1);
      }
    }

    const nodes = [];
    for (const root of roots) {
      const rootNodes = walk(root, 0);
      if (rootNodes.length) {
        nodes.push(...rootNodes);
      } else if (nodeCount < maxNodes && !isHiddenOrHasHiddenAncestor(root) && !isInExcludedTextSubtree(root)) {
        // Plain page/fragment with no landmarks or interactive controls: emit a summary block.
        const text = cleanInlineText(extractSafeText(root, null, viewportOnly, vp), MAX_NODE_TEXT);
        if (text) {
          const rect = getRect(root);
          nodeCount += 1;
          nodes.push({
            tag: safeTag(root, 'body'),
            text,
            x: rect ? Math.round(rect.x) : 0,
            y: rect ? Math.round(rect.y) : 0,
            w: rect ? Math.round(rect.w) : 0,
            h: rect ? Math.round(rect.h) : 0,
          });
        }
      }
    }

    return fitWireframeResultToBudget({
      mode: 'wireframe',
      url: meta.url,
      title: meta.title,
      ...(meta.tables_pending ? { tables_pending: true } : {}),
      viewport: { w: Math.round(vp.w), h: Math.round(vp.h) },
      nodes,
      node_count: nodeCount,
      truncated,
    }, MAX_RESULT_BYTES);
  }

  function isComposedDescendant(ancestor, node) {
    for (let cur = composedParent(node); cur; cur = composedParent(cur)) {
      if (cur === ancestor) return true;
    }
    return false;
  }

  function resolveRoots(selector) {
    if (typeof selector === 'string' && selector.trim()) {
      let matched;
      try {
        matched = queryAll(selector.trim());
      } catch {
        return { error: 'E_SELECTOR' };
      }
      if (!matched.length) return { error: 'E_SELECTOR' };
      // Drop nested duplicates when selector matches both an ancestor and its descendant.
      const deduped = matched.filter((el) => !matched.some((other) => other !== el && isComposedDescendant(other, el)));
      const visible = deduped.filter((el) => !isHiddenOrHasHiddenAncestor(el));
      return { roots: visible };
    }
    const body = document?.body || document?.documentElement;
    if (!body || isHiddenOrHasHiddenAncestor(body)) return { roots: [] };
    return { roots: [body] };
  }

  function readPage(opts = {}, { registerRef } = {}) {
    const mode = opts.mode === undefined ? 'text' : opts.mode;
    if (mode !== 'text' && mode !== 'wireframe') return { error: 'E_INVALID_ARGS' };
    const resolved = resolveRoots(opts.selector);
    if (resolved.error) return resolved;

    const vp = getViewport();
    const meta = {
      url: String(globalThis.location?.href || document?.URL || '').slice(0, MAX_URL_LEN),
      title: cleanInlineText(document?.title || '', MAX_TITLE_LEN),
    };
    // Only inspect visible, in-scope grids. Missing rows do not imply an empty dataset.
    const pending = resolved.roots.some((root) => {
      const grids = [...(root.querySelectorAll?.('ess-table, console-table, ess-particle-table') || [])];
      if (VIRTUAL_TABLES.has(tagOf(root))) grids.push(root);
      return grids.some((grid) => !isHiddenOrHasHiddenAncestor(grid) && !isInExcludedTextSubtree(grid)
        && (!opts.viewport_only || isInViewport(getRect(grid), vp))
        && !extractSafeText(grid, null, false, vp).trim());
    });
    if (pending) meta.tables_pending = true;
    if (mode === 'wireframe') return buildWireframeResult(resolved.roots, opts, vp, meta, registerRef);
    return buildTextResult(resolved.roots, opts, vp, meta);
  }

  globalThis.__cretliPageRead = {
    readPage,
    queryAll,
    shadowOf,
    safeText: (el) => extractSafeText(el, null, false, getViewport()),
    extractLabel: (el) => extractLabel(el, getViewport()),
    isHiddenElement,
    isHiddenOrHasHiddenAncestor,
    isPasswordOrHiddenInput,
    isFormValueTag,
    isInExcludedTextSubtree,
    isInteractiveElement,
    MAX_RESULT_BYTES,
  };
})();
