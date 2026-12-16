/**
 * Leaf file-scope extraction and collision checks for parallel todo siblings.
 */

import { listExistingFilePathsInLeafBody } from './model-pick-leaf-size.js';

/**
 * @param {any | null | undefined} item
 * @returns {string}
 */
function readTodoParentId(item) {
  if (!item || typeof item.parentId !== 'string') return '';
  return item.parentId.trim();
}

const LEAF_SCOPE_HEADING_RE = /^##\s+leaf\s+scope\s*$/im;
const SCOPE_BULLET_RE = /^[-*]\s+(.+?)\s*$/;
const GLOB_CHAR_RE = /[*?{]/;

/**
 * @param {unknown} path
 * @returns {string}
 */
export function normalizeLeafScopePath(path) {
  const raw = String(path || '').trim().replace(/\\/g, '/');
  if (!raw) return '';
  const stripped = raw.replace(/^\/+/, '').replace(/\/+$/, '');
  return stripped.toLowerCase();
}

/**
 * @param {unknown} path
 * @returns {boolean}
 */
export function isLeafScopeGlob(path) {
  return GLOB_CHAR_RE.test(String(path || ''));
}

/**
 * Splits on commas that are not inside `{...}` (brace alternatives of a glob).
 *
 * @param {string} text
 * @returns {string[]}
 */
function splitOutsideBraces(text) {
  /** @type {string[]} */
  const parts = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if (ch === '{') depth += 1;
    else if (ch === '}') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

/**
 * Separator between a scope entry and its exclusions inside one normalized
 * entry string: `lib/x/**!lib/x/a.js`. `!` never appears in real repo paths
 * written in a Leaf scope, and keeping the entry a string leaves every caller
 * (which only passes these strings back into the collision check) unchanged.
 */
const SCOPE_EXCLUDE_SEP = '!';

/** Parenthetical notes that carve files out of the preceding entry. */
const SCOPE_EXCLUSION_RE = /(`?)([^\s`,()]+)\1\s*\(\s*(?:bez|oprócz|oprocz|poza|z\s+wyjątkiem|z\s+wyjatkiem|except|excluding|without|exclude|excluded|not|minus)\b:?([^)]*)\)/giu;

/**
 * Resolve an exclusion written relative to the entry it follows:
 * `js/nuSelect/** (bez nuSelectTreeLit.js)` excludes
 * `js/nuSelect/nuSelectTreeLit.js`. An exclusion already spelled from the repo
 * root (it starts with the entry's base directory) is kept as is.
 *
 * @param {string} entry
 * @param {string} exclusion
 * @returns {string}
 */
