// Repo map stage 2: drifted copies. Plan: Cretli todo 260faddb.
// Pairs that are similar but not identical (default band 0.90 <= sim < 0.985) are candidates for
// "one copy got a fix the other did not". Rename-only pairs are counted separately (no model needed);
// the rest are sampled (stratified, seeded) for judging and blind human labelling.
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { chunkSource } from './chunk.mjs';
import { mulberry32 } from './project.mjs';

export const DRIFT_DEFAULTS = Object.freeze({
  lo: 0.9,
  hi: 0.985,
  minLines: 5,
  sample: 40,
  seed: 7,
  perFamily: 2,
  diffContext: 2,
  diffMaxLines: 120,
});

const lineCount = (c) => c.endLine - c.startLine + 1;
const round = (x) => Math.round(x * 10000) / 10000;
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/** Pairs from the cross-file top-k with lo <= sim < hi, different files and different text. */
export function findDriftCandidates(chunks, scan, opts = {}) {
  const { lo, hi, minLines } = { ...DRIFT_DEFAULTS, ...opts };
  const seen = new Set();
  const out = [];
  scan.neighbours.forEach((list, i) => {
    for (const { j, sim } of list) {
      if (sim < lo) break;
      if (sim >= hi) continue;
      const a = Math.min(i, j);
      const b = Math.max(i, j);
      const key = `${a}:${b}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const ca = chunks[a];
      const cb = chunks[b];
      if (ca.path === cb.path) continue;
      if (ca.hash && ca.hash === cb.hash) continue;
      if (Math.max(lineCount(ca), lineCount(cb)) < minLines) continue;
      out.push({ a, b, sim: round(sim) });
    }
  });
  out.sort((x, y) => y.sim - x.sim || x.a - y.a || x.b - y.b);
  return out;
}

const JS_KEYWORDS = new Set(`await break case catch class const continue debugger default delete do else export extends
false finally for function if import in instanceof let new null of return static super switch this throw true try
typeof undefined var void while with yield async get set`.split(/\s+/));

/**
 * Canonical form for "differs only by names": comments and whitespace dropped, identifiers replaced
 * by positional symbols ($1, $2, ... in order of first appearance). String, template and number
 * literals stay verbatim: 'change' vs 'nu-change' or a different URL is a behaviour difference.
 * One left-to-right scan, so `//` or `/*` inside a string or a regex literal is never taken for a
 * comment. A `/` divides after an identifier, a literal or a closing bracket and opens a regex otherwise.
 */
export function normalizeForDiff(text) {
  const src = String(text);
  const symbols = new Map();
  const out = [];
  let prev = null; // previous significant token
  let i = 0;
  const at = (re) => {
    re.lastIndex = i;
    const m = re.exec(src);
    return m ? m[0] : null;
  };
  while (i < src.length) {
    const ws = at(WS_RE);
    if (ws) {
      i += ws.length;
      continue;
    }
    const comment = at(COMMENT_RE);
    if (comment) {
      i += comment.length;
      continue;
    }
    const tok = (src[i] === '/' && regexAllowedAfter(prev) && at(REGEX_RE)) || at(TOKEN_RE);
    i += tok.length;
    prev = tok;
    if (/^[A-Za-z_$]/.test(tok) && !JS_KEYWORDS.has(tok)) {
      if (!symbols.has(tok)) symbols.set(tok, `$${symbols.size + 1}`);
      out.push(symbols.get(tok));
    } else {
      out.push(tok);
    }
  }
  return out.join(' ');
}

const WS_RE = /\s+/y;
const COMMENT_RE = /\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*/y;
const REGEX_RE = /\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[dgimsuvy]*/y;
const TOKEN_RE = /`(?:\\[\s\S]|[^`\\])*`|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|\d[\d_.]*(?:e[+-]?\d+)?n?|[A-Za-z_$][\w$]*|[\s\S]/y;
const REGEX_AFTER_KEYWORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

/** Standard heuristic: after an identifier, literal or closing bracket "/" divides; otherwise it opens a regex. */
function regexAllowedAfter(prev) {
  if (prev === null) return true;
  if (/^[A-Za-z_$]/.test(prev)) return REGEX_AFTER_KEYWORDS.has(prev);
  if (/^[\d`'"]/.test(prev) || prev.startsWith('/')) return false;
  return !(prev === ')' || prev === ']' || prev === '}');
}

/** Union-find over candidate pairs: families of mutually similar chunks. */
export function assignFamilies(candidates) {
  const parent = new Map();
  const find = (x) => {
    if (!parent.has(x)) parent.set(x, x);
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r);
    while (parent.get(x) !== r) {
      const next = parent.get(x);
      parent.set(x, r);
      x = next;
    }
    return r;
  };
  for (const p of candidates) {
    const ra = find(p.a);
    const rb = find(p.b);
    if (ra !== rb) parent.set(Math.max(ra, rb), Math.min(ra, rb));
  }
  const sizes = new Map();
  for (const p of candidates) {
    const f = find(p.a);
    sizes.set(f, (sizes.get(f) ?? 0) + 1);
  }
  return candidates.map((p) => {
    const f = find(p.a);
    return { ...p, familyId: f, familySize: sizes.get(f) };
  });
}

