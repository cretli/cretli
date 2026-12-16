/**
 * Scan git-tracked text files for live-looking tokens.
 * Complements CI gitleaks so maintainers can fail locally before a public push.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const SKIP_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.mp3',
  '.mp4',
  '.pdf',
  '.zip',
  '.gz',
]);

const MAX_FILE_BYTES = 1_000_000;

/** @type {ReadonlyArray<{ id: string, re: RegExp }>} */
const SECRET_PATTERNS = [
  { id: 'github-oauth', re: /\bgho_[A-Za-z0-9]{36,}\b/g },
  { id: 'github-user', re: /\bghu_[A-Za-z0-9]{36,}\b/g },
  { id: 'github-pat', re: /\bghp_[A-Za-z0-9]{36,}\b/g },
  { id: 'github-fine-grained', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { id: 'openai-project', re: /\bsk-proj-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'anthropic', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'openrouter', re: /\bsk-or-v1-[a-f0-9]{32,}\b/g },
  { id: 'xai', re: /\bxai-[A-Za-z0-9]{20,}\b/g },
  { id: 'google-api', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: 'private-key', re: /-----BEGIN (?:RSA |OPENSSH |EC |DSA )?PRIVATE KEY-----/g },
];

const ALLOWED_VALUE = new Set([
  'ghp_test_token',
]);

/**
 * @param {string} text
 * @returns {Array<{ id: string, excerpt: string }>}
 */
export function findSecretLeaksInText(text) {
  const hits = [];
  for (const { id, re } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    let match = re.exec(text);
    while (match) {
      const excerpt = match[0];
      if (!ALLOWED_VALUE.has(excerpt)) {
        hits.push({ id, excerpt });
      }
      match = re.exec(text);
    }
  }
  return hits;
}

/** Literal values shorter than this are not redacted by value: they would mask ordinary words. */
const MIN_LITERAL_REDACT_CHARS = 4;

/**
 * Safety net for server logs and WS frames: masks live-looking tokens (the patterns above) and
 * the given literal values (for example a secret the human just submitted through a side
 * channel) as `[REDACTED:<id>]`. Pure: it never stores the literal values.
 *
 * @param {unknown} text
 * @param {Iterable<unknown>} [literals]
 * @returns {string}
 */
export function redactSecretText(text, literals = []) {
  let out = String(text ?? '');
  for (const value of literals || []) {
    if (typeof value !== 'string' || value.length < MIN_LITERAL_REDACT_CHARS) continue;
    out = out.split(value).join('[REDACTED:value]');
    // A value also leaks JSON-escaped (quotes, backslashes, newlines) inside a serialized frame.
    const escaped = JSON.stringify(value).slice(1, -1);
    if (escaped !== value) out = out.split(escaped).join('[REDACTED:value]');
  }
  for (const { id, re } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, (match) => (ALLOWED_VALUE.has(match) ? match : `[REDACTED:${id}]`));
  }
  return out;
}

/**
 * Redacts every string inside a JSON-like value (log details, a WS frame object) with
 * `redactSecretText`. Returns a new value; cycles and depth beyond 16 are cut.
 *
 * @template T
 * @param {T} value
 * @param {Iterable<unknown>} [literals]
 * @returns {T}
 */
export function redactSecretValue(value, literals = []) {
  const list = [...(literals || [])];
  const seen = new WeakSet();
  /** @param {any} node @param {number} depth @returns {any} */
  const walk = (node, depth) => {
    if (typeof node === 'string') return redactSecretText(node, list);
    if (!node || typeof node !== 'object') return node;
    if (depth > 16 || seen.has(node)) return '[REDACTED:depth]';
    seen.add(node);
    if (Array.isArray(node)) return node.map((item) => walk(item, depth + 1));
    if (node instanceof Error) return redactSecretText(node.message, list);
    /** @type {Record<string, any>} */
    const out = {};
    for (const [key, item] of Object.entries(node)) out[key] = walk(item, depth + 1);
    return out;
  };
  return /** @type {T} */ (walk(value, 0));
}

/**
 * @param {string} root
 * @returns {string[]}
 */
function listTrackedFiles(root) {
  const output = execFileSync(
    'git',
    ['-c', `safe.directory=${root}`, 'ls-files', '-z'],
    { cwd: root, encoding: 'buffer', maxBuffer: 20 * 1024 * 1024 },
  );
  return output.toString('utf8').split('\0').filter(Boolean);
}

/**
 * @param {string} relativePath
 * @returns {boolean}
 */
function shouldSkipPath(relativePath) {
  const ext = path.extname(relativePath).toLowerCase();
  return SKIP_EXTENSIONS.has(ext);
}

/**
 * Scan git-tracked files on disk (so uncommitted edits are included).
 *
 * @param {string} root
 * @returns {Array<{ file: string, id: string, excerpt: string }>}
 */
export function scanTrackedFilesForSecrets(root) {
  const files = listTrackedFiles(root);
  const leaks = [];
  for (const relativePath of files) {
    if (shouldSkipPath(relativePath)) continue;
    const absolutePath = path.join(root, relativePath);
    let buffer;
    try {
      buffer = readFileSync(absolutePath);
    } catch {
      continue;
    }
    if (buffer.length > MAX_FILE_BYTES) continue;
    if (buffer.includes(0)) continue;
    const text = buffer.toString('utf8');
    for (const hit of findSecretLeaksInText(text)) {
      leaks.push({ file: relativePath, ...hit });
    }
  }
  return leaks;
}
