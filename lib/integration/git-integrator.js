import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { readAuthorAsync, runGitAsync as runGit } from '../worktree/git-worktree.ts';
import { runFrontendSmoke } from './frontend-smoke.js';
import { readLatestLeafVerifiedByTrailer } from '../verified-by-trailer.js';
import {
  BUILTIN_GENERATED_PATHS,
  DEFAULT_POST_INTEGRATE_TIMEOUT_MS,
  cleanLeafTitle,
  matchesGeneratedPath,
  renderCommitSubject,
  resolveGeneratedPaths,
} from './integration-policy.js';
import { isTestFileQuarantined, partitionTestQuarantine } from '../test-quarantine.js';
import { resolveReviewVerifyCatalog } from '../sdk/sdk-review-verify.ts';

const generated = [...BUILTIN_GENERATED_PATHS];
const fail = (code, artifacts) => { throw Object.assign(new Error(code), { code }, artifacts ? { artifacts } : {}); };

export function acceptMovedTypeErrors(before, after, files) {
  let oldTotal = 0;
  let newTotal = 0;
  for (const project of new Set([...Object.keys(before.projects), ...Object.keys(after.projects)])) {
    const a = before.projects[project] || {};
    const b = after.projects[project] || {};
    for (const file of new Set([...Object.keys(a), ...Object.keys(b)])) {
      oldTotal += Number(a[file]) || 0;
      newTotal += Number(b[file]) || 0;
      if ((Number(b[file]) || 0) > (Number(a[file]) || 0) && !files.includes(file)) return false;
    }
  }
  return newTotal <= oldTotal;
}

async function command(cwd, file, args) {
  try {
    await promisify(execFile)(file, args, { cwd, timeout: 300000, maxBuffer: 32 * 1024 * 1024 });
    return true;
  } catch { return false; }
}

/**
 * Per-file type error counts of a disposable tree, measured by running the ratchet
 * with `--update` there (it rewrites that tree's baseline file). Returns null when
 * the tree has no ratchet script or the run fails.
 * @param {string} tree
 * @param {(cwd: string, args: string[]) => Promise<boolean>} node
 */
async function measureTypeErrors(tree, node) {
  if (!fs.existsSync(path.join(tree, 'scripts/typecheck-ratchet.mjs'))) return null;
  if (!await node(tree, ['scripts/typecheck-ratchet.mjs', '--update'])) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(tree, generated[0]), 'utf8'));
  } catch { return null; }
}

/** Always-run regression gates that do not import the changed modules by name. */
const ALWAYS_RUN_TESTS = ['tests/front-size-ratchet.test.js', 'tests/architecture-acceptance.test.js', 'tests/i18n-harness-packs.test.js'];

/** True when the change touches backend code that guard tests scan as source text. */
const touchesBackend = (files) => files.some((file) => file.startsWith('lib/') || file === 'server.js');

/**
 * Run gates on disposable trees; a failing affected test is compared with HEAD.
 * A candidate test that fails while HEAD passes is retried once in isolation
 * before the gate reports `test_failed`; a test that passes on retry is
 * returned in `flakyTests` instead of failing the integration.
 *
 * Tests on the workspace quarantine list (`quarantine`, Watcher policy
 * `testQuarantine`; expired entries ignored) run after the others, one at a
 * time with one retry, and never cause `test_failed`; they are returned in
 * `quarantinedTests` (+ `quarantinedFailures` for those still failing). The
 * required registration gate is never quarantinable.
 * @returns {Promise<{ flakyTests: string[], quarantinedTests?: string[], quarantinedFailures?: string[] }>}
 */
export async function runIntegrationGates({ candidate, baseline, files, frontendSmoke = runFrontendSmoke, quarantine = [] }) {
  const node = (cwd, args) => command(cwd, process.execPath, args);
  const exists = (file) => fs.existsSync(path.join(candidate, file));
  // Registration failures are release blockers even when HEAD also fails.
  // Comparing this gate with HEAD would let an existing missing import persist.
  if (files.some((file) => file.startsWith('app_front/'))) {
    const registrationTest = 'tests/custom-elements-imported.test.js';
    if (!exists(registrationTest)) fail(`required_gate_missing:${registrationTest}`);
    if (!await node(candidate, [registrationTest])) fail(`test_failed:${registrationTest}`);
  }
  for (const file of ['scripts/typecheck-ratchet.mjs', 'scripts/front-size-baseline.js', 'tests/front-size-ratchet.test.js', 'tests/architecture-acceptance.test.js', 'tests/i18n-harness-packs.test.js']) {
    if (fs.existsSync(path.join(baseline, file)) && !exists(file)) fail(`required_gate_missing:${file}`);
  }
  const tests = new Set(files.filter((file) => /^tests\/.*\.test\.js$/.test(file) && exists(file)));
  const modules = files.filter((file) => /\.(js|ts|mjs)$/.test(file)).map((file) => path.basename(file));
  if (exists('tests')) {
    for (const entry of fs.readdirSync(path.join(candidate, 'tests'))) {
      if (!entry.endsWith('.test.js')) continue;
      const source = fs.readFileSync(path.join(candidate, 'tests', entry), 'utf8');
      if (modules.some((name) => source.includes(`/${name}'`) || source.includes(`/${name}"`))) tests.add(`tests/${entry}`);
      // Guard tests read source files as text (no import of the changed module), so
      // the import-name match misses them: run every guard on a backend change.
      else if (entry.endsWith('-guard.test.js') && touchesBackend(files)) tests.add(`tests/${entry}`);
    }
  }
  for (const file of ALWAYS_RUN_TESTS) {
    if (exists(file)) tests.add(file);
  }
  if (exists('scripts/typecheck-ratchet.mjs')) {
    // Measure HEAD and the candidate in parallel. The committed baseline file can lag
    // behind HEAD (errors landed without a rebaseline); comparing against it would blame
    // every leaf for those errors. Fall back to the committed file only when HEAD cannot
    // be measured (no ratchet script there, or the checker did not run).
    const [baselineMeasured, candidateMeasured] = await Promise.all([
      measureTypeErrors(baseline, node),
      node(candidate, ['scripts/typecheck-ratchet.mjs', '--update']),
    ]);
    if (!candidateMeasured) fail('typecheck_failed');
    const before = baselineMeasured || JSON.parse(fs.readFileSync(path.join(baseline, generated[0]), 'utf8'));
    const after = JSON.parse(fs.readFileSync(path.join(candidate, generated[0]), 'utf8'));
    if (!acceptMovedTypeErrors(before, after, files)) fail('typecheck_regression');
  }
  if (exists('scripts/front-size-baseline.js') && !await node(candidate, ['scripts/front-size-baseline.js', '--write'])) fail('size_baseline_failed');
  /** @type {string[]} */
  const flakyTests = [];
  const quarantined = resolveQuarantinedGateTests({ candidate, tests, quarantine });
  for (const file of tests) {
    if (quarantined.has(file)) continue;
    if (await node(candidate, [file])) continue;
    // Failing on HEAD too: a preexisting failure, not caused by this change.
    if (fs.existsSync(path.join(baseline, file)) && !await node(baseline, [file])) continue;
    // One isolated retry (after the baseline run, so the first run's load is gone)
    // separates a load-dependent flake from a real regression.
    if (!await node(candidate, [file])) fail(`test_failed:${file}`);
    flakyTests.push(file);
  }
  /** @type {string[]} */
  const quarantinedTests = [];
  /** @type {string[]} */
  const quarantinedFailures = [];
  // Quarantined tests: after the pool, concurrency 1, retry=1, never blocking.
  for (const file of quarantined) {
    quarantinedTests.push(file);
    if (await node(candidate, [file]) || await node(candidate, [file])) continue;
    quarantinedFailures.push(file);
  }
  const sources = files.filter((file) => /\.(js|ts|mjs)$/.test(file) && exists(file));
  if (sources.length && !await node(candidate, ['node_modules/eslint/bin/eslint.js', ...sources])) fail('eslint_failed');
  if (files.some((file) => file.startsWith('app_front/'))) await frontendSmoke({ candidate });
  return {
    flakyTests,
    ...(quarantinedTests.length ? { quarantinedTests } : {}),
    ...(quarantinedFailures.length ? { quarantinedFailures } : {}),
  };
}

