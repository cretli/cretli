/**
 * Static import graph for test-result hashing and affected-test selection.
 *
 * Mirrors the specifier patterns of scripts/run-affected-tests.mjs (relative
 * literals only; bare package specifiers are ignored). Computed paths and
 * env-driven behaviour are invisible here, which is why the full suite still
 * runs at integration.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { runInSlices } from './run-in-slices.js';

const SCAN_ROOTS = ['server.js', 'lib', 'app_front', 'scripts', 'tests', 'harnesses'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'generated', '.tmp', '.vendor']);
const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts']);
const SPECIFIER_PATTERNS = [
  /\b(?:import|export)\s[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\bnew\s+URL\s*\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url/g,
];

/** @param {string} root @param {string} entry */
function listSourceFiles(root, entry) {
  const absolute = path.join(root, entry);
  if (!existsSync(absolute)) return [];
  if (!statSync(absolute).isDirectory()) return SOURCE_EXTENSIONS.has(path.extname(entry)) ? [entry] : [];
  /** @type {string[]} */
  const files = [];
  for (const dirent of readdirSync(absolute, { withFileTypes: true })) {
    if (dirent.isDirectory() && SKIP_DIRS.has(dirent.name)) continue;
    files.push(...listSourceFiles(root, `${entry}/${dirent.name}`));
  }
  return files;
}

/**
 * @param {string} root
 * @param {string} fromFile repo-relative importer
 * @param {string} specifier
 * @returns {string | null} repo-relative target
 */
function resolveSpecifier(root, fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  const target = path.resolve(path.dirname(path.join(root, fromFile)), specifier.split('?')[0]);
  for (const candidate of [target, `${target}.js`, `${target}.ts`, path.join(target, 'index.js'), path.join(target, 'index.ts')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return path.relative(root, candidate).split(path.sep).join('/');
    }
  }
  return null;
}

/**
 * Relative specifiers per absolute file, valid while the file keeps its identity. A verify pass indexes the same
 * few thousand files again and most of them did not change.
 *
 * @type {Map<string, { signature: string, specifiers: string[] }>}
 */
const specifierCache = new Map();
const SPECIFIER_CACHE_MAX_FILES = 20_000;

/**
 * @param {string} absolute
 * @returns {string[]}
 */
function readRelativeSpecifiers(absolute) {
  const stat = statSync(absolute);
  const signature = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  const cached = specifierCache.get(absolute);
  if (cached?.signature === signature) return cached.specifiers;
  const text = readFileSync(absolute, 'utf8');
  /** @type {Set<string>} */
  const specifiers = new Set();
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const match of text.matchAll(pattern)) if (match[1].startsWith('.')) specifiers.add(match[1]);
  }
  if (specifierCache.size >= SPECIFIER_CACHE_MAX_FILES) specifierCache.clear();
  specifierCache.set(absolute, { signature, specifiers: [...specifiers] });
  return [...specifiers];
}

/**
 * One step per source file, so the async variant can give the event loop a turn in between.
 *
 * @param {string} root
 * @returns {Generator<void, Map<string, string[]>, void>}
 */
function* importIndexSteps(root) {
  /** @type {Map<string, string[]>} */
  const index = new Map();
  for (const entry of SCAN_ROOTS) {
    const files = listSourceFiles(root, entry);
    yield;
    for (const file of files) {
      const targets = new Set();
      for (const specifier of readRelativeSpecifiers(path.join(root, file))) {
        const target = resolveSpecifier(root, file, specifier);
        if (target && target !== file) targets.add(target);
      }
      index.set(file, [...targets]);
      yield;
    }
  }
  return index;
}

/**
 * Forward import index: file -> direct relative imports. Build once per
 * verify planning pass and reuse it for every test closure.
 *
 * @param {string} root
 * @returns {Map<string, string[]>}
 */
export function buildImportIndex(root) {
  const steps = importIndexSteps(root);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/**
 * Same index as {@link buildImportIndex}, built in short slices: in the server the one-pass scan of a large
 * repository blocks every chat for about half a second.
 *
 * @param {string} root
 * @returns {Promise<Map<string, string[]>>}
 */
export function buildImportIndexAsync(root) {
  return runInSlices(importIndexSteps(root));
}

/**
 * Transitive dependency closure of a file (the file itself included), sorted.
 *
 * @param {Map<string, string[]>} index
 * @param {string} file repo-relative
 * @returns {string[]}
 */
export function collectDependencies(index, file) {
  const seen = new Set([file]);
  const stack = [file];
  while (stack.length > 0) {
    for (const next of index.get(/** @type {string} */ (stack.pop())) || []) {
      if (seen.has(next)) continue;
      seen.add(next);
      stack.push(next);
    }
  }
  return [...seen].sort();
}
