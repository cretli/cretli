/**
 * Project triggers: where a project "lives" on the phone, so the Cretli Android
 * companion can attach a report to the right project by itself.
 *
 *   packages  Android application ids (`com.acme.app`)
 *   urls      host[/path] patterns; `*.` host prefix and `*` in the path are wildcards
 *             (`example.com`, `*.example.com/admin/*`, `localhost:3000`)
 *   screens   { pattern, note }: a screen name or URL path pattern with a short hint
 *             for the agent (e.g. which module or files implement that screen)
 *
 * Validation throws through the caller-supplied `invalid(field)` so the registry
 * keeps one error format; matching is pure and shared with the resolver.
 */

export const TRIGGER_LIMITS = Object.freeze({ packages: 50, urls: 50, screens: 100, pattern: 300, note: 300 });

export const ANDROID_PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const TRIGGER_KEYS = new Set(['packages', 'urls', 'screens']);
const SCREEN_KEYS = new Set(['pattern', 'note']);
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** At most this many `*` per pattern, so matching cost stays small and predictable. */
export const MAX_WILDCARDS = 8;

/**
 * Canonical `host[:port][/path]` form of a URL pattern, or '' when it is not one.
 * The host goes through the WHATWG URL parser (lower case, IDN to punycode, no
 * trailing dot); a default port (443 for https, 80 for http, both without a scheme) is
 * dropped, exactly as the parser drops it from page URLs. Explicit HTTPS on port
 * 80 and HTTP on port 443 retain their scheme so normalization stays idempotent. Query, fragment and
 * userinfo are refused because they can never match and may carry secrets.
 *
 * @param {string} raw
 */