/**
 * Selected gate test files that are on the active quarantine list. Catalog
 * ids resolve through the candidate's review-verify catalog (lazily, only when
 * an entry is not itself a path).
 *
 * @param {{ candidate: string, tests: Set<string>, quarantine: unknown }} input
 * @returns {Set<string>}
 */
function resolveQuarantinedGateTests({ candidate, tests, quarantine }) {
  const { active } = partitionTestQuarantine(quarantine);
  if (active.length === 0) return new Set();
  /** @type {Record<string, string>} */
  let catalog = {};
  if (active.some((entry) => !entry.id.includes('/'))) {
    try { catalog = resolveReviewVerifyCatalog(candidate); } catch { catalog = {}; }
  }
  return new Set([...tests].filter((file) => isTestFileQuarantined({ entries: active, file, catalog })));
}

/**
 * Copies `source` over `target` through a uniquely named temp file in the target folder, so a process killed
 * mid-copy never leaves a truncated or half-old file. The temp file is created exclusively ('wx' = O_EXCL, which
 * never follows a symlink at the final component), a collision rejects instead of overwriting, and the temp
 * file is removed on any failure.
 * @param {string} source
 * @param {string} target
 * @param {{ tempName?: () => string }} [options] `tempName` is a test seam for forcing collisions.
 */
export function copyFileAtomically(source, target, { tempName = () => randomBytes(8).toString('hex') } = {}) {
  const temporary = `${target}.cretli-integrate-${tempName()}.tmp`;
  let created = false;
  try {
    const fd = fs.openSync(temporary, 'wx', fs.statSync(source).mode & 0o777);
    created = true;
    try {
      fs.writeFileSync(fd, fs.readFileSync(source));
      fs.fchmodSync(fd, fs.statSync(source).mode & 0o777);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, target);
    created = false;
  } finally {
    // Only remove what this call created; on a collision the pre-existing path is not ours.
    if (created) fs.rmSync(temporary, { force: true });
  }
}

/**
 * Returns the paths (default: every path the commit changed) whose working-tree content
 * differs from the committed blob. Deleted paths must be absent. `hash-object --path`
 * applies the clean filters (autocrlf, attributes), so it matches what `git add` stages.
 * @param {{ workspaceFolder: string, commit: string, files?: (string | { path: string, blob?: string })[] }} options
 */
export async function verifyMaterialization({ workspaceFolder, commit, files }) {
  const mismatches = await verifyScope({ workspaceFolder, commit, files });
  if (!mismatches.length) return mismatches;
  // A server killed between update-ref and the copy leaves a durable intent; finish it so the caller sees the real state.
  const recovery = await recoverMaterializationIntent({ workspaceFolder, commit }).catch(() => null);
  return recovery?.recovered ? verifyScope({ workspaceFolder, commit, files }) : mismatches;
}

async function verifyScope({ workspaceFolder, commit, files }) {
  const git = async (args) => (await runGit(args, workspaceFolder, { env: { GIT_LITERAL_PATHSPECS: '0' } })).stdout;
  const changedFiles = (await git(['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--root', commit])).split('\0').filter(Boolean);
  const committedBlobs = new Map((await git(['ls-tree', '-r', '-z', commit])).split('\0').filter(Boolean).map((line) => {
    const tab = line.indexOf('\t');
    return [line.slice(tab + 1), line.slice(0, tab).split(' ')[2]];
  }));
  const scope = files ? files.map((entry) => typeof entry === 'string' ? entry : entry.path) : [...new Set([...changedFiles, ...generated.filter((file) => committedBlobs.has(file))])];
  const mismatches = [];
  for (const file of scope) {
    const blob = committedBlobs.get(file) || '';
    const target = path.join(workspaceFolder, file);
    if (!blob) {
      if (fs.existsSync(target)) mismatches.push(file);
      continue;
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      mismatches.push(file);
      continue;
    }
    const actual = (await git(['hash-object', '--path', file, '--', target]).catch(() => '')).trim();
    if (actual !== blob) mismatches.push(file);
  }
  return mismatches;
}