function resolveScopeExclusion(entry, exclusion) {
  const clean = exclusion.replace(/^\.\//, '').replace(/\/+$/, '');
  const prefix = isLeafScopeGlob(entry) ? globStaticPrefix(entry) : `${entry}/`;
  const base = prefix.slice(0, prefix.lastIndexOf('/') + 1);
  if (!base || clean.toLowerCase().startsWith(base.toLowerCase())) return clean;
  return `${base}${clean}`;
}

/**
 * Fold `entry (bez a.js, b.js)` / `entry (except a.js)` into one token
 * `entry!entry-dir/a.js!entry-dir/b.js` before the generic note stripping
 * drops every parenthesis.
 *
 * @param {string} text
 * @returns {string}
 */
function foldScopeExclusions(text) {
  return text.replace(SCOPE_EXCLUSION_RE, (whole, quote, entry, list) => {
    const exclusions = String(list || '')
      .split(/,|\s+(?:i|and|oraz|or|lub)\s+/u)
      .map((part) => part.trim().replace(/^`+|`+$/g, '').split(/\s+/)[0] || '')
      .filter((part) => part && looksLikeScopeToken(part))
      .map((part) => resolveScopeExclusion(entry, part.replace(/\\/g, '/')));
    if (!exclusions.length) return whole;
    return `${quote}${[entry, ...exclusions].join(SCOPE_EXCLUDE_SEP)}${quote}`;
  });
}

/**
 * One Leaf scope bullet may hold several comma-separated entries, each with
 * trailing notes: `lib/a.js (fragment only)`, `lib/a.js, lib/b.js`. Returns the
 * bare path tokens. An exclusion note (`lib/x/** (bez a.js)`) stays attached
 * to its entry, see foldScopeExclusions.
 *
 * @param {string} text
 * @returns {string[]}
 */
function parseScopeBulletEntries(text) {
  const noParens = foldScopeExclusions(String(text || '')).replace(/\([^)]*\)/g, ' ');
  /** @type {string[]} */
  const entries = [];
  const ticks = [...noParens.matchAll(/`([^`]+)`/g)];
  const backticked = ticks.length > 0;
  const chunks = backticked
    ? ticks.map((m) => m[1])
    : splitOutsideBraces(noParens);
  for (const chunk of chunks) {
    for (const piece of splitOutsideBraces(chunk)) {
      // Text after the first space is a note, not part of the path.
      const token = piece.trim().split(/\s+/)[0] || '';
      if (token && (backticked || looksLikeScopeToken(token))) entries.push(token);
    }
  }
  return entries;
}

/**
 * Plain (non-backticked) bullet words are often prose (`- Dedykowane testy…`,
 * `- Wykluczone: CHANGELOG, manifest`). Such a word counts as a scope entry
 * only when it looks like a path or glob: it contains `/`, `.` or a glob char.
 * A word ending in `:` is a label, never a path. A word with an inner colon
 * (`typecheck:baseline`, an npm script lock) is kept as before. Backticked
 * entries are always kept, so a bare `Makefile` must be written in backticks.
 *
 * @param {string} token
 * @returns {boolean}
 */
function looksLikeScopeToken(token) {
  if (token.endsWith(':')) return false;
  if (/[/.]/.test(token) || GLOB_CHAR_RE.test(token)) return true;
  return /^[^:]+:[^:]+$/.test(token);
}

/**
 * True when the markdown contains a `## Leaf scope` heading, even if the
 * section lists no usable paths.
 *
 * @param {unknown} markdown
 * @returns {boolean}
 */
export function hasExplicitLeafScopeSection(markdown) {
  return String(markdown || '').split(/\r?\n/).some((line) => LEAF_SCOPE_HEADING_RE.test(line.trim()));
}

/**
 * @param {unknown} markdown
 * @returns {string[]}
 */
export function parseExplicitLeafScopePaths(markdown) {
  const source = String(markdown || '');
  if (!source.trim()) return [];
  const lines = source.split(/\r?\n/);
  let inSection = false;
  /** @type {Set<string>} */
  const paths = new Set();
  /** @type {string[]} */
  const ordered = [];
  for (const line of lines) {
    if (LEAF_SCOPE_HEADING_RE.test(line.trim())) {
      inSection = true;
      continue;
    }
    if (inSection && /^##\s+/.test(line.trim())) break;
    if (!inSection) continue;
    const bullet = line.trim().match(SCOPE_BULLET_RE);
    // A section written as one prose line (`a/**`, `b.md`) counts too, but only
    // its backticked paths: plain prose is not a path list.
    const text = bullet ? bullet[1] : (line.includes('`') ? line.trim() : '');
    if (!text) continue;
    for (const entry of parseScopeBulletEntries(text)) {
      const normalized = normalizeLeafScopePath(entry);
      if (!normalized || paths.has(normalized)) continue;
      paths.add(normalized);
      ordered.push(normalized);
    }
  }
  return ordered;
}

const SCOPE_REQUEST_HEADING_RE = /^##\s+scope\s+request\s*$/i;
const SCOPE_REQUEST_REASON_RE = /^reason:\s*(.*)$/i;
const SCOPE_REQUEST_AT_RE = /^requested:\s*(.*)$/i;
/** Hard caps: the proposal comes from an LLM and is stored in the todo body. */
export const SCOPE_REQUEST_MAX_FILES = 50;
export const SCOPE_REQUEST_MAX_REASON = 500;

/**
 * Validate a requested scope entry: a repo-relative path or glob, no traversal,
 * no absolute path. Case is preserved here (Leaf scope comparison lowercases).
 *
 * @param {unknown} raw
 * @returns {string} cleaned entry or '' when unusable
 */
function cleanScopeRequestEntry(raw) {
  const value = String(raw ?? '').trim().replace(/^`+|`+$/g, '').replace(/\\/g, '/');
  if (!value || value.length > 300 || /[\s,`]/.test(value)) return '';
  if (value.startsWith('/') || /^[a-z]:/i.test(value)) return '';
  if (value.split('/').some((segment) => segment === '..')) return '';
  return value.replace(/^\.\//, '').replace(/\/+$/, '');
}

/**
 * @param {unknown} raw array of entries (anything else yields [])
 * @returns {string[]} cleaned, de-duplicated (case-insensitive), capped
 */
export function normalizeScopeRequestFiles(raw) {
  if (!Array.isArray(raw)) return [];
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string[]} */
  const out = [];
  for (const entry of raw) {
    const clean = cleanScopeRequestEntry(entry);
    const key = normalizeLeafScopePath(clean);
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= SCOPE_REQUEST_MAX_FILES) break;
  }
  return out;
}

/**
 * Locate a `## <heading>` section: [start, end) line indexes (end is the next
 * `## ` heading or EOF), or null.
 *
 * @param {string[]} lines
 * @param {RegExp} headingRe
 * @returns {{ start: number, end: number } | null}
 */
function findSection(lines, headingRe) {
  const start = lines.findIndex((line) => headingRe.test(line.trim()));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i].trim())) { end = i; break; }
  }
  return { start, end };
}

