/**
 * Flatten a lit TemplateResult into markup text (static parts plus primitive values), enough to
 * assert labels, data attributes and which action buttons a state renders. Directive results and
 * event handlers render as empty text.
 * @param {any} value
 * @returns {string}
 */
export function flattenLit(value) {
  if (value == null || typeof value === 'symbol' || typeof value === 'function' || typeof value === 'boolean') return '';
  if (Array.isArray(value)) return value.map(flattenLit).join('');
  if (typeof value === 'object' && Array.isArray(value.strings)) {
    // An unquoted attribute binding (`attr=${v}`) is printed quoted, like the browser serializes it.
    return value.strings.map((/** @type {string} */ part, /** @type {number} */ i) => {
      if (i >= value.values.length) return part;
      const bound = value.values[i];
      if (/[\w-]=$/.test(part)) return `${part}"${typeof bound === 'boolean' ? String(bound) : flattenLit(bound)}"`;
      return part + flattenLit(bound);
    }).join('');
  }
  if (typeof value === 'object') return '';
  return String(value);
}

/** @param {string} markup */
export function dataActions(markup) {
  return [...markup.matchAll(/data-action="([a-z]+)"/g)].map((m) => m[1]);
}
