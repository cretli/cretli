import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { createTempRepo, git, tempDir } from './helpers/temp-git-repo.js';
import {
  buildIntegrationCommitMessage,
  insertChangelogEntry,
  integrateGitResult,
  parseIntegrationCommitTodoId,
} from '../lib/integration/git-integrator.js';
import {
  defaultIntegrationPolicy,
  normalizeIntegrationPolicy,
  renderCommitSubject,
  resolveGeneratedPaths,
} from '../lib/integration/integration-policy.js';
import { defaultWorkspaceWatcherPolicy, normalizeWorkspaceWatcherPolicy } from '../lib/persist/workspace-watchers-persist.js';

const node = process.execPath;
// The candidate clone reads global Git config (not the repo's own): keep a host
// `core.autocrlf=true` from turning the LF fixtures into CRLF checkouts.
const isolatedGlobalConfig = path.join(tempDir('cretli-post-step-gitconfig-'), 'gitconfig');
fs.writeFileSync(isolatedGlobalConfig, '');
process.env.GIT_CONFIG_GLOBAL = isolatedGlobalConfig;

/**
 * A repo whose patch (taken from `edits`) is applied by the integrator.
 * @param {import('node:test').TestContext} t
 * @param {Record<string, string | { symlink: string }>} edits path -> new content (or a symlink target)
 * @param {Record<string, string>} [initial] committed files
 */
function setup(t, edits, initial = {}) {
  const { dir: repo } = createTempRepo({ file: 'src.txt', content: 'src\n' });
  git(repo, ['config', 'core.autocrlf', 'false']);
  git(repo, ['config', 'user.name', 'Cretli Test']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  for (const [file, content] of Object.entries(initial)) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
  }
  if (Object.keys(initial).length) {
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'initial files']);
  }
  const dataDir = tempDir('cretli-post-step-data-');
  t.after(() => { fs.rmSync(repo, { recursive: true, force: true }); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const head = git(repo, ['rev-parse', 'HEAD']).trim();
  for (const [file, content] of Object.entries(edits)) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    if (typeof content === 'object') fs.symlinkSync(content.symlink, path.join(repo, file));
    else fs.writeFileSync(path.join(repo, file), content);
  }
  git(repo, ['add', '-A']);
  const patchPath = path.join(dataDir, 'p.patch');
  fs.writeFileSync(patchPath, git(repo, ['diff', '--cached', '--binary', head]));
  git(repo, ['reset', '-q', '--hard', head]);
  git(repo, ['clean', '-qfd']);
  return { repo, dataDir, patchPath, head };
}

const run = (f, extra = {}) => integrateGitResult({
  workspaceFolder: f.repo, dataDir: f.dataDir, todoId: 't1',
  result: { patchPath: f.patchPath, patchSha256: 'x', cycleId: 'c1' }, gates: () => {}, ...extra,
});