function intentPath(gitDir) {
  return path.join(gitDir, 'cretli-materialization-intent.json');
}

/** Recover a published integration only when every scoped file still matches its first parent. */
/** @param {{ workspaceFolder: string, commit?: string }} options */
export async function recoverMaterializationIntent({ workspaceFolder, commit: expectedCommit }) {
  workspaceFolder = path.resolve(workspaceFolder);
  const run = async (args) => (await runGit(args, workspaceFolder, { env: { GIT_LITERAL_PATHSPECS: '0' } })).stdout.trim();
  const gitDir = await run(['rev-parse', '--absolute-git-dir']);
  const filename = intentPath(gitDir);
  if (!fs.existsSync(filename)) return { recovered: false, reason: 'no_intent' };
  let intent;
  try { intent = JSON.parse(fs.readFileSync(filename, 'utf8')); }
  catch { return { recovered: false, reason: 'invalid_intent' }; }
  const { commit, parent, files } = intent || {};
  const wipIntent = intent?.wip;
  if (!commit || !parent || !Array.isArray(files) || (expectedCommit && expectedCommit !== commit)) return { recovered: false, reason: 'intent_mismatch' };
  const normalizedFiles = files.map((entry) => typeof entry === 'string' ? { path: entry, blob: '' } : entry);
  if (normalizedFiles.some((entry) => !entry || typeof entry.path !== 'string' || !entry.path || typeof entry.blob !== 'string'
    || path.isAbsolute(entry.path) || path.resolve(workspaceFolder, entry.path) === workspaceFolder
    || !path.resolve(workspaceFolder, entry.path).startsWith(`${workspaceFolder}${path.sep}`))) return { recovered: false, reason: 'invalid_intent_path' };
  for (const entry of normalizedFiles) {
    const target = path.join(workspaceFolder, entry.path);
    const relative = path.relative(workspaceFolder, target);
    let current = workspaceFolder;
    for (const part of relative.split(path.sep)) {
      current = path.join(current, part);
      try {
        if (fs.lstatSync(current).isSymbolicLink()) return { recovered: false, reason: 'symlinked_intent_path', file: entry.path };
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        break;
      }
    }
  }
  const parentOfCommit = await run(['rev-parse', `${commit}^`]).catch(() => '');
  if (parentOfCommit !== parent) return { recovered: false, reason: 'intent_parent_mismatch' };
  if (await run(['rev-parse', 'HEAD']) !== commit) return { recovered: false, reason: 'commit_not_published' };
  // Each target may be at its parent blob (not copied yet) or at the commit blob (copied before the crash).
  const notAtCommit = await verifyScope({ workspaceFolder, commit, files: normalizedFiles });
  if (!notAtCommit.length) {
    const wipSkipped = applyWipEntries(workspaceFolder, wipIntent);
    fs.rmSync(filename, { force: true });
    return { recovered: true, commit, alreadyMaterialized: true, ...(wipSkipped.length ? { wipSkipped } : {}) };
  }
  const notAtParent = new Set((await verifyScope({ workspaceFolder, commit: parent, files: normalizedFiles })));
  const foreign = notAtCommit.filter((file) => notAtParent.has(file));
  if (foreign.length) return { recovered: false, reason: 'foreign_worktree', files: foreign };
  const pending = new Set(notAtCommit);
  for (const entry of normalizedFiles) {
    const file = entry.path;
    if (!pending.has(file)) continue;
    const blob = entry.blob;
    const target = path.join(workspaceFolder, file);
    const actualBlob = (await run(['rev-parse', `${commit}:${file}`]).catch(() => ''));
    if (blob && actualBlob !== blob) return { recovered: false, reason: 'intent_hash_mismatch', file };
    if (!actualBlob) fs.rmSync(target, { force: true });
    else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      // checkout-index writes raw blob bytes (stdout would be UTF-8 decoded), into a private staging dir.
      const staging = fs.mkdtempSync(path.join(gitDir, 'cretli-recover-'));
      try {
        const stagingIndex = path.join(staging, 'index');
        await runGit(['read-tree', commit], workspaceFolder, { env: { GIT_INDEX_FILE: stagingIndex } });
        await runGit(['checkout-index', `--prefix=${staging}/tree/`, '--', file], workspaceFolder, { env: { GIT_INDEX_FILE: stagingIndex, GIT_LITERAL_PATHSPECS: '1' } });
        copyFileAtomically(path.join(staging, 'tree', file), target);
      } finally { fs.rmSync(staging, { recursive: true, force: true }); }
    }
  }
  const remaining = await verifyScope({ workspaceFolder, commit, files: normalizedFiles });
  if (remaining.length) return { recovered: false, reason: 'verification_failed', files: remaining };
  const wipSkipped = applyWipEntries(workspaceFolder, wipIntent);
  fs.rmSync(filename, { force: true });
  return { recovered: true, commit, ...(wipSkipped.length ? { wipSkipped } : {}) };
}


/** Raw porcelain status of one path (not trimmed: the leading space of ' M' is a column). */
async function rawStatus(workspaceFolder, file) {
  return (await runGit(['status', '--porcelain', '--untracked-files=all', '--', file], workspaceFolder, { env: { GIT_LITERAL_PATHSPECS: '1' } })).stdout;
}
const PLAIN_MODIFIED = /^ M [^\n]*\n?$/;
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

/**
 * Finishes WIP merges recorded in an intent: a file still byte-identical to its pre-merge content gets the merged
 * content; a file the user changed since is left alone (the merged copy stays in the store).
 */
function applyWipEntries(workspaceFolder, entries) {
  const skipped = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const target = path.join(workspaceFolder, entry.path);
    try {
      if (sha256(fs.readFileSync(target)) === entry.originalSha256) fs.writeFileSync(target, fs.readFileSync(entry.mergedPath));
      else if (sha256(fs.readFileSync(target)) !== entry.mergedSha256) skipped.push(entry.path);
    } catch { skipped.push(entry.path); }
  }
  return skipped;
}