/**
 * Stratified, seeded sample: three sub-bands of [lo, hi), ceil(n/3) each, at most perFamily pairs
 * from one family; shortfalls are filled at random from the remaining pairs.
 */
export function sampleForJudging(candidates, opts = {}) {
  const { sample: n, seed, perFamily, lo, hi } = { ...DRIFT_DEFAULTS, ...opts };
  if (n <= 0 || !candidates.length) return [];
  const rand = mulberry32(seed);
  const shuffle = (arr) => {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rand() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };
  const step = (hi - lo) / 3;
  const strata = [[], [], []];
  for (const p of candidates) strata[Math.min(2, Math.max(0, Math.floor((p.sim - lo) / step)))].push(p);
  const perStratum = Math.ceil(n / 3);
  const famCount = new Map();
  const picked = new Set();
  const take = (p) => {
    const used = famCount.get(p.familyId) ?? 0;
    if (used >= perFamily || picked.has(p)) return false;
    famCount.set(p.familyId, used + 1);
    picked.add(p);
    return true;
  };
  for (const stratum of strata) {
    let got = 0;
    for (const p of shuffle(stratum)) {
      if (got >= perStratum || picked.size >= n) break;
      if (take(p)) got += 1;
    }
  }
  if (picked.size < n) {
    for (const p of shuffle(candidates)) {
      if (picked.size >= n) break;
      take(p);
    }
  }
  return candidates.filter((p) => picked.has(p));
}

/** Absolute file of a chunk: chunk.path is `<basename(root)>/<rel>`, root is absolute. */
export function chunkFile(chunk) {
  const label = path.basename(chunk.root);
  const rel = chunk.path.startsWith(`${label}/`) ? chunk.path.slice(label.length + 1) : chunk.path;
  return { abs: path.join(chunk.root, rel), rel };
}

/**
 * Full (untruncated) text of a chunk, re-cut from its file and checked against chunk.hash.
 * @returns {Promise<{ text?: string, skip?: 'missing'|'stale' }>}
 */
export async function loadFullText(chunk, { read = readFile, fileCache = new Map() } = {}) {
  const { abs, rel } = chunkFile(chunk);
  let pieces = fileCache.get(abs);
  if (!pieces) {
    let source;
    try {
      source = await read(abs, 'utf8');
    } catch {
      return { skip: 'missing' };
    }
    pieces = chunkSource(source, { root: chunk.root, rootLabel: path.basename(chunk.root), relPath: rel, maxTextChars: Infinity }).chunks;
    fileCache.set(abs, pieces);
  }
  const hit = pieces.find((p) => p.hash === chunk.hash);
  if (!hit || sha256(hit.text) !== chunk.hash) return { skip: 'stale' };
  return { text: hit.text };
}

/** Stable pair id; identical copies share a hash, so the paths and lines are part of it. */
export function pairId(a, b) {
  const where = sha256(`${a.path}:${a.startLine}|${b.path}:${b.startLine}`).slice(0, 8);
  return `${a.hash.slice(0, 10)}-${b.hash.slice(0, 10)}-${where}`;
}

/** The chunk fields a saved sample needs (judging with --drift-from works without the chunk list). */
export function chunkRef(c) {
  return { id: c.id, root: c.root, path: c.path, module: c.module, kind: c.kind, name: c.name, startLine: c.startLine, endLine: c.endLine, hash: c.hash };
}

const squash = (line) => line.trim().replace(/\s+/g, ' ');

/** Above this many LCS cells (n x m) the diff falls back to a set difference (bounded memory). */
export const LCS_MAX_CELLS = 4_000_000;