/**
 * Read the open scope proposal stored in a todo body (`## Scope request`).
 *
 * @param {unknown} markdown
 * @returns {{ files: string[], reason: string, at: string } | null}
 */
export function parseScopeRequest(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);
  const section = findSection(lines, SCOPE_REQUEST_HEADING_RE);
  if (!section) return null;
  let reason = '';
  let at = '';
  /** @type {string[]} */
  const rawFiles = [];
  for (const line of lines.slice(section.start + 1, section.end)) {
    const trimmed = line.trim();
    const reasonMatch = trimmed.match(SCOPE_REQUEST_REASON_RE);
    const atMatch = trimmed.match(SCOPE_REQUEST_AT_RE);
    const bullet = trimmed.match(SCOPE_BULLET_RE);
    if (reasonMatch) reason = reasonMatch[1].trim();
    else if (atMatch) at = atMatch[1].trim();
    else if (bullet) rawFiles.push(bullet[1]);
  }
  const files = normalizeScopeRequestFiles(rawFiles);
  return files.length ? { files, reason, at } : null;
}

/**
 * Remove the `## Scope request` section from a todo body.
 *
 * @param {unknown} markdown
 * @returns {string}
 */
export function removeScopeRequestFromBody(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);
  const section = findSection(lines, SCOPE_REQUEST_HEADING_RE);
  if (!section) return String(markdown || '');
  const kept = [...lines.slice(0, section.start), ...lines.slice(section.end)];
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '');
}

/**
 * Write (replace) the scope proposal in a todo body.
 *
 * @param {unknown} markdown
 * @param {{ files: string[], reason?: string, at?: string }} request
 * @returns {string}
 */
export function setScopeRequestInBody(markdown, request) {
  const base = removeScopeRequestFromBody(markdown).replace(/\s+$/, '');
  const reason = String(request.reason || '').replace(/\s+/g, ' ').trim().slice(0, SCOPE_REQUEST_MAX_REASON);
  const section = [
    '## Scope request',
    `Reason: ${reason}`,
    `Requested: ${String(request.at || '').trim()}`,
    ...normalizeScopeRequestFiles(request.files).map((file) => `- \`${file}\``),
  ].join('\n');
  return `${base}${base ? '\n\n' : ''}${section}\n`;
}

/**
 * Append paths to the body's `## Leaf scope` section (created when missing).
 * Entries already in scope are skipped; the order of existing bullets is kept.
 *
 * @param {unknown} markdown
 * @param {string[]} files
 * @returns {string}
 */
export function appendLeafScopePathsToBody(markdown, files) {
  const body = String(markdown || '');
  const known = new Set(parseExplicitLeafScopePaths(body));
  const fresh = normalizeScopeRequestFiles(files).filter((file) => !known.has(normalizeLeafScopePath(file)));
  if (!fresh.length) return body;
  const bullets = fresh.map((file) => `- \`${file}\``);
  const lines = body.split(/\r?\n/);
  const section = findSection(lines, LEAF_SCOPE_HEADING_RE);
  if (!section) {
    const base = body.replace(/\s+$/, '');
    return `${base}${base ? '\n\n' : ''}## Leaf scope\n${bullets.join('\n')}\n`;
  }
  let insertAt = section.end;
  while (insertAt > section.start + 1 && !lines[insertAt - 1].trim()) insertAt -= 1;
  lines.splice(insertAt, 0, ...bullets);
  return lines.join('\n');
}