/** Describes where git left conflict markers, as line ranges of the merged file. */
function conflictRanges(text) {
  const ranges = [];
  let start = 0;
  text.split('\n').forEach((line, i) => {
    if (line.startsWith('<<<<<<<')) start = i + 1;
    else if (line.startsWith('>>>>>>>') && start) { ranges.push(start === i + 1 ? `${start}` : `${start}-${i + 1}`); start = 0; }
  });
  return ranges;
}

/**
 * 3-way merges one dirty working file: base = HEAD blob, ours = the file with foreign WIP, theirs = the patched
 * candidate. Nothing in the workspace is written; the result is returned for a later in-place write.
 * @returns {Promise<{ merged: Buffer, original: Buffer } | { conflict: string }>}
 */
async function mergeWipFile({ workspaceFolder, file, baseDir, theirsDir, scratch, n }) {
  const ours = path.join(workspaceFolder, file);
  const theirs = path.join(theirsDir, file);
  const base = path.join(baseDir, file);
  if (!fs.existsSync(theirs) || !fs.existsSync(base)) return { conflict: `${file}: patch adds or removes a file that has uncommitted changes` };
  const original = fs.readFileSync(ours);
  const mergedPath = path.join(scratch, `merged-${n}`);
  fs.writeFileSync(mergedPath, original);
  const run = await runGit(['merge-file', '-L', 'workspace', '-L', 'base', '-L', 'patch', mergedPath, base, theirs], workspaceFolder, { allowFailure: true });
  const merged = fs.readFileSync(mergedPath);
  if (run.status === 0) return { merged, original };
  const ranges = conflictRanges(merged.toString('utf8'));
  return { conflict: `${file}: ${ranges.length ? `patch hunks overlap uncommitted changes at merged lines ${ranges.join(', ')}` : 'cannot be merged (binary or unmergeable content)'}` };
}

/** Union merge for changelogs: parallel leaves append entries to the same `[Unreleased]` section. */
const UNION_MERGE_ATTRIBUTES = 'CHANGELOG.md merge=union\n';

/**
 * Writes a temporary global attributes file for the 3-way apply so CHANGELOG.md
 * merges as union even in target repositories without that attribute. Nothing
 * tracked (and nothing in $GIT_DIR) is modified. The user's own global
 * attributes file is copied first so its rules keep applying; ours come last
 * and win over it, while the repository's own `.gitattributes` and
 * `info/attributes` still take precedence over both (git attribute order).
 * @param {string} workspaceFolder
 * @param {string} scratch
 * @returns {Promise<string>} path of the temporary attributes file
 */
export async function writeIntegrationAttributesFile(workspaceFolder, scratch) {
  let configured = '';
  try {
    configured = (await runGit(['config', '--path', '--get', 'core.attributesFile'], workspaceFolder, { allowFailure: true })).stdout.trim();
  } catch {}
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const existing = configured || path.join(xdg, 'git', 'attributes');
  let inherited = '';
  try { inherited = fs.readFileSync(existing, 'utf8'); } catch {}
  const file = path.join(scratch, 'integration-attributes');
  fs.writeFileSync(file, `${inherited}${inherited && !inherited.endsWith('\n') ? '\n' : ''}${UNION_MERGE_ATTRIBUTES}`);
  return file;
}

/** Keeps the end of a command's output for a refusal message. */
const outputTail = (text, max = 2000) => {
  const value = String(text || '').trim();
  return value.length > max ? `…${value.slice(-max)}` : value;
};

/**
 * Inserts `entry` right below the `section` heading of a changelog text. The
 * section (and a `# Changelog` title for a new file) is created when missing:
 * after the first `# ` title line, otherwise at the top. Deterministic, no LLM.
 * @param {string} text current changelog ('' when the file does not exist)
 * @param {string} section heading line, e.g. `## Unreleased`
 * @param {string} entry fragment content
 * @returns {string}
 */
export function insertChangelogEntry(text, section, entry) {
  const body = String(entry || '').replace(/\r\n/g, '\n').trim();
  if (!body) return text;
  if (!text) return `# Changelog\n\n${section}\n\n${body}\n`;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const block = body.split('\n');
  let at = lines.findIndex((line) => line.trim() === section.trim());
  if (at >= 0) {
    // Below the heading and its blank separator line; existing entries stay below the new one.
    let insert = at + 1;
    while (insert < lines.length && lines[insert].trim() === '') insert += 1;
    const isBullet = (line) => /^\s*[-*+] /.test(line || '');
    // Bullet lists stay tight; any other content (or the end of the file) keeps a blank separator line.
    const trailing = insert >= lines.length || !(isBullet(lines[insert]) && isBullet(block[block.length - 1])) ? [''] : [];
    lines.splice(at + 1, insert - (at + 1), '', ...block, ...trailing);
    return lines.join(eol);
  }
  at = lines.findIndex((line) => /^# /.test(line));
  const head = at >= 0 ? lines.slice(0, at + 1) : [];
  const rest = at >= 0 ? lines.slice(at + 1) : lines;
  while (rest.length && rest[0].trim() === '') rest.shift();
  return [...head, ...(head.length ? [''] : []), section, '', ...block, '', ...rest].join(eol);
}

/**
 * Refuses when any existing component of `relative` inside `root` is a symlink,
 * so the changelog step never reads, writes or deletes outside the candidate.
 * @param {string} root
 * @param {string} relative
 */
function assertNoSymlinkComponents(root, relative) {
  let current = root;
  for (const part of relative.split('/').filter(Boolean)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink()) fail('unsupported_symlink', relative);
  }
}

/**
 * Applies a changelog fragment (`<fragmentsDir>/<todoId>.md`) to the candidate
 * tree: its content goes under `section` in `target` and the fragment file is
 * removed so it never reaches the commit. Only a fragment the leaf's patch
 * added or changed is consumed; a fragment already in HEAD that the leaf left
 * alone is not this leaf's entry and stays untouched (title fallback applies).
 * @returns {string[]} candidate paths this step changed
 */