export function canonicalUrlPattern(raw) {
  let value = String(raw || '').trim();
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(value);
  if (scheme && !/^https?$/i.test(scheme[1])) return '';
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  if (!value || /[?#@\s\\]/.test(value)) return '';
  const slash = value.indexOf('/');
  const hostPart = slash < 0 ? value : value.slice(0, slash);
  let path = slash < 0 ? '' : value.slice(slash);
  const wildcardHost = hostPart.startsWith('*.');
  const bareHost = wildcardHost ? hostPart.slice(2) : hostPart;
  if (!bareHost || bareHost.includes('*')) return '';
  let parsed;
  try {
    parsed = new URL(`${scheme && /^http$/i.test(scheme[1]) ? 'http' : 'https'}://${bareHost}/`);
  } catch {
    return '';
  }
  if (!scheme && parsed.port === '80') parsed.port = '';
  const hostname = parsed.hostname.replace(/\.$/, '');
  if (!hostname || !/^[a-z0-9.-]+$/.test(hostname) || hostname.startsWith('.') || hostname.includes('..')) return '';
  const host = parsed.port ? `${hostname}:${parsed.port}` : hostname;
  if (path) {
    // Percent-encode like page URLs (`/zażółć` -> `/za%C5%BC...`); `*` is left as is by the parser.
    try {
      path = new URL(path, 'https://pattern.invalid').pathname;
    } catch {
      return '';
    }
  }
  path = path.replace(/\/+$/, '');
  const pattern = `${wildcardHost ? '*.' : ''}${host}${path}`;
  if ((pattern.match(/\*/g) || []).length > MAX_WILDCARDS + (wildcardHost ? 1 : 0)) return '';
  const retainedScheme = scheme && (parsed.port === '80' || parsed.port === '443')
    ? `${scheme[1].toLowerCase()}://` : '';
  return `${retainedScheme}${pattern}`;
}

/**
 * @param {unknown} value
 * @param {(field: string) => never} invalid
 * @returns {{ packages: string[], urls: string[], screens: Array<{ pattern: string, note: string }> }}
 */
export function normalizeTriggers(value, invalid) {
  const empty = { packages: [], urls: [], screens: [] };
  if (value === undefined || value === null) return empty;
  if (typeof value !== 'object' || Array.isArray(value)) invalid('triggers');
  const record = /** @type {Record<string, any>} */ (value);
  for (const key of Object.keys(record)) {
    if (!TRIGGER_KEYS.has(key)) invalid(`triggers.${key}`);
  }
  const list = (key, max) => {
    const raw = record[key];
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || raw.length > max) invalid(`triggers.${key}`);
    return raw;
  };
  const text = (raw, field, max) => {
    if (typeof raw !== 'string') invalid(field);
    const out = raw.trim();
    if (out.length > max || CONTROL_RE.test(out)) invalid(field);
    return out;
  };
  const packages = list('packages', TRIGGER_LIMITS.packages).map((raw, i) => {
    const out = text(raw, `triggers.packages[${i}]`, 255);
    if (!ANDROID_PACKAGE_RE.test(out)) invalid(`triggers.packages[${i}]`);
    return out;
  });
  const urls = list('urls', TRIGGER_LIMITS.urls).map((raw, i) => {
    const out = canonicalUrlPattern(text(raw, `triggers.urls[${i}]`, TRIGGER_LIMITS.pattern));
    if (!out) invalid(`triggers.urls[${i}]`);
    return out;
  });
  const screens = list('screens', TRIGGER_LIMITS.screens).map((raw, i) => {
    const field = `triggers.screens[${i}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid(field);
    for (const key of Object.keys(raw)) {
      if (!SCREEN_KEYS.has(key)) invalid(`${field}.${key}`);
    }
    const pattern = text(raw.pattern, `${field}.pattern`, TRIGGER_LIMITS.pattern);
    // `=>` separates pattern and note in the one-per-line editor, so it cannot be part of a pattern.
    if (!pattern || pattern.includes('=>') || (pattern.match(/\*/g) || []).length > MAX_WILDCARDS) invalid(`${field}.pattern`);
    return { pattern, note: raw.note == null ? '' : text(raw.note, `${field}.note`, TRIGGER_LIMITS.note) };
  });
  return { packages: [...new Set(packages)], urls: [...new Set(urls)], screens };
}

/**
 * Whether `text` matches `pattern`, where `*` matches any run of characters.
 * Greedy two-pointer matching with one backtrack point: O(len(text) * len(pattern))
 * in the worst case, never exponential (a RegExp of `.*` runs can backtrack
 * catastrophically on hostile input).
 *
 * @param {string} pattern
 * @param {string} text
 * @param {{ ignoreCase?: boolean }} [options]
 */
export function wildcardMatch(pattern, text, { ignoreCase = false } = {}) {
  const p = ignoreCase ? pattern.toLowerCase() : pattern;
  const t = ignoreCase ? text.toLowerCase() : text;
  let pi = 0;
  let ti = 0;
  let star = -1;
  let mark = 0;
  while (ti < t.length) {
    if (pi < p.length && p[pi] !== '*' && p[pi] === t[ti]) {
      pi += 1;
      ti += 1;
    } else if (pi < p.length && p[pi] === '*') {
      star = pi;
      mark = ti;
      pi += 1;
    } else if (star >= 0) {
      pi = star + 1;
      mark += 1;
      ti = mark;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === '*') pi += 1;
  return pi === p.length;
}

/**
 * Whether a URL matches a stored `host[:port][/path]` pattern (or the retained
 * `https://host:80` / `http://host:443` forms). A pattern without
 * a path matches every path of that host; a path pattern also matches below it
 * when it ends with `*`. A pattern without a port matches only the default port.
 *
 * @param {string} pattern canonical pattern
 * @param {string} url absolute http(s) URL
 */
export function urlMatchesPattern(pattern, url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  const scheme = /^(https?):\/\//.exec(pattern);
  if (scheme) {
    if (parsed.protocol !== `${scheme[1]}:`) return false;
    pattern = pattern.slice(scheme[0].length);
  }
  const slash = pattern.indexOf('/');
  const hostPattern = slash < 0 ? pattern : pattern.slice(0, slash);
  const pathPattern = slash < 0 ? '' : pattern.slice(slash);
  const hostname = parsed.hostname.replace(/\.$/, '');
  const host = parsed.port ? `${hostname}:${parsed.port}` : hostname;
  if (hostPattern.startsWith('*.')) {
    const base = hostPattern.slice(2);
    if (host !== base && !host.endsWith(`.${base}`)) return false;
  } else if (host !== hostPattern) {
    return false;
  }
  if (!pathPattern) return true;
  const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  // Paths are case-sensitive on most servers; only the host is case-folded (by the parser).
  return wildcardMatch(pathPattern, pathname);
}

/**
 * Whether a screen pattern matches the screen name or the URL path.
 * @param {string} pattern
 * @param {{ screen?: string, url?: string }} context
 */
export function screenMatchesPattern(pattern, { screen = '', url = '' }) {
  // Screen names come from app code with inconsistent casing; URL paths stay case-sensitive.
  if (screen && wildcardMatch(pattern, screen, { ignoreCase: true })) return true;
  if (!url) return false;
  try {
    const pathname = new URL(url).pathname.replace(/\/+$/, '') || '/';
    return wildcardMatch(pattern, pathname);
  } catch {
    return false;
  }
}
