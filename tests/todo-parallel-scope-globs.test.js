import './helpers/isolated-data-dir.js';
/**
 * Leaf scope extraction: no false paths from glob fragments, comma/parenthesis
 * handling in `## Leaf scope`, glob matching, explicit scope wins over prose.
 */
import assert from 'node:assert/strict';
import { listExistingFilePathsInLeafBody } from '../lib/model-pick-leaf-size.js';
import {
  collectTodoLeafScopePaths,
  findFirstLeafScopeCollision,
  leafScopePathsCollide,
  parseExplicitLeafScopePaths,
} from '../lib/todo-parallel-scope.js';

// 1. Inline scanner skips glob fragments and bare extension tokens.
assert.deepEqual(listExistingFilePathsInLeafBody('see tests/x*.test.js and lib/*.js'), []);
assert.deepEqual(listExistingFilePathsInLeafBody('the .test.js suffix'), []);
assert.deepEqual(listExistingFilePathsInLeafBody('edit lib/a.js now'), ['lib/a.js']);
assert.deepEqual(collectTodoLeafScopePaths({ body: 'pattern tests/x*.test.js' }), []);
assert.equal(
  leafScopePathsCollide(
    collectTodoLeafScopePaths({ body: 'uses tests/x*.test.js, edits lib/a.js' }),
    collectTodoLeafScopePaths({ body: 'uses tests/y*.test.js, edits lib/b.js' }),
  ),
  false,
);

// 2. Leaf scope bullets: commas, parenthetical notes, text after first space.
const scope = [
  '## Leaf scope',
  '- lib/a.js (tylko fragment)',
  '- lib/b.js, lib/c.js',
  '- `lib/d.js`, `lib/e.js` (note, with comma)',
  '- lib/f.js tylko funkcja X',
  '- lib/{g,h}.js',
  '',
  '## Notes',
  '- lib/ignored.js',
].join('\n');
assert.deepEqual(parseExplicitLeafScopePaths(scope), [
  'lib/a.js', 'lib/b.js', 'lib/c.js', 'lib/d.js', 'lib/e.js', 'lib/f.js', 'lib/{g,h}.js',
]);

// 3. Globs are matched as globs, not as directories/files.
assert.equal(leafScopePathsCollide(['tests/x*.test.js'], ['tests/xa.test.js']), true);
assert.equal(leafScopePathsCollide(['tests/x*.test.js'], ['tests/ya.test.js']), false);
assert.equal(leafScopePathsCollide(['tests/x*.test.js'], ['lib/a.js']), false);
assert.equal(leafScopePathsCollide(['lib/**'], ['lib/deep/a.js']), true);
assert.equal(leafScopePathsCollide(['lib/*.js'], ['lib/deep/a.js']), false);
assert.equal(leafScopePathsCollide(['lib/*.js'], ['lib']), true);
assert.equal(leafScopePathsCollide(['lib/{g,h}.js'], ['lib/h.js']), true);
assert.equal(leafScopePathsCollide(['lib/{g,h}.js'], ['lib/i.js']), false);
assert.equal(leafScopePathsCollide(['lib/*.js'], ['lib/*.css']), false);
assert.equal(leafScopePathsCollide(['lib/*.js'], ['lib/a*.js']), true);
assert.equal(leafScopePathsCollide(['tests/*.test.js'], ['lib/*.js']), false);

// 4. An explicit scope is not widened by paths mentioned in the description.
const withScope = (own, mention) => ({
  body: `Diagnosis: ${mention} is slow.`,
  plan: { markdown: `## Leaf scope\n- ${own}\n` },
});
assert.deepEqual(collectTodoLeafScopePaths(withScope('lib/a.js', 'lib/shared/x.js')), ['lib/a.js']);
assert.equal(
  leafScopePathsCollide(
    collectTodoLeafScopePaths(withScope('lib/a.js', 'lib/shared/x.js')),
    collectTodoLeafScopePaths(withScope('lib/b.js', 'lib/shared/x.js')),
  ),
  false,
);

console.log('todo-parallel-scope-globs: all passed');

// F1: an explicit but empty `## Leaf scope` must not fall back to prose paths.
assert.deepEqual(collectTodoLeafScopePaths({ body: '## Leaf scope\n\nprose mentions lib/a/b.js here' }), []);
// F2: disjoint brace globs do not collide; overlapping ones do.
assert.equal(leafScopePathsCollide(['lib/{a,b}.js'], ['lib/{c,d}.js']), false);
assert.equal(leafScopePathsCollide(['lib/{a,b}.js'], ['lib/{b,c}.js']), true);
console.log('todo-parallel-scope-globs F1/F2 ok');

// F3: a Leaf scope written as one prose line of backticked paths (no bullets) is read; prose without
// backticks still is not. Unread, such a section looked empty and held every parallel sibling
// with parallel_scope_unknown.
const proseScope = '## Leaf scope\n`app/src/modules/finance/**`, `docs/mcp.md` (generowana tabela).\n\n## Cykl\n`lib/ignored.js`';
assert.deepEqual(parseExplicitLeafScopePaths(proseScope), ['app/src/modules/finance/**', 'docs/mcp.md']);
assert.deepEqual(parseExplicitLeafScopePaths('## Leaf scope\nzmiany w lib/a.js i okolicach'), []);
assert.equal(
  leafScopePathsCollide(
    collectTodoLeafScopePaths({ body: '## Leaf scope\n`app/src/modules/stock/**`, `app/src/modules/meals/**`.' }),
    collectTodoLeafScopePaths({ body: proseScope }),
  ),
  false,
);
console.log('todo-parallel-scope-globs F3 ok');