const integration = (patch) => normalizeIntegrationPolicy(patch);
const committedFiles = (repo) => git(repo, ['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean).sort();

test('without integration policy the commit message is the historical one, byte for byte', async (t) => {
  const f = setup(t, { 'src.txt': 'src changed\n' });
  const out = await run(f, { todoTitle: '[idea] feat(ui): something' });
  assert.equal(out.ok, true);
  assert.equal(git(f.repo, ['log', '-1', '--format=%B']).trimEnd(), 'Auto integrate TODO t1\n\nPatch: x\nCycle: c1\n\nVerified-by: none');
  // The normalized default policy is the same: no post step, no new message.
  const outDefault = buildIntegrationCommitMessage({ todoId: 't1', title: 'feat: x', result: { patchSha256: 'x', cycleId: 'c1' }, verifiedTrailer: 'Verified-by: none', flakyTests: [], commitMessage: defaultIntegrationPolicy().commitMessage });
  assert.equal(outDefault, 'Auto integrate TODO t1\n\nPatch: x\nCycle: c1\n\nVerified-by: none');
});

test('generatedPaths: leaf edits to generated paths are dropped from the commit', async (t) => {
  const f = setup(t, { 'src.txt': 'src changed\n', 'gen/out.json': '{"leaf":true}\n', 'api-manifest.json': '{}\n' });
  const out = await run(f, { integration: integration({ generatedPaths: ['gen', 'api-manifest.json'] }) });
  assert.equal(out.ok, true);
  assert.deepEqual(committedFiles(f.repo), ['src.txt']);
  assert.equal(fs.existsSync(path.join(f.repo, 'gen/out.json')), false);
});

test('generatedPaths: a patch touching only generated paths is an empty patch', async (t) => {
  const f = setup(t, { 'types/a.d.ts': 'x\n' });
  await assert.rejects(run(f, { integration: integration({ generatedPaths: ['types/**'] }) }), { code: 'empty_patch' });
  assert.equal(git(f.repo, ['rev-parse', 'HEAD']).trim(), f.head);
});

test('postIntegrateCommand: regenerated files land in the same commit and the workspace', async (t) => {
  const f = setup(t, { 'src.txt': 'src changed\n', 'gen/out.json': 'leaf version\n' });
  const script = "const fs=require('fs');fs.mkdirSync('gen',{recursive:true});fs.writeFileSync('gen/out.json',JSON.stringify({src:fs.readFileSync('src.txt','utf8')})+'\\n')";
  const out = await run(f, { integration: integration({ generatedPaths: ['gen'], postIntegrateCommand: [node, '-e', script] }) });
  assert.equal(out.ok, true);
  assert.deepEqual(committedFiles(f.repo), ['gen/out.json', 'src.txt']);
  const expected = `${JSON.stringify({ src: 'src changed\n' })}\n`;
  assert.equal(git(f.repo, ['show', 'HEAD:gen/out.json']), expected);
  assert.equal(fs.readFileSync(path.join(f.repo, 'gen/out.json'), 'utf8'), expected);
  assert.equal(git(f.repo, ['status', '--porcelain']).trim(), '');
  assert.equal(git(f.repo, ['log', '-1', '--format=%s']).trim(), 'Auto integrate TODO t1');
});

test('postIntegrateCommand: a change outside generatedPaths refuses and commits nothing', async (t) => {
  const f = setup(t, { 'src.txt': 'src changed\n' });
  const script = "require('fs').writeFileSync('README.md','tampered\\n')";
  await assert.rejects(run(f, { integration: integration({ generatedPaths: ['gen'], postIntegrateCommand: [node, '-e', script] }) }), (error) => {
    assert.equal(error.code, 'post_integrate_command_unexpected_change');
    assert.match(error.artifacts, /README\.md/);
    return true;
  });
  assert.equal(git(f.repo, ['rev-parse', 'HEAD']).trim(), f.head);
  assert.equal(fs.readFileSync(path.join(f.repo, 'src.txt'), 'utf8'), 'src\n');
});

test('postIntegrateCommand: a non-zero exit refuses with the output tail', async (t) => {
  const f = setup(t, { 'src.txt': 'src changed\n' });
  const script = "console.error('manifest build broke');process.exit(3)";
  await assert.rejects(run(f, { integration: integration({ generatedPaths: ['gen'], postIntegrateCommand: [node, '-e', script] }) }), (error) => {
    assert.equal(error.code, 'post_integrate_command_failed');
    assert.match(error.artifacts, /exit 3/);
    assert.match(error.artifacts, /manifest build broke/);
    return true;
  });
  assert.equal(git(f.repo, ['rev-parse', 'HEAD']).trim(), f.head);
});

test('postIntegrateCommand: a shell string is never run', async (t) => {
  const f = setup(t, { 'src.txt': 'src changed\n' });
  await assert.rejects(run(f, { integration: integration({ postIntegrateCommand: 'touch pwned' }) }), { code: 'post_integrate_command_invalid' });
  assert.equal(git(f.repo, ['rev-parse', 'HEAD']).trim(), f.head);
});

const changelogBase = '# Changelog\n\n## Unreleased\n\n- older entry\n\n## 1.0.0\n\n- first\n';

test('changelog: the fragment goes under the section and is removed in the same commit', async (t) => {
  const f = setup(t, { 'src.txt': 'src changed\n', 'changes/t1.md': '- Add the post step\n', 'CHANGELOG.md': 'leaf edit\n' }, { 'CHANGELOG.md': changelogBase });
  const out = await run(f, { integration: integration({ changelog: {} }) });
  assert.equal(out.ok, true);
  assert.deepEqual(committedFiles(f.repo), ['CHANGELOG.md', 'src.txt']);
  const expected = '# Changelog\n\n## Unreleased\n\n- Add the post step\n- older entry\n\n## 1.0.0\n\n- first\n';
  assert.equal(git(f.repo, ['show', 'HEAD:CHANGELOG.md']), expected);
  assert.equal(fs.readFileSync(path.join(f.repo, 'CHANGELOG.md'), 'utf8'), expected);
  assert.equal(fs.existsSync(path.join(f.repo, 'changes/t1.md')), false);
  assert.equal(git(f.repo, ['ls-tree', '-r', '--name-only', 'HEAD', 'changes']).trim(), '');
});

test('changelog: uncommitted edits to the changelog are merged 3-way', async (t) => {
  const f = setup(t, { 'src.txt': 'src changed\n', 'changes/t1.md': '- New entry\n' }, { 'CHANGELOG.md': changelogBase });
  fs.writeFileSync(path.join(f.repo, 'CHANGELOG.md'), changelogBase.replace('- first\n', '- first\n- local note\n'));
  const out = await run(f, { integration: integration({ changelog: {} }) });
  assert.equal(out.ok, true);
  assert.equal(git(f.repo, ['show', 'HEAD:CHANGELOG.md']), changelogBase.replace('- older entry', '- New entry\n- older entry'));
  assert.equal(fs.readFileSync(path.join(f.repo, 'CHANGELOG.md'), 'utf8'),
    changelogBase.replace('- older entry', '- New entry\n- older entry').replace('- first\n', '- first\n- local note\n'));
});

test('changelog: a missing fragment falls back to the title or refuses with requireFragment', async (t) => {
  const f = setup(t, { 'src.txt': 'src changed\n' }, { 'CHANGELOG.md': changelogBase });
  await assert.rejects(run(f, { integration: integration({ changelog: { requireFragment: true } }) }), { code: 'changelog_fragment_missing' });
  assert.equal(git(f.repo, ['rev-parse', 'HEAD']).trim(), f.head);
  const out = await run(f, { integration: integration({ changelog: {} }), todoTitle: '[idea] fix: Handle the edge case' });
  assert.equal(out.ok, true);
  assert.match(git(f.repo, ['show', 'HEAD:CHANGELOG.md']), /## Unreleased\n\n- fix: Handle the edge case\n- older entry/);
});

test('commitMessage template: conventional subject plus Cretli-Todo trailer', async (t) => {
  const f = setup(t, { 'src.txt': 'src changed\n' });
  const out = await run(f, { todoTitle: '[idea] feat(watcher): Post-integration step', integration: integration({ commitMessage: { template: '{type}({scope}): {title}' } }) });
  assert.equal(out.ok, true);
  const message = git(f.repo, ['log', '-1', '--format=%B']).trimEnd();
  assert.equal(message, 'feat(watcher): Post-integration step\n\nPatch: x\nCycle: c1\n\nVerified-by: none\nCretli-Todo: t1');
  assert.equal(git(f.repo, ['log', '-1', '--format=%(trailers:key=Cretli-Todo,valueonly)']).trim(), 't1');
  assert.equal(parseIntegrationCommitTodoId(message), 't1');
  assert.equal(parseIntegrationCommitTodoId('Auto integrate TODO abc\n\nPatch: x'), 'abc');
  assert.equal(parseIntegrationCommitTodoId('chore: unrelated'), '');
});

test('renderCommitSubject: defaultType, empty scope and placeholders', () => {
  const cm = { template: '{type}({scope}): {title} [{todoId}]', defaultType: 'chore' };
  assert.equal(renderCommitSubject(cm, { todoId: 'id1', title: '[idea] Plain title' }), 'chore: Plain title [id1]');
  assert.equal(renderCommitSubject(cm, { todoId: 'id1', title: 'docs(api): Explain' }), 'docs(api): Explain [id1]');
  assert.equal(renderCommitSubject({ template: '' }, { todoId: 'id1', title: 'x' }), '');
});

test('renderCommitSubject: title parentheses, breaking marker and non-conventional prefixes', () => {
  const cm = { template: '{type}({scope}): {title}', defaultType: 'chore' };
  // Only the template's empty ({scope}) group goes; the title keeps its parentheses.
  assert.equal(renderCommitSubject(cm, { todoId: 'i', title: 'Add f() and g(x) helpers' }), 'chore: Add f() and g(x) helpers');
  assert.equal(renderCommitSubject(cm, { todoId: 'i', title: 'feat(ui)!: Drop (legacy) API' }), 'feat(ui)!: Drop (legacy) API');
  assert.equal(renderCommitSubject(cm, { todoId: 'i', title: 'fix!: Breaking fix' }), 'fix!: Breaking fix');
  assert.equal(renderCommitSubject({ template: '{type}: {title}' }, { todoId: 'i', title: 'feat(a)!: x' }), 'feat!: x');
  // "Note:" or a capitalised type is not a conventional-commit prefix.
  assert.equal(renderCommitSubject(cm, { todoId: 'i', title: 'Note: keep this' }), 'chore: Note: keep this');
  assert.equal(renderCommitSubject(cm, { todoId: 'i', title: 'Feat: capitalised' }), 'chore: Feat: capitalised');
});

const generatedFiles = (f, policy) => run(f, { integration: integration({ generatedPaths: policy }) }).then(() => committedFiles(f.repo));

test('generatedPaths: brace globs drop every alternative and nothing else', async (t) => {
  const edits = { 'src.txt': 'x\n', 'a/x.json': '1\n', 'b/deep/y.json': '2\n', 'c/z.json': '3\n' };
  const f = setup(t, edits);
  assert.deepEqual(await generatedFiles(f, ['{a,b}/**']), ['c/z.json', 'src.txt']);
});

test('generatedPaths: a leading **/ also matches files at the repository root', async (t) => {
  const edits = { 'src.txt': 'x\n', 'root.gen.json': '1\n', 'deep/dir/x.gen.json': '2\n', 'keep.json': '3\n' };
  const f = setup(t, edits);
  assert.deepEqual(await generatedFiles(f, ['**/*.gen.json']), ['keep.json', 'src.txt']);
});

test('generatedPaths: a single * never crosses / (same matcher in the patch and in the post step)', async (t) => {
  const edits = { 'types/a.d.ts': '1\n', 'types/sub/b.d.ts': '2\n' };
  const f = setup(t, edits);
  assert.deepEqual(await generatedFiles(f, ['types/*.d.ts']), ['types/sub/b.d.ts']);
  // The post step uses the same rule: a nested file is not generated, so a command writing it is refused.
  const g = setup(t, { 'src.txt': 'x\n' });
  const script = "const fs=require('fs');fs.mkdirSync('types/sub',{recursive:true});fs.writeFileSync('types/sub/c.d.ts','x')";
  await assert.rejects(run(g, { integration: integration({ generatedPaths: ['types/*.d.ts'], postIntegrateCommand: [node, '-e', script] }) }),
    (error) => error.code === 'post_integrate_command_unexpected_change' && /types\/sub\/c\.d\.ts/.test(error.artifacts));
});

test('postIntegrateCommand: uncommitted edits of a regenerated file merge against the regenerated version', async (t) => {
  const generatedBase = `${Array.from({ length: 12 }, (_, i) => `line${i + 1}`).join('\n')}\n`;
  const f = setup(t, { 'src.txt': 'src changed\n' }, { 'gen/out.txt': generatedBase });
  fs.writeFileSync(path.join(f.repo, 'gen/out.txt'), generatedBase.replace('line12', 'line12-local'));
  const script = "const fs=require('fs');fs.writeFileSync('gen/out.txt',fs.readFileSync('gen/out.txt','utf8').replace('line1\\n','line1-regenerated\\n'))";
  const out = await run(f, { integration: integration({ generatedPaths: ['gen'], postIntegrateCommand: [node, '-e', script] }) });
  assert.equal(out.ok, true);
  assert.equal(git(f.repo, ['show', 'HEAD:gen/out.txt']), generatedBase.replace('line1\n', 'line1-regenerated\n'));
  assert.equal(fs.readFileSync(path.join(f.repo, 'gen/out.txt'), 'utf8'), generatedBase.replace('line1\n', 'line1-regenerated\n').replace('line12', 'line12-local'));
});

test('postIntegrateCommand: a timeout kills the whole process group and is reported as a timeout', async (t) => {
  const f = setup(t, { 'src.txt': 'src changed\n' });
  // The grandchild inherits the output pipes: without a group kill the run would wait for it.
  const script = "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'inherit'});console.log('started');setTimeout(()=>{},30000)";
  const started = Date.now();
  await assert.rejects(run(f, { integration: integration({ generatedPaths: ['gen'], postIntegrateCommand: [node, '-e', script], postIntegrateTimeoutMs: 1000 }) }), (error) => {
    assert.equal(error.code, 'post_integrate_command_failed');
    assert.match(error.artifacts, /^timeout after 1000 ms; .*started/s);
    return true;
  });
  assert.ok(Date.now() - started < 15000, 'the timeout must not wait for the grandchild');
  assert.equal(git(f.repo, ['rev-parse', 'HEAD']).trim(), f.head);
});

test('postIntegrateCommand: large output is not mistaken for a timeout and stdin is closed', async (t) => {
  const f = setup(t, { 'src.txt': 'src changed\n' });
  // 40 MB of output, then read stdin: a closed stdin ends at once, an open one would hang until the timeout.
  const script = "process.stdout.write('x'.repeat(40*1024*1024));process.stdin.resume();process.stdin.on('end',()=>process.exit(5))";
  await assert.rejects(run(f, { integration: integration({ generatedPaths: ['gen'], postIntegrateCommand: [node, '-e', script], postIntegrateTimeoutMs: 20000 }) }), (error) => {
    assert.equal(error.code, 'post_integrate_command_failed');
    assert.match(error.artifacts, /^exit 5; /);
    return true;
  });
});

test('changelog: a fragment already in HEAD that the leaf did not touch is not consumed', async (t) => {
  const f = setup(t, { 'src.txt': 'src changed\n' }, { 'CHANGELOG.md': changelogBase, 'changes/t1.md': '- stale entry\n' });
  const out = await run(f, { integration: integration({ changelog: {} }), todoTitle: 'Leaf title' });
  assert.equal(out.ok, true);
  assert.match(git(f.repo, ['show', 'HEAD:CHANGELOG.md']), /## Unreleased\n\n- Leaf title\n- older entry/);
  assert.equal(git(f.repo, ['show', 'HEAD:changes/t1.md']), '- stale entry\n');
  assert.equal(fs.readFileSync(path.join(f.repo, 'changes/t1.md'), 'utf8'), '- stale entry\n');
});

test('changelog: a fragment in HEAD that the leaf changed is consumed and deleted in the commit', async (t) => {
  const f = setup(t, { 'src.txt': 'src changed\n', 'changes/t1.md': '- updated entry\n' }, { 'CHANGELOG.md': changelogBase, 'changes/t1.md': '- stale entry\n' });
  const out = await run(f, { integration: integration({ changelog: {} }) });
  assert.equal(out.ok, true);
  assert.match(git(f.repo, ['show', 'HEAD:CHANGELOG.md']), /## Unreleased\n\n- updated entry\n- older entry/);
  assert.equal(git(f.repo, ['ls-tree', '-r', '--name-only', 'HEAD', 'changes']).trim(), '');
  assert.equal(fs.existsSync(path.join(f.repo, 'changes/t1.md')), false);
});

test('changelog: a symlinked fragments directory or target parent is refused', async (t) => {
  const outside = tempDir('cretli-post-step-outside-');
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 't1.md'), '- outside entry\n');
  const f = setup(t, { 'src.txt': 'src changed\n', changes: { symlink: outside } }, { 'CHANGELOG.md': changelogBase });
  await assert.rejects(run(f, { integration: integration({ changelog: {} }) }), { code: 'unsupported_symlink' });
  assert.equal(fs.readFileSync(path.join(outside, 't1.md'), 'utf8'), '- outside entry\n');
  const g = setup(t, { 'src.txt': 'src changed\n', docs: { symlink: outside } });
  await assert.rejects(run(g, { integration: integration({ changelog: { target: 'docs/CHANGELOG.md' } }), todoTitle: 'x' }), { code: 'unsupported_symlink' });
  assert.equal(fs.existsSync(path.join(outside, 'CHANGELOG.md')), false);
  assert.equal(git(g.repo, ['rev-parse', 'HEAD']).trim(), g.head);
});

test('insertChangelogEntry: creates the file or section deterministically', () => {
  assert.equal(insertChangelogEntry('', '## Unreleased', '- a'), '# Changelog\n\n## Unreleased\n\n- a\n');
  assert.equal(insertChangelogEntry('# Changelog\n\n## 1.0\n\n- x\n', '## Unreleased', '- a'), '# Changelog\n\n## Unreleased\n\n- a\n\n## 1.0\n\n- x\n');
  assert.equal(insertChangelogEntry('# C\n\n## Unreleased\n', '## Unreleased', '- a'), '# C\n\n## Unreleased\n\n- a\n');
});

test('policy normalization: defaults, sanitizing and implicit changelog target', () => {
  assert.deepEqual(normalizeWorkspaceWatcherPolicy({}).integration, defaultIntegrationPolicy());
  assert.deepEqual(defaultWorkspaceWatcherPolicy().integration, defaultIntegrationPolicy());
  const policy = normalizeIntegrationPolicy({
    generatedPaths: ['types/', '../escape', '/abs', 'types', '.git/x', 'cssNew/**'],
    postIntegrateCommand: ['npm', 'run', 'manifest'],
    postIntegrateTimeoutMs: 5,
    changelog: { section: '## Next\nextra' },
  });
  assert.deepEqual(policy.generatedPaths, ['types', 'cssNew/**']);
  assert.deepEqual(policy.postIntegrateCommand, ['npm', 'run', 'manifest']);
  assert.equal(policy.postIntegrateTimeoutMs, 600000);
  assert.equal(policy.changelog.enabled, true);
  assert.equal(policy.changelog.section, '## Next');
  assert.ok(resolveGeneratedPaths(policy).includes('CHANGELOG.md'));
  assert.equal(normalizeIntegrationPolicy({ changelog: { enabled: false } }).changelog.enabled, false);
  assert.deepEqual(resolveGeneratedPaths(undefined), ['docs/typecheck-baseline.json', 'tests/fixtures/front-size-baseline.json']);
});

test('changelog: a consumed HEAD fragment with local WIP refuses instead of leaving the fragment behind', async (t) => {
  const fragmentBase = `${Array.from({ length: 10 }, (_, i) => `- entry ${i + 1}`).join('\n')}\n`;
  const f = setup(t, { 'src.txt': 'src changed\n', 'changes/t1.md': fragmentBase.replace('- entry 1\n', '- entry 1 (leaf)\n') },
    { 'CHANGELOG.md': changelogBase, 'changes/t1.md': fragmentBase });
  // A non-conflicting operator edit of the same fragment (another region than the leaf's hunk).
  const local = fragmentBase.replace('- entry 10\n', '- entry 10 (local)\n');
  fs.writeFileSync(path.join(f.repo, 'changes/t1.md'), local);
  await assert.rejects(run(f, { integration: integration({ changelog: {} }) }), (error) => {
    assert.equal(error.code, 'protected_workspace_change');
    assert.match(error.artifacts, /changes\/t1\.md: patch adds or removes a file that has uncommitted changes/);
    return true;
  });
  // Nothing was committed and the operator's edit is untouched.
  assert.equal(git(f.repo, ['rev-parse', 'HEAD']).trim(), f.head);
  assert.equal(fs.readFileSync(path.join(f.repo, 'changes/t1.md'), 'utf8'), local);
  assert.equal(git(f.repo, ['show', 'HEAD:CHANGELOG.md']), changelogBase);
});

test('generatedPaths: a conflict confined to a generated file is dropped, not refused', async (t) => {
  const generatedBase = 'export type A = 1;\n';
  const f = setup(t, { 'src.txt': 'src changed\n', 'types/api.d.ts': 'export type A = "leaf";\n' }, { 'types/api.d.ts': generatedBase });
  // HEAD moves past the patch base with a conflicting change to the same generated line.
  fs.writeFileSync(path.join(f.repo, 'types/api.d.ts'), 'export type A = "head";\n');
  git(f.repo, ['commit', '-qam', 'regenerate types']);
  const head = git(f.repo, ['rev-parse', 'HEAD']).trim();
  // Without the policy the same patch conflicts.
  await assert.rejects(run(f), { code: 'integration_conflict' });
  const out = await run(f, { integration: integration({ generatedPaths: ['types'] }) });
  assert.equal(out.ok, true);
  assert.equal(git(f.repo, ['rev-parse', 'HEAD^']).trim(), head);
  assert.deepEqual(committedFiles(f.repo), ['src.txt']);
  assert.equal(git(f.repo, ['show', 'HEAD:types/api.d.ts']), 'export type A = "head";\n');
  assert.equal(git(f.repo, ['show', 'HEAD:src.txt']), 'src changed\n');
  assert.equal(fs.readFileSync(path.join(f.repo, 'types/api.d.ts'), 'utf8'), 'export type A = "head";\n');
});

test('generatedPaths: a generated path with glob characters is excluded literally', async (t) => {
  const f = setup(t, { 'src.txt': 'src changed\n', 'gen/[id]*.json': '1\n', 'gen/xid.json': '2\n' });
  const out = await run(f, { integration: integration({ generatedPaths: ['gen/[id]*.json'] }) });
  assert.equal(out.ok, true);
  // isGeneratedPath treats `[` literally, so only the bracketed file is generated; its sibling stays.
  assert.deepEqual(committedFiles(f.repo), ['gen/xid.json', 'src.txt']);
});