function applyChangelogFragment({ candidate, changelog, todoId, title, files }) {
  const fragmentPath = `${changelog.fragmentsDir}/${todoId}.md`;
  assertNoSymlinkComponents(candidate, fragmentPath);
  assertNoSymlinkComponents(candidate, changelog.target);
  const fragment = path.join(candidate, fragmentPath);
  let entry = '';
  if (files.includes(fragmentPath) && fs.existsSync(fragment)) {
    entry = fs.readFileSync(fragment, 'utf8');
    fs.rmSync(fragment, { force: true });
  } else if (changelog.requireFragment) {
    fail('changelog_fragment_missing', `${changelog.fragmentsDir}/${todoId}.md`);
  } else {
    const line = cleanLeafTitle(title);
    entry = line ? `- ${line}` : '';
  }
  if (!entry.trim()) return [];
  const target = path.join(candidate, changelog.target);
  const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, insertChangelogEntry(current, changelog.section, entry));
  return [changelog.target];
}

/** Bytes of combined stdout/stderr kept for a refusal message. */
const COMMAND_TAIL_BYTES = 64 * 1024;

/**
 * Runs `integration.postIntegrateCommand` (argv, no shell) in the candidate tree.
 * stdin is closed, output keeps only a rolling tail (no buffer limit to
 * overflow), and the timeout kills the whole process group so grandchildren
 * (`npm run` scripts) do not outlive the integration.
 * @returns {Promise<void>}
 */
async function runPostIntegrateCommand({ candidate, argv, timeoutMs }) {
  if (!Array.isArray(argv) || !argv.length) fail('post_integrate_command_invalid', 'integration.postIntegrateCommand must be an argv array; a shell string is never run');
  const [file, ...args] = argv;
  const groups = process.platform !== 'win32';
  const outcome = await new Promise((resolve) => {
    let tail = Buffer.alloc(0);
    let timedOut = false;
    const keep = (chunk) => {
      tail = Buffer.concat([tail, chunk]);
      if (tail.length > COMMAND_TAIL_BYTES) tail = tail.subarray(tail.length - COMMAND_TAIL_BYTES);
    };
    let child;
    try {
      child = spawn(file, args, { cwd: candidate, env: { ...process.env, CI: process.env.CI || '1' }, stdio: ['ignore', 'pipe', 'pipe'], detached: groups });
    } catch (error) {
      resolve({ status: `spawn error: ${/** @type {any} */ (error)?.message || error}`, tail: '' });
      return;
    }
    const killTree = () => {
      try { if (groups && child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); }
      catch { try { child.kill('SIGKILL'); } catch {} }
    };
    const timer = setTimeout(() => { timedOut = true; killTree(); }, timeoutMs || DEFAULT_POST_INTEGRATE_TIMEOUT_MS);
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', (error) => { clearTimeout(timer); resolve({ status: `spawn error: ${error.message}`, tail: tail.toString('utf8') }); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      // Reap any grandchild the command left behind in its group.
      if (groups && child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
      const status = timedOut ? `timeout after ${timeoutMs || DEFAULT_POST_INTEGRATE_TIMEOUT_MS} ms` : (code === 0 ? '' : (signal ? `signal ${signal}` : `exit ${code}`));
      resolve({ status, tail: tail.toString('utf8') });
    });
  });
  if (outcome.status) fail('post_integrate_command_failed', `${outcome.status}; ${outputTail(outcome.tail) || 'no output'}`);
}

/**
 * Tree of the candidate working copy (node_modules link excluded) through a
 * private index, so command changes can be told from gate artifacts.
 */
async function snapshotCandidate(candidate, indexFile, baseTree) {
  const env = { GIT_INDEX_FILE: indexFile, GIT_LITERAL_PATHSPECS: '0' };
  if (!fs.existsSync(indexFile)) await runGit(['read-tree', baseTree], candidate, { env });
  await runGit(['add', '-A', '--', '.', ':(exclude)node_modules'], candidate, { env });
  return (await runGit(['write-tree'], candidate, { env })).stdout.trim();
}

/**
 * The opt-in post-integration step (Watcher policy `integration`): changelog
 * fragment, then `postIntegrateCommand`. Every change it makes must lie inside
 * the generated paths; anything else refuses the integration.
 * @returns {Promise<{ changed: string[], consumed: string[] }>} changed candidate paths to add
 *   to the commit scope, and the changelog fragment this step consumed
 */
async function runIntegrationPostStep({ candidate, integration, generatedPaths, tree, todoId, title, scratch, files }) {
  const changelogOn = integration?.changelog?.enabled === true;
  const command = integration?.postIntegrateCommand;
  const commandOn = Array.isArray(command) ? command.length > 0 : Boolean(command);
  if (!changelogOn && !commandOn) return { changed: [], consumed: [] };
  const indexFile = path.join(scratch, 'post-step-index');
  const before = await snapshotCandidate(candidate, indexFile, tree);
  if (changelogOn) applyChangelogFragment({ candidate, changelog: integration.changelog, todoId, title, files });
  if (commandOn) await runPostIntegrateCommand({ candidate, argv: command, timeoutMs: integration.postIntegrateTimeoutMs });
  const after = await snapshotCandidate(candidate, indexFile, tree);
  const changed = (await runGit(['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', before, after], candidate)).stdout.split('\0').filter(Boolean);
  // The changelog fragment is a leaf file the step consumes, not an unexpected change.
  const fragment = changelogOn ? `${integration.changelog.fragmentsDir}/${todoId}.md` : '';
  const unexpected = changed.filter((file) => file !== fragment && !matchesGeneratedPath(file, generatedPaths));
  if (unexpected.length) fail('post_integrate_command_unexpected_change', unexpected.slice(0, 20).join(', '));
  return { changed: changed.filter((file) => file !== fragment), consumed: fragment && changed.includes(fragment) ? [fragment] : [] };
}

/**
 * Commit message of an automatic integration. Without `integration.commitMessage.template`
 * it is the historical `Auto integrate TODO <id>` message, byte for byte.
 */