// F4: a single `*` never crosses `/`, so globs with disjoint segment counts do not collide;
// `**` keeps them overlapping.
assert.equal(leafScopePathsCollide(['site/src/*.js'], ['site/src/playground/**']), false);
assert.equal(leafScopePathsCollide(['site/src/*.js'], ['site/src/**']), true);
assert.equal(leafScopePathsCollide(['site/src/**/*.js'], ['site/src/playground/**']), true);
assert.equal(leafScopePathsCollide(['lib/*/a.js'], ['lib/*.js']), false);
assert.equal(leafScopePathsCollide(['lib/*/a.js'], ['lib/x*/*.js']), true);
console.log('todo-parallel-scope-globs F4 ok');

// F5 (96ae815d): prose bullets inside `## Leaf scope` are not scope entries. A
// label word (`Wykluczone:`) and a plain word without `/`, `.` or a glob char
// (`Dedykowane`, `manifest`) used to become paths that made siblings collide.
const proseBullets = [
  '## Leaf scope',
  '- Dedykowane testy keyboard/render uiTable',
  '- Wykluczone: CHANGELOG, manifest',
  '- css/elements/uiTable.scss (lub najwęższy importowany stylesheet uiTable)',
  '- typecheck:baseline',
  '- `Makefile`',
  '- lib/*.js',
].join('\n');
assert.deepEqual(parseExplicitLeafScopePaths(proseBullets), [
  'css/elements/uitable.scss', 'typecheck:baseline', 'makefile', 'lib/*.js',
]);
const siblingA = '## Leaf scope\n- Dedykowane testy A\n- Wykluczone: CHANGELOG, manifest\n- lib/a.js\n';
const siblingB = '## Leaf scope\n- Dedykowane testy B\n- Wykluczone: CHANGELOG, manifest\n- lib/b.js\n';
assert.equal(
  leafScopePathsCollide(collectTodoLeafScopePaths({ body: siblingA }), collectTodoLeafScopePaths({ body: siblingB })),
  false,
);
// A section of only prose bullets declares nothing (unknown scope), as before for prose lines.
assert.deepEqual(parseExplicitLeafScopePaths('## Leaf scope\n- Dedykowane testy\n'), []);
console.log('todo-parallel-scope-globs F5 ok');

// F6: the first colliding pair of entries is reported for explanations.
assert.deepEqual(findFirstLeafScopeCollision(['lib/a.js', 'lib/x/**'], ['docs/b.md', 'lib/x/y.js']), {
  left: 'lib/x/**', right: 'lib/x/y.js',
});
assert.equal(findFirstLeafScopeCollision(['lib/a.js'], ['lib/b.js']), null);
assert.equal(findFirstLeafScopeCollision([], ['lib/b.js']), null);
console.log('todo-parallel-scope-globs F6 ok');

// F7: an exclusion note carves files out of the entry it follows, so a sibling
// that owns exactly those files no longer collides.
const formsScope = [
  '## Leaf scope',
  '- js/acme/uiSelect/** (bez uiSelectTreeLit.js)',
  '- `js/acme/uiTable2/**` (except treeRows.js, cells/tree.js)',
  '- site/src/*.js (poza playground/)',
  '- lib/a.js (tylko fragment)',
].join('\n');
assert.deepEqual(parseExplicitLeafScopePaths(formsScope), [
  'js/acme/uiselect/**!js/acme/uiselect/uiselecttreelit.js',
  'js/acme/uitable2/**!js/acme/uitable2/treerows.js!js/acme/uitable2/cells/tree.js',
  'site/src/*.js!site/src/playground',
  'lib/a.js',
]);
const treeScope = '## Leaf scope\n- js/acme/uiSelect/uiSelectTreeLit.js\n- js/acme/uiTable2/treeRows.js\n';
const formsPaths = collectTodoLeafScopePaths({ body: formsScope });
const treePaths = collectTodoLeafScopePaths({ body: treeScope });
assert.equal(leafScopePathsCollide(formsPaths, treePaths), false);
assert.equal(findFirstLeafScopeCollision(formsPaths, treePaths), null);
// Files that were not carved out still collide.
assert.equal(leafScopePathsCollide(formsPaths, ['js/acme/uiselect/uiselect.js']), true);
assert.equal(leafScopePathsCollide(['js/acme/uiselect/uiselect.js'], formsPaths), true);
// A directory exclusion covers files and globs below it.
assert.equal(leafScopePathsCollide(['lib/**!lib/x'], ['lib/x/a.js']), false);
assert.equal(leafScopePathsCollide(['lib/**!lib/x/**'], ['lib/x/*.js']), false);
assert.equal(leafScopePathsCollide(['lib/**!lib/x/**'], ['lib/y/*.js']), true);
// Both sides carving each other out.
assert.equal(leafScopePathsCollide(['lib/**!lib/b.js'], ['lib/b.js']), false);
// A plain note in parentheses is still just a note.
assert.deepEqual(parseExplicitLeafScopePaths('## Leaf scope\n- lib/x/** (not tests)\n'), ['lib/x/**']);
console.log('todo-parallel-scope-globs F7 ok');
