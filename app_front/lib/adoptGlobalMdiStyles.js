/**
 * Material Design Icons inside a shadow root.
 *
 * The MDI font face is global, but the `.mdi` / `.mdi-<name>::before` rules that pick the glyph do
 * not pierce a shadow boundary. Components that slot light-DOM `.mdi` spans (for example
 * `cr-todo-review-badge`) render empty boxes when their host lives in another component's shadow
 * root. This adopts a copy of the page's MDI class rules into such a shadow root.
 */

const MDI_SELECTOR = /(^|[\s,])\.mdi(?:-[\w-]+)?(?:::before|\b)/;

/** @type {CSSStyleSheet | null} */
let cachedSheet = null;
let cachedRuleCount = -1;

/**
 * CSS text of the MDI class rules found in the given style sheets (`@font-face` and keyframes stay
 * global; only plain style rules whose selector names an `.mdi` class are copied).
 *
 * @param {Iterable<{ cssRules?: ArrayLike<{ selectorText?: string, cssText: string }> }>} sheets
 * @returns {{ cssText: string, count: number }}
 */
export function collectMdiCssText(sheets) {
  const parts = [];
  for (const sheet of sheets) {
    let rules;
    try {
      rules = sheet?.cssRules;
    } catch {
      // Cross-origin sheet: its rules are not readable and cannot be the bundled MDI subset.
      continue;
    }
    if (!rules) continue;
    for (let i = 0; i < rules.length; i += 1) {
      const rule = rules[i];
      if (typeof rule?.selectorText === 'string' && MDI_SELECTOR.test(rule.selectorText)) parts.push(rule.cssText);
    }
  }
  return { cssText: parts.join('\n'), count: parts.length };
}

/**
 * Add the page's MDI class rules to a shadow root once. Safe to call on every connect.
 *
 * @param {ShadowRoot | null | undefined} root
 */
export function adoptGlobalMdiStyles(root) {
  if (!root || typeof document === 'undefined' || typeof CSSStyleSheet === 'undefined') return;
  if (!('adoptedStyleSheets' in root)) return;
  const { cssText, count } = collectMdiCssText(Array.from(document.styleSheets));
  if (!count) return;
  if (!cachedSheet || count !== cachedRuleCount) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(cssText);
    cachedSheet = sheet;
    cachedRuleCount = count;
  }
  const current = root.adoptedStyleSheets.filter((sheet) => sheet !== cachedSheet);
  root.adoptedStyleSheets = [...current, cachedSheet];
}
