// Injected on demand (chrome.scripting) into tabs of approved domains only.
// Reads link candidates from the DOM. It never reads form values, cookies or
// storage, and never executes anything derived from page text.
(() => {
  if (globalThis.__cretliExt) return;
  const DOC_HINT = /\.(pdf|csv)(\?|#|$)/i;

  function cssPath(el) {
    if (el.id && document.querySelectorAll(`#${CSS.escape(el.id)}`).length === 1) return `#${CSS.escape(el.id)}`;
    const parts = [];
    for (let node = el; node && node.nodeType === 1 && node !== document.body; node = node.parentElement) {
      const same = node.parentElement ? [...node.parentElement.children].filter((c) => c.tagName === node.tagName) : [];
      parts.unshift(`${node.tagName.toLowerCase()}${same.length > 1 ? `:nth-of-type(${same.indexOf(node) + 1})` : ''}`);
    }
    return `body > ${parts.join(' > ')}`;
  }

  function regex(pattern) {
    try { return pattern ? new RegExp(pattern, 'i') : null; } catch { return null; }
  }

  globalThis.__cretliExt = {
    list({ selector, match = {}, limit = 50 }) {
      const hrefRe = regex(match.hrefPattern);
      const textRe = regex(match.textPattern);
      const nodes = document.querySelectorAll(selector || 'a[href]');
      const items = [];
      for (const el of nodes) {
        const href = el.href || el.getAttribute?.('href') || '';
        if (!href.startsWith('https://')) continue;
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200);
        if (hrefRe && !hrefRe.test(href)) continue;
        if (textRe && !textRe.test(text)) continue;
        if (!selector && !hrefRe && !textRe && !DOC_HINT.test(href)) continue;
        const mimeHint = /\.csv(\?|#|$)/i.test(href) ? 'text/csv' : /\.pdf(\?|#|$)/i.test(href) ? 'application/pdf' : '';
        items.push({ selector: cssPath(el), href, text, mimeHint });
        if (items.length >= limit) break;
      }
      return { items };
    },
    /** Resolves one selector to exactly one https link, or reports why not. */
    resolve(selector) {
      let nodes;
      try { nodes = document.querySelectorAll(selector); } catch { return { error: 'E_SELECTOR' }; }
      if (nodes.length !== 1) return { error: 'E_SELECTOR' };
      const href = nodes[0].href || '';
      return href.startsWith('https://') ? { href } : { error: 'E_SELECTOR' };
    },
    /** Lists visible interactive form fields & buttons (never reads input values). */
    listElements({ selector, limit = 80 } = {}) {
      const query = selector || 'input, textarea, select, button, [role="button"], [role="combobox"], [role="option"]';
      let nodes;
      try { nodes = document.querySelectorAll(query); } catch { return { error: 'E_SELECTOR' }; }
      const elements = [];
      for (const el of nodes) {
        if (elements.length >= limit) break;
        const type = (el.getAttribute?.('type') || '').toLowerCase();
        if (type === 'password' || type === 'hidden') continue;
        const rect = el.getBoundingClientRect?.();
        const isFile = el.tagName === 'INPUT' && type === 'file';
        if (!isFile && (!rect || (rect.width === 0 && rect.height === 0))) continue;
        const labelEl = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : el.closest?.('label');
        const label = (el.getAttribute?.('aria-label') || labelEl?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200);
        elements.push({
          selector: cssPath(el),
          tag: el.tagName.toLowerCase(),
          type,
          role: (el.getAttribute?.('role') || '').slice(0, 32),
          name: (el.getAttribute?.('name') || '').slice(0, 100),
          label,
          placeholder: (el.getAttribute?.('placeholder') || '').slice(0, 200),
          text: (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ? '' : (el.textContent || '')).replace(/\s+/g, ' ').trim().slice(0, 200),
          disabled: Boolean(el.disabled || el.getAttribute?.('aria-disabled') === 'true'),
        });
      }
      return { elements };
    },
    /** React/Next.js compatible fill via native prototype value setter + input/change events. */
    fill({ selector, value }) {
      let nodes;
      try { nodes = document.querySelectorAll(selector); } catch { return { error: 'E_SELECTOR' }; }
      if (nodes.length !== 1) return { error: 'E_SELECTOR' };
      const el = nodes[0];
      const tag = el.tagName;
      if (tag === 'INPUT' && (el.type || '').toLowerCase() === 'password') return { error: 'E_SELECTOR' };
      el.focus?.();
      const proto = tag === 'TEXTAREA'
        ? HTMLTextAreaElement.prototype
        : tag === 'SELECT'
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, String(value));
      else el.value = String(value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { filled: true, selector };
    },
    click({ selector }) {
      let nodes;
      try { nodes = document.querySelectorAll(selector); } catch { return { error: 'E_SELECTOR' }; }
      if (nodes.length !== 1) return { error: 'E_SELECTOR' };
      const el = nodes[0];
      el.scrollIntoView?.({ block: 'center', behavior: 'instant' });
      el.click();
      return { clicked: true, selector };
    },
    /** Injects base64-encoded image files into <input type="file"> via DataTransfer. */
    uploadFiles({ selector, files = [] }) {
      let nodes;
      try { nodes = document.querySelectorAll(selector); } catch { return { error: 'E_SELECTOR' }; }
      if (nodes.length !== 1) return { error: 'E_SELECTOR' };
      const el = nodes[0];
      if (el.tagName !== 'INPUT' || (el.type || '').toLowerCase() !== 'file') return { error: 'E_SELECTOR' };
      const dt = new DataTransfer();
      for (const f of files) {
        const bin = atob(f.base64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        dt.items.add(new File([bytes], f.name, { type: f.mime }));
      }
      el.files = dt.files;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { uploaded: dt.files.length, selector };
    },
  };
})();