/**
 * @param {any | null | undefined} todo
 * @returns {string[]}
 */
export function collectTodoLeafScopePaths(todo) {
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string[]} */
  const paths = [];
  const addPath = (/** @type {any} */ raw) => {
    const normalized = normalizeLeafScopePath(raw);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    paths.push(normalized);
  };
  const planMarkdown = String(todo?.plan?.markdown || '');
  const body = String(todo?.body || '');
  for (const path of parseExplicitLeafScopePaths(planMarkdown)) addPath(path);
  for (const path of parseExplicitLeafScopePaths(body)) addPath(path);
  // An explicit `## Leaf scope` is authoritative: paths merely mentioned in the
  // description (a diagnosis, a "see lib/x.js" aside) must not widen it.
  // An explicitly present but empty section stays empty (unknown scope).
  if (paths.length > 0 || hasExplicitLeafScopeSection(planMarkdown) || hasExplicitLeafScopeSection(body)) return paths;
  // Inline mentions only count when they name a directory path: a bare file
  // name (`index.js` in a shared rules paragraph like
  // `features/<f>/{state,views,index.js}`) made every sibling collide.
  for (const path of listExistingFilePathsInLeafBody(planMarkdown)) if (String(path).includes('/') && !isLeafScopeGlob(path)) addPath(path);
  for (const path of listExistingFilePathsInLeafBody(body)) if (String(path).includes('/') && !isLeafScopeGlob(path)) addPath(path);
  return paths;
}

/**
 * Built per call (only for nodes without their own scope): rows are edited in
 * place, so a cached map could miss a newly added child.
 *
 * @param {any[]} items
 * @returns {Map<string, any[]>}
 */
function readChildrenByParent(items) {
  /** @type {Map<string, any[]>} */
  const map = new Map();
  for (const row of items) {
    const pid = readTodoParentId(row);
    if (!pid) continue;
    const list = map.get(pid);
    if (list) list.push(row);
    else map.set(pid, [row]);
  }
  return map;
}

/**
 * Scope of a node for sibling collision checks. A leaf (or a node with its own
 * Leaf scope) uses its declared paths. A group without its own scope covers the
 * union of its children's scopes; one child with an unknown scope makes the
 * whole group unknown (empty), so it still never runs next to a sibling.
 *
 * @param {any[]} items
 * @param {any} todo
 * @param {Map<string, any[]>} [childrenIndex] parent id to rows of this exact `items` state
 * @returns {string[]}
 */
export function collectTodoSubtreeScopePaths(items, todo, childrenIndex) {
  const own = collectTodoLeafScopePaths(todo);
  if (own.length > 0 || !Array.isArray(items)) return own;
  const children = childrenIndex || readChildrenByParent(items);
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string[]} */
  const paths = [];
  /** @type {Set<string>} */
  const visited = new Set();
  /** @param {any} node @returns {boolean} false when some descendant has no scope */
  const walk = (node) => {
    const id = String(node?.id || '');
    if (!id || visited.has(id)) return true;
    visited.add(id);
    const kids = children.get(id) || [];
    if (kids.length === 0) return false;
    for (const kid of kids) {
      if (kid?.status === 'done' || kid?.status === 'deferred') continue;
      const kidOwn = collectTodoLeafScopePaths(kid);
      if (kidOwn.length > 0) {
        for (const path of kidOwn) if (!seen.has(path)) { seen.add(path); paths.push(path); }
        continue;
      }
      if (!walk(kid)) return false;
    }
    return true;
  };
  return walk(todo) ? paths : [];
}

/**
 * @param {string} glob normalized glob
 * @returns {RegExp}
 */