export function buildIntegrationCommitMessage({ todoId, title, result, verifiedTrailer, flakyTests, quarantinedTests = [], quarantinedFailures = new Set(), commitMessage }) {
  const flakyTrailer = flakyTests.length ? `\nFlaky-tests: ${flakyTests.join(', ')}` : '';
  const quarantinedTrailer = quarantinedTests.length
    ? `\nQuarantined-tests: ${quarantinedTests.map((file) => `${file} (${quarantinedFailures.has(file) ? 'failed' : 'passed'})`).join(', ')}`
    : '';
  const subject = renderCommitSubject(commitMessage, { todoId, title });
  if (!subject) return `Auto integrate TODO ${todoId}\n\nPatch: ${result.patchSha256}\nCycle: ${result.cycleId}\n\n${verifiedTrailer}${flakyTrailer}${quarantinedTrailer}`;
  // A custom subject no longer names the todo, so the `Cretli-Todo` trailer carries it.
  // It sits in the last paragraph so `git interpret-trailers` / `%(trailers)` read it.
  return `${subject}\n\nPatch: ${result.patchSha256}\nCycle: ${result.cycleId}\n\n${verifiedTrailer}\nCretli-Todo: ${todoId}${flakyTrailer}${quarantinedTrailer}`;
}

/**
 * Reads the todo id of an automatic integration commit message: the
 * `Cretli-Todo:` trailer first, the historical `Auto integrate TODO <id>`
 * subject as a fallback. Returns '' for any other commit.
 * @param {unknown} message
 */
export function parseIntegrationCommitTodoId(message) {
  const text = String(message || '');
  const trailer = text.match(/^Cretli-Todo:[ \t]*(\S+)[ \t]*$/m);
  if (trailer) return trailer[1];
  const subject = text.match(/^Auto integrate TODO (\S+)/);
  return subject ? subject[1] : '';
}

/**
 * Every path a patch touches (both sides of a rename), from `git apply --numstat -z`.
 * @param {string} cwd
 * @param {string} patchPath
 * @returns {Promise<string[]>}
 */
async function listPatchPaths(cwd, patchPath) {
  const out = (await runGit(['apply', '--numstat', '-z', patchPath], cwd)).stdout;
  const fields = out.split('\0');
  const paths = [];
  for (let i = 0; i < fields.length; i += 1) {
    const record = fields[i];
    if (!record) continue;
    const parts = record.split('\t');
    // `added\tdeleted\tpath`, or `added\tdeleted\t` followed by the old and new names of a rename.
    if (parts.length >= 3 && parts[2]) paths.push(parts.slice(2).join('\t'));
    else if (parts.length >= 3) { paths.push(fields[i + 1], fields[i + 2]); i += 2; }
  }
  return [...new Set(paths.filter(Boolean))];
}

/** A literal path as a `git apply --exclude` (wildmatch) pattern: glob characters are escaped. */
const literalWildmatch = (file) => file.replace(/[\\*?[\]]/g, '\\$&');