/** Unified line diff (LCS) after trimming and collapsing whitespace. */
export function lineDiff(aText, bText, { context = DRIFT_DEFAULTS.diffContext, maxLines = DRIFT_DEFAULTS.diffMaxLines } = {}) {
  const a = String(aText).split('\n').map(squash);
  const b = String(bText).split('\n').map(squash);
  const n = a.length;
  const m = b.length;
  if (n * m > LCS_MAX_CELLS) {
    const inB = new Set(b);
    const inA = new Set(a);
    const lines = ['@@ (uproszczony diff: fragmenty za długie na LCS)', ...a.filter((l) => !inB.has(l)).map((l) => `- ${l}`), ...b.filter((l) => !inA.has(l)).map((l) => `+ ${l}`)];
    return lines.length > maxLines ? `${lines.slice(0, maxLines).join('\n')}\n… (${lines.length - maxLines} more lines)` : lines.join('\n');
  }
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      ops.push(['=', a[i]]);
      i += 1;
      j += 1;
    } else if (i < n && (j >= m || dp[i + 1][j] >= dp[i][j + 1])) {
      ops.push(['-', a[i]]);
      i += 1;
    } else {
      ops.push(['+', b[j]]);
      j += 1;
    }
  }
  const keep = new Array(ops.length).fill(false);
  ops.forEach(([op], k) => {
    if (op === '=') return;
    for (let d = Math.max(0, k - context); d <= Math.min(ops.length - 1, k + context); d += 1) keep[d] = true;
  });
  const lines = [];
  let gap = false;
  ops.forEach(([op, text], k) => {
    if (!keep[k]) {
      gap = true;
      return;
    }
    if (gap && lines.length) lines.push('@@');
    gap = false;
    lines.push(`${op === '=' ? ' ' : op} ${text}`);
  });
  if (lines.length > maxLines) {
    const more = lines.length - maxLines;
    return `${lines.slice(0, maxLines).join('\n')}\n… (${more} more lines)`;
  }
  return lines.join('\n');
}

/**
 * Full drift stage without the judge: candidates, rename-only split, families, sample with diffs.
 * @returns {Promise<{ candidates: object[], sample: object[], stats: object }>}
 */
export async function buildDrift(chunks, scan, opts = {}) {
  const o = { ...DRIFT_DEFAULTS, ...opts };
  const raw = findDriftCandidates(chunks, scan, o);
  const fileCache = new Map();
  const skipped = { stale: 0, missing: 0 };
  const texts = new Map();
  const full = async (i) => {
    if (!texts.has(i)) texts.set(i, await loadFullText(chunks[i], { read: o.read, fileCache }));
    return texts.get(i);
  };
  let renameOnly = 0;
  const kept = [];
  const all = [];
  for (const p of raw) {
    // Rename-only is decided on the full text; the truncated embedded text is only a fallback
    // when the file is gone or changed (such pairs are skipped later anyway if sampled).
    const [fa, fb] = [await full(p.a), await full(p.b)];
    const ta = fa.text ?? chunks[p.a].text;
    const tb = fb.text ?? chunks[p.b].text;
    const same = normalizeForDiff(ta) === normalizeForDiff(tb);
    if (same) {
      renameOnly += 1;
      all.push({ ...p, kind: 'rename-only' });
    } else {
      kept.push(p);
    }
  }
  const families = assignFamilies(kept);
  const picked = sampleForJudging(families, o);
  const pickedKeys = new Set(picked.map((p) => `${p.a}:${p.b}`));
  const sample = [];
  for (const p of families) {
    const entry = { ...p, kind: 'drift' };
    if (pickedKeys.has(`${p.a}:${p.b}`)) {
      entry.id = pairId(chunks[p.a], chunks[p.b]);
      entry.chunkA = chunkRef(chunks[p.a]);
      entry.chunkB = chunkRef(chunks[p.b]);
      const [ta, tb] = [await full(p.a), await full(p.b)];
      const skip = ta.skip ?? tb.skip;
      if (skip) {
        skipped[skip] += 1;
        entry.skip = skip;
      } else {
        entry.diff = lineDiff(ta.text, tb.text, { context: o.diffContext, maxLines: o.diffMaxLines });
        entry.textA = ta.text;
        entry.textB = tb.text;
      }
      entry.sampled = true;
      sample.push(entry);
    }
    all.push(entry);
  }
  const familyIds = new Set(families.map((p) => p.familyId));
  return {
    candidates: all,
    sample,
    stats: {
      band: [o.lo, o.hi],
      seed: o.seed,
      candidates: raw.length,
      renameOnly,
      families: familyIds.size,
      sampled: sample.length,
      skipped,
    },
  };
}