function globToRegExp(glob) {
  let out = '';
  let braceDepth = 0;
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        out += '.*';
        i += 1;
        if (glob[i + 1] === '/') i += 1;
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') out += '[^/]';
    else if (ch === '{') { braceDepth += 1; out += '(?:'; }
    else if (ch === '}' && braceDepth > 0) { braceDepth -= 1; out += ')'; }
    else if (ch === ',' && braceDepth > 0) out += '|';
    else out += ch.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

/** @param {string} glob @returns {string} literal text before the first wildcard */
function globStaticPrefix(glob) {
  const idx = glob.search(GLOB_CHAR_RE);
  return idx < 0 ? glob : glob.slice(0, idx);
}

/** @param {string} glob @returns {string} literal text after the last wildcard */
function globStaticSuffix(glob) {
  let idx = -1;
  for (let i = glob.length - 1; i >= 0; i -= 1) {
    if ('*?{}'.includes(glob[i])) { idx = i; break; }
  }
  return idx < 0 ? glob : glob.slice(idx + 1);
}

/**
 * @param {string} glob
 * @param {string} path non-glob
 * @returns {boolean}
 */
function globCollidesWithPath(glob, path) {
  const re = globToRegExp(glob);
  const segments = path.split('/');
  // The path itself, or any of its parent directories, matched by the glob.
  for (let n = segments.length; n >= 1; n -= 1) {
    if (re.test(segments.slice(0, n).join('/'))) return true;
  }
  // The path is a directory that contains what the glob selects.
  return globStaticPrefix(glob).startsWith(`${path}/`);
}

/** @param {string} glob @returns {string[]} */
function expandBraces(glob) {
  const m = glob.match(/\{([^{}]*)\}/);
  if (!m) return [glob];
  const head = glob.slice(0, m.index);
  const tail = glob.slice(m.index + m[0].length);
  return m[1].split(',').flatMap((alt) => expandBraces(`${head}${alt}${tail}`));
}

/**
 * Brace alternatives are expanded first so `lib/{a,b}.js` and `lib/{c,d}.js`
 * are recognised as disjoint.
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function globsCollide(a, b) {
  const altsA = expandBraces(a);
  const altsB = expandBraces(b);
  return altsA.some((x) => altsB.some((y) => plainGlobsCollide(x, y)));
}

/**
 * Conservative glob-vs-glob check: disjoint literal prefixes or incompatible
 * literal suffixes (`.js` vs `.css`) cannot overlap; anything else may.
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function plainGlobsCollide(a, b) {
  const pa = globStaticPrefix(a);
  const pb = globStaticPrefix(b);
  if (!pa.startsWith(pb) && !pb.startsWith(pa)) return false;
  const sa = globStaticSuffix(a);
  const sb = globStaticSuffix(b);
  if (sa && sb && !sa.endsWith(sb) && !sb.endsWith(sa)) return false;
  // A single `*` never crosses `/`, so `site/src/*.js` (exactly three
  // segments) cannot match anything under `site/src/playground/**` (four or
  // more). Disjoint segment-count ranges mean the globs cannot overlap.
  const da = globSegmentRange(a);
  const db = globSegmentRange(b);
  if (da.max < db.min || db.max < da.min) return false;
  return true;
}

/**
 * Number of path segments a brace-free glob can match. Any double-star lifts
 * the maximum to infinity; a double-star segment in the middle may stand for
 * zero directories, so it lowers the minimum by one, while a trailing one
 * still needs a segment (it never matches the parent directory itself).
 *
 * @param {string} glob
 * @returns {{ min: number, max: number }}
 */
function globSegmentRange(glob) {
  const segments = glob.split('/');
  const deep = segments.filter((segment) => segment.includes('**')).length;
  if (deep === 0) return { min: segments.length, max: segments.length };
  const optional = segments.slice(0, -1).filter((segment) => segment === '**').length;
  return { min: Math.max(1, segments.length - optional), max: Number.POSITIVE_INFINITY };
}

/**
 * @param {string} pathA
 * @param {string} pathB
 * @returns {boolean}
 */
function scopeEntriesCollide(pathA, pathB) {
  const [includeA, ...excludesA] = pathA.split(SCOPE_EXCLUDE_SEP);
  const [includeB, ...excludesB] = pathB.split(SCOPE_EXCLUDE_SEP);
  if (!includedScopesCollide(includeA, includeB)) return false;
  // The overlap is gone when one side carved the other side's entry out.
  if (excludesA.some((excl) => scopeExclusionCovers(excl, includeB))) return false;
  if (excludesB.some((excl) => scopeExclusionCovers(excl, includeA))) return false;
  return true;
}

/**
 * True when everything `entry` can name lies inside the exclusion `excl`.
 * Conservative: an unprovable case returns false (the entries still collide).
 *
 * @param {string} excl
 * @param {string} entry
 * @returns {boolean}
 */
function scopeExclusionCovers(excl, entry) {
  if (!excl || !entry) return false;
  const exclGlob = isLeafScopeGlob(excl);
  const entryGlob = isLeafScopeGlob(entry);
  if (!exclGlob) {
    const under = entryGlob ? globStaticPrefix(entry) : entry;
    return entry === excl || under.startsWith(`${excl}/`);
  }
  if (!entryGlob) {
    const re = globToRegExp(excl);
    const segments = entry.split('/');
    for (let n = segments.length; n >= 1; n -= 1) {
      if (re.test(segments.slice(0, n).join('/'))) return true;
    }
    return false;
  }
  // `dir/**` covers any glob rooted under `dir/`.
  if (excl.endsWith('/**') && !isLeafScopeGlob(excl.slice(0, -3))) {
    return globStaticPrefix(entry).startsWith(excl.slice(0, -2));
  }
  return excl === entry;
}

/**
 * @param {string} pathA
 * @param {string} pathB
 * @returns {boolean}
 */
function includedScopesCollide(pathA, pathB) {
  const globA = isLeafScopeGlob(pathA);
  const globB = isLeafScopeGlob(pathB);
  if (globA && globB) return globsCollide(pathA, pathB);
  if (globA) return globCollidesWithPath(pathA, pathB);
  if (globB) return globCollidesWithPath(pathB, pathA);
  return pathA === pathB || pathA.startsWith(`${pathB}/`) || pathB.startsWith(`${pathA}/`);
}

/**
 * True when the workspace-generated path pattern `pattern` (a path, directory or
 * glob from `integration.generatedPaths`) covers everything `entry` can name.
 * Both sides are normalized like leaf scope entries (case-insensitive).
 *
 * @param {unknown} pattern
 * @param {unknown} entry
 * @returns {boolean}
 */
export function generatedPathCovers(pattern, entry) {
  const excl = normalizeLeafScopePath(pattern);
  const include = normalizeLeafScopePath(entry).split(SCOPE_EXCLUDE_SEP)[0];
  return scopeExclusionCovers(excl, include);
}

/**
 * True when `file` lies inside any of the generated path patterns.
 *
 * @param {unknown} file
 * @param {unknown[] | undefined} patterns
 * @returns {boolean}
 */
export function isGeneratedPath(file, patterns) {
  return Array.isArray(patterns) && patterns.some((pattern) => generatedPathCovers(pattern, file));
}

/**
 * Drops the scope entries fully covered by generated paths: the integrator owns
 * those files, so they never make two leaves collide.
 *
 * @param {string[]} entries normalized entries
 * @param {unknown[] | undefined} generatedPaths
 * @returns {string[]}
 */
function withoutGeneratedEntries(entries, generatedPaths) {
  if (!Array.isArray(generatedPaths) || generatedPaths.length === 0) return entries;
  return entries.filter((entry) => !isGeneratedPath(entry, generatedPaths));
}

/**
 * Unknown scope (no declared paths) must not run parallel with another leaf.
 * Entries containing glob characters are matched as globs, not as paths.
 * `options.generatedPaths` (Watcher policy `integration.generatedPaths`) are left
 * out of the comparison; a declared scope made only of generated paths collides
 * with nothing.
 *
 * @param {string[]} left
 * @param {string[]} right
 * @param {{ generatedPaths?: string[] }} [options]
 * @returns {boolean}
 */
export function leafScopePathsCollide(left, right, options = {}) {
  const rawA = Array.isArray(left) ? left.map(normalizeLeafScopePath).filter(Boolean) : [];
  const rawB = Array.isArray(right) ? right.map(normalizeLeafScopePath).filter(Boolean) : [];
  if (rawA.length === 0 || rawB.length === 0) return true;
  const a = withoutGeneratedEntries(rawA, options?.generatedPaths);
  const b = withoutGeneratedEntries(rawB, options?.generatedPaths);
  for (const pathA of a) {
    for (const pathB of b) {
      if (scopeEntriesCollide(pathA, pathB)) return true;
    }
  }
  return false;
}

/**
 * First pair of colliding scope entries, for explanations ("Why?"). Null when
 * the scopes are disjoint or when either side has no declared scope (unknown
 * scope collides with everything but has no entry to name).
 *
 * @param {string[]} left
 * @param {string[]} right
 * @param {{ generatedPaths?: string[] }} [options]
 * @returns {{ left: string, right: string } | null}
 */
export function findFirstLeafScopeCollision(left, right, options = {}) {
  const a = withoutGeneratedEntries(Array.isArray(left) ? left.map(normalizeLeafScopePath).filter(Boolean) : [], options?.generatedPaths);
  const b = withoutGeneratedEntries(Array.isArray(right) ? right.map(normalizeLeafScopePath).filter(Boolean) : [], options?.generatedPaths);
  for (const pathA of a) {
    for (const pathB of b) {
      if (scopeEntriesCollide(pathA, pathB)) return { left: pathA, right: pathB };
    }
  }
  return null;
}

/**
 * @param {any[]} items
 * @param {string} parentId
 * @returns {any[]}
 */
export function listTodoSiblings(items, parentId) {
  const pid = String(parentId || '').trim();
  if (!pid) return [];
  return (Array.isArray(items) ? items : []).filter((row) => readTodoParentId(row) === pid);
}

/**
 * @param {any[]} items
 * @param {string} parentId
 * @returns {{ leafId: string, paths: string[] }[]}
 */
export function buildSiblingScopeIndex(items, parentId) {
  return listTodoSiblings(items, parentId).map((row) => ({
    leafId: String(row.id || ''),
    paths: collectTodoLeafScopePaths(row),
  }));
}

/**
 * @param {any[]} items
 * @param {string} parentId
 * @param {{ generatedPaths?: string[] }} [options]
 * @returns {{ a: string, b: string, pathsA: string[], pathsB: string[] }[]}
 */
export function listParallelSiblingScopeCollisions(items, parentId, options = {}) {
  const scopes = buildSiblingScopeIndex(items, parentId);
  /** @type {{ a: string, b: string, pathsA: string[], pathsB: string[] }[]} */
  const collisions = [];
  for (let i = 0; i < scopes.length; i += 1) {
    for (let j = i + 1; j < scopes.length; j += 1) {
      const left = scopes[i];
      const right = scopes[j];
      if (!leafScopePathsCollide(left.paths, right.paths, options)) continue;
      collisions.push({
        a: left.leafId,
        b: right.leafId,
        pathsA: left.paths,
        pathsB: right.paths,
      });
    }
  }
  return collisions;
}

/**
 * @param {any[]} items
 * @param {string} parentId
 * @param {{ generatedPaths?: string[] }} [options]
 * @returns {{ ok: true } | { ok: false, collisions: any[] }}
 */
export function assessParallelRunModeForSiblings(items, parentId, options = {}) {
  const collisions = listParallelSiblingScopeCollisions(items, parentId, options);
  if (collisions.length === 0) return { ok: true };
  return { ok: false, collisions };
}

/**
 * True when a parallel parent's sibling in `doing` overlaps this leaf's scope.
 *
 * @param {any[]} items
 * @param {any} item
 * @param {Map<string, any>} index
 * @param {{ generatedPaths?: string[], childrenIndex?: Map<string, any[]> }} [options]
 *   `childrenIndex` spares batch callers a rescan of the list per row
 * @returns {boolean}
 */
export function isTodoBlockedByParallelSiblingScope(items, item, index, options = {}) {
  const parentId = readTodoParentId(item);
  if (!parentId || !index) return false;
  const parent = index.get(parentId);
  if (!parent || parent.runMode !== 'parallel') return false;
  const children = options.childrenIndex;
  const siblings = children ? children.get(parentId) || [] : listTodoSiblings(items, parentId);
  const running = siblings.filter((row) => row?.id && row.id !== item.id && row.status === 'doing');
  // Only a running sibling can collide; without one no scope has to be read.
  if (!running.length) return false;
  const ownPaths = collectTodoSubtreeScopePaths(items, item, children);
  return running.some((row) => leafScopePathsCollide(ownPaths, collectTodoSubtreeScopePaths(items, row, children), options));
}