/** Temporary indexes and checkouts isolate both conflicts and gates from foreign edits. */
export async function integrateGitResult({ workspaceFolder, result, todoId, dataDir, integration = undefined, todoTitle = '', gates = runIntegrationGates, quarantine = [], beforePublish = (_publication) => {}, afterPublish = (_publication) => {}, afterMaterialize = (_publication) => {} }) {
  workspaceFolder = path.resolve(workspaceFolder);
  // Finish any interrupted materialization first so it is not mistaken for a foreign change.
  await recoverMaterializationIntent({ workspaceFolder }).catch(() => {});
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-auto-integrate-'));
  const git = async (args, options = {}) => (await runGit(args, workspaceFolder, { ...options, env: { GIT_LITERAL_PATHSPECS: '1', ...options.env } })).stdout.trim();
  const index = path.join(scratch, 'index');
  const env = { GIT_INDEX_FILE: index };
  let published = false;
  let indexLock = '';
  let indexLockFd;
  try {
    const head = await git(['rev-parse', '--verify', 'HEAD']);
    const branch = await git(['symbolic-ref', '--short', 'HEAD']);
    await git(['read-tree', head], { env });
    const attributesFile = await writeIntegrationAttributesFile(workspaceFolder, scratch);
    // Built-in gate artifacts plus the workspace's `integration.generatedPaths`.
    const generatedPaths = resolveGeneratedPaths(integration);
    // A leaf's edits to workspace generated paths are dropped BEFORE the apply, so a
    // conflict confined to a generated file never refuses the integration. The same
    // matcher (isGeneratedPath) decides here and in the post-step filter; the matched
    // patch paths are then excluded literally. The leaf's own changelog fragment is kept.
    const ownFragment = integration?.changelog?.enabled === true ? `${integration.changelog.fragmentsDir}/${todoId}.md` : '';
    const droppedGenerated = generatedPaths.length === generated.length ? []
      : (await listPatchPaths(workspaceFolder, result.patchPath)).filter((file) => file !== ownFragment && matchesGeneratedPath(file, generatedPaths));
    const excludes = [...generated, ...droppedGenerated.map(literalWildmatch)];
    const apply = await runGit(['-c', `core.attributesFile=${attributesFile}`, 'apply', '--cached', '--3way', ...excludes.map((file) => `--exclude=${file}`), result.patchPath], workspaceFolder, { env, allowFailure: true });
    if (apply.status !== 0) fail('integration_conflict');
    const tree = await git(['write-tree'], { env });
    const files = (await git(['diff-tree', '--no-commit-id', '--name-only', '-r', head, tree, '-z'])).split('\0').filter(Boolean);
    const candidate = path.join(scratch, 'candidate');
    const baseline = path.join(scratch, 'baseline');
    for (const [folder, ref] of [[candidate, tree], [baseline, head]]) {
      await runGit(['clone', '--shared', '--no-checkout', workspaceFolder, folder], scratch);
      await runGit(['read-tree', ref], folder);
      await runGit(['checkout-index', '-a'], folder);
      if (fs.existsSync(path.join(workspaceFolder, 'node_modules'))) fs.symlinkSync(path.join(workspaceFolder, 'node_modules'), path.join(folder, 'node_modules'), 'dir');
    }
    if (!files.length) fail('empty_patch');
    const gateResult = await gates({ candidate, baseline, files, quarantine });
    const flakyTests = Array.isArray(gateResult?.flakyTests) ? gateResult.flakyTests : [];
    const quarantinedTests = Array.isArray(gateResult?.quarantinedTests) ? gateResult.quarantinedTests : [];
    const quarantinedFailures = new Set(Array.isArray(gateResult?.quarantinedFailures) ? gateResult.quarantinedFailures : []);
    // Opt-in post step (changelog fragment, post-integrate command); a no-op without policy keys.
    const postStep = await runIntegrationPostStep({ candidate, integration, generatedPaths, tree, todoId, title: todoTitle, scratch, files });
    const postStepFiles = postStep.changed;
    // A consumed fragment the leaf added never reaches HEAD or the workspace, so it leaves the scope.
    const consumedNew = new Set();
    for (const file of postStep.consumed) {
      if ((await runGit(['cat-file', '-e', `${head}:${file}`], workspaceFolder, { allowFailure: true })).status !== 0) consumedNew.add(file);
    }
    const scope = [...new Set([...files, ...generated.filter((file) => fs.existsSync(path.join(candidate, file))), ...postStepFiles])].filter((file) => !consumedNew.has(file));
    // Every post-step file's final state (including a consumed fragment's deletion) lives in the
    // candidate working copy, not in the patched index. A deleted file with local WIP therefore
    // has no "theirs" and refuses like any patch that removes a file with uncommitted changes.
    const postStepChanged = new Set([...postStepFiles, ...postStep.consumed]);
    // Files with foreign uncommitted changes are merged 3-way instead of refused; only overlapping hunks refuse.
    const wipFiles = new Map();
    for (const file of scope) {
      for (let part = path.join(workspaceFolder, file); part !== workspaceFolder; part = path.dirname(part)) {
        if (fs.lstatSync(part, { throwIfNoEntry: false })?.isSymbolicLink()) fail('protected_workspace_symlink');
      }
      const candidatePath = path.join(candidate, file);
      if (fs.lstatSync(candidatePath, { throwIfNoEntry: false })?.isSymbolicLink()) fail('unsupported_symlink');
      const status = await rawStatus(workspaceFolder, file);
      if (!status) continue;
      // Only a plain unstaged modification of a tracked regular file can carry WIP; anything else keeps refusing.
      if (!PLAIN_MODIFIED.test(status) || !fs.statSync(path.join(workspaceFolder, file), { throwIfNoEntry: false })?.isFile()) fail('protected_workspace_change');
      wipFiles.set(file, null);
    }
    const wipConflicts = [];
    if (wipFiles.size) {
      const baseDir = path.join(scratch, 'wip-base');
      const baseIndex = path.join(scratch, 'wip-base-index');
      await git(['read-tree', head], { env: { GIT_INDEX_FILE: baseIndex } });
      await git(['checkout-index', `--prefix=${baseDir}/`, '--', ...wipFiles.keys()], { env: { GIT_INDEX_FILE: baseIndex } });
      // Both sides come out of this repository's own filters so line endings match the working files.
      const theirsDir = path.join(scratch, 'wip-theirs');
      await git(['checkout-index', `--prefix=${theirsDir}/`, '--', ...wipFiles.keys()], { env });
      for (const file of wipFiles.keys()) {
        if (!postStepChanged.has(file)) continue;
        const theirs = path.join(theirsDir, file);
        fs.rmSync(theirs, { force: true });
        if (fs.existsSync(path.join(candidate, file))) {
          fs.mkdirSync(path.dirname(theirs), { recursive: true });
          fs.copyFileSync(path.join(candidate, file), theirs);
        }
      }
      let n = 0;
      for (const file of wipFiles.keys()) {
        const merge = await mergeWipFile({ workspaceFolder, file, baseDir, theirsDir, scratch, n: n++ });
        if ('conflict' in merge) wipConflicts.push(merge.conflict);
        else wipFiles.set(file, merge);
      }
      if (wipConflicts.length) fail('protected_workspace_change', wipConflicts.join('; '));
    }
    const cleanScope = scope.filter((file) => !wipFiles.has(file));
    if (await git(['rev-parse', 'HEAD']) !== head || await git(['symbolic-ref', '--short', 'HEAD']) !== branch) fail('head_changed');
    // Stage only the verified scope, using an index independent of the user's staging area.
    // The consumed fragment is staged as removed in the candidate only: the patched index still holds it.
    await runGit(['add', '-A', '--', ...scope, ...consumedNew], candidate, { env: { GIT_LITERAL_PATHSPECS: '1' } });
    const finalTree = (await runGit(['write-tree'], candidate)).stdout.trim();
    let verifiedTrailer = 'Verified-by: none';
    try {
      verifiedTrailer = await readLatestLeafVerifiedByTrailer({ workspaceFolder, dataDir, leafId: todoId });
    } catch {}
    // The candidate clone shares objects only in the read direction.
    await git(['fetch', '--no-tags', candidate, finalTree]);
    // Tests that only passed on their isolated retry stay visible in the history (Flaky-tests trailer);
    // quarantined tests never block, the Quarantined-tests trailer keeps them and their outcome visible.
    const commitMessage = buildIntegrationCommitMessage({ todoId, title: todoTitle, result, verifiedTrailer, flakyTests, quarantinedTests, quarantinedFailures, commitMessage: integration?.commitMessage });
    // The repository's configured identity: a hardcoded bot author would leak a second contributor into the history.
    const commit = await git(['commit-tree', finalTree, '-p', head, '-m', commitMessage], { env: await readAuthorAsync(workspaceFolder) });
    const userIndex = await git(['rev-parse', '--path-format=absolute', '--git-path', 'index']);
    indexLock = `${userIndex}.lock`;
    try { indexLockFd = fs.openSync(indexLock, 'wx'); }
    catch { indexLock = ''; fail('protected_workspace_index_lock'); }
    const preservedIndex = path.join(scratch, 'preserved-index');
    fs.copyFileSync(userIndex, preservedIndex);
    // Recheck under the index lock: a user could have staged a scope path during gates.
    for (const file of cleanScope) {
      if (await git(['status', '--porcelain', '--untracked-files=all', '--', file])) fail('protected_workspace_change');
    }
    for (const [file, merge] of wipFiles) {
      // Also guards the index move below: a file staged meanwhile must keep the user's staged blob.
      if (!PLAIN_MODIFIED.test(await rawStatus(workspaceFolder, file))) fail('protected_workspace_change', `${file}: staged or changed while integrating`);
      if (!fs.readFileSync(path.join(workspaceFolder, file)).equals(merge.original)) fail('protected_workspace_change', `${file}: changed while integrating`);
    }
    const gitDir = await git(['rev-parse', '--absolute-git-dir']);
    // Original WIP copies go to _carry; merged results are stored durably (carry, or the git dir without a dataDir).
    const carry = dataDir ? path.join(dataDir, 'worktree-results', '_carry', `${todoId || 'integrate'}-${Date.now()}`) : '';
    const mergedStore = carry ? path.join(carry, '_merged') : path.join(gitDir, `cretli-wip-merged-${commit}`);
    const wipEntries = [];
    for (const [file, merge] of wipFiles) {
      if (carry) {
        fs.mkdirSync(path.dirname(path.join(carry, file)), { recursive: true });
        fs.writeFileSync(path.join(carry, file), merge.original);
      }
      const mergedPath = path.join(mergedStore, file);
      fs.mkdirSync(path.dirname(mergedPath), { recursive: true });
      fs.writeFileSync(mergedPath, merge.merged);
      wipEntries.push({ path: file, mergedPath, originalSha256: sha256(merge.original), mergedSha256: sha256(merge.merged) });
    }
    await beforePublish({ commit, branch, files: scope });
    const intent = intentPath(gitDir);
    const treeEntries = (await git(['ls-tree', '-r', '-z', commit])).split('\0').filter(Boolean);
    const blobs = new Map(treeEntries.map((line) => { const tab = line.indexOf('\t'); return [line.slice(tab + 1), line.slice(0, tab).split(' ')[2]]; }));
    const intentData = { commit, parent: head, files: cleanScope.map((file) => ({ path: file, blob: blobs.get(file) || '' })), wip: wipEntries };
    const intentTemp = `${intent}.${randomBytes(8).toString('hex')}.tmp`;
    const intentFd = fs.openSync(intentTemp, 'wx', 0o600);
    try { fs.writeFileSync(intentFd, JSON.stringify(intentData)); fs.fsyncSync(intentFd); }
    finally { fs.closeSync(intentFd); }
    try {
      fs.renameSync(intentTemp, intent);
      const dirFd = fs.openSync(gitDir, 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } finally { fs.rmSync(intentTemp, { force: true }); }
    try { await git(['update-ref', `refs/heads/${branch}`, commit, head]); }
    catch (error) { fs.rmSync(intent, { force: true }); throw error; }
    published = true;
    await afterPublish({ commit, branch, files: scope });
    for (const file of cleanScope) {
      const source = path.join(candidate, file);
      const target = path.join(workspaceFolder, file);
      if (fs.existsSync(source)) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        copyFileAtomically(source, target);
      } else fs.rmSync(target, { force: true });
    }
    // WIP files are rewritten in place (same inode, owner and mode) with the merged content.
    // Re-read right before writing: a user edit since the check wins, and the merged result stays in the store.
    const changedWip = [];
    for (const [file, merge] of wipFiles) {
      const target = path.join(workspaceFolder, file);
      if (fs.readFileSync(target).equals(merge.original)) fs.writeFileSync(target, merge.merged);
      else changedWip.push(file);
    }
    if (changedWip.length) {
      const where = wipEntries.filter((entry) => changedWip.includes(entry.path)).map((entry) => `${entry.path} (merged copy: ${entry.mergedPath})`).join(', ');
      throw Object.assign(new Error(`materialization_mismatch:${changedWip.join(',')}`), { code: 'materialization_mismatch', paths: changedWip, files: scope, artifacts: where });
    }
    fs.rmSync(intent, { force: true });
    await afterMaterialize({ commit, branch, files: scope });
    const assertMaterialized = async () => {
      const mismatches = await verifyMaterialization({ workspaceFolder, commit, files: cleanScope });
      if (mismatches.length) throw Object.assign(new Error(`materialization_mismatch:${mismatches.join(',')}`), { code: 'materialization_mismatch', paths: mismatches, files: scope, artifacts: mismatches.join(',') });
    };
    await assertMaterialized();
    await git(['add', '-A', '--', ...cleanScope], { env: { GIT_INDEX_FILE: preservedIndex } });
    // A WIP file's index entry follows the new commit so only the foreign changes remain as unstaged diff.
    for (const file of wipFiles.keys()) {
      const entry = treeEntries.find((line) => line.slice(line.indexOf('\t') + 1) === file);
      const [mode, , blob] = entry.slice(0, entry.indexOf('\t')).split(' ');
      await git(['update-index', '--add', '--cacheinfo', `${mode},${blob},${file}`], { env: { GIT_INDEX_FILE: preservedIndex } });
    }
    fs.copyFileSync(preservedIndex, indexLock);
    fs.renameSync(indexLock, userIndex);
    indexLock = '';
    // Re-verify once the index is swapped: anything that rewrote the files in between must halt automation, not pass silently.
    await assertMaterialized();
    if (!carry) fs.rmSync(mergedStore, { recursive: true, force: true });
    return { ok: true, commit, branch, files: scope, ...(flakyTests.length ? { flakyTests } : {}), ...(quarantinedTests.length ? { quarantinedTests } : {}) };
  } catch (error) {
    // A published commit stays pending confirmation, except a materialization mismatch which the caller handles itself.
    if (published && error.code !== 'materialization_mismatch') error.code = 'confirmation_pending';
    throw error;
  } finally {
    if (indexLockFd !== undefined) fs.closeSync(indexLockFd);
    if (indexLock) fs.rmSync(indexLock, { force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
