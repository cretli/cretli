// Desktop adapters are simulations: these tests check the contract and the
// template, not Windows, macOS or Linux.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createAdapterTemplate } from '../lib/gui-use/adapter-template.js';
import { GUI_LIMITS } from '../lib/gui-use/index.js';
import { describeDesktopConformance } from './fixtures/gui-use/conformance.mjs';
import { createAtspiSimulation, DESKTOP_SIMULATIONS } from './fixtures/gui-use/desktop-sims.mjs';

// The base suite runs over the same simulations in gui-use-contract.test.js.
for (const [name, create] of Object.entries(DESKTOP_SIMULATIONS)) describeDesktopConformance(name, create);

test('linux-atspi on Wayland gives window coordinates, not invented screen ones', () => {
  const adapter = createAtspiSimulation({ displayServer: 'wayland' });
  for (const windowId of ['editor', 'tools']) {
    for (const { bounds } of adapter.read({ windowId }).snapshot.elements) {
      assert.equal(bounds.coordinateSpace, 'window');
      assert.ok(bounds.x >= 0 && bounds.y >= 0);
    }
  }
});

const CAPABILITIES = { read: true, elements: true, click: true, fill: false, bounds: false, relations: true, multiWindow: false };

/** A template over plain nodes; `onNodes` runs while the tree is being read. */
function plain(nodes, onNodes = () => {}) {
  const session = { state: 'ready', generation: 1 };
  const window = { id: 'w', context: 'app', revision: 1 };
  const adapter = createAdapterTemplate({
    platform: 'future-os',
    targetId: 'session',
    capabilities: CAPABILITIES,
    backend: {
      session: () => ({ ...session }),
      windows: () => [{ ...window }],
      nodes: () => { onNodes(session, window); return nodes; },
    },
    toElement: (node) => (node.skip ? null : {
      key: node.key,
      parentKey: node.parentKey,
      element: {
        role: 'button', label: node.label ?? node.key, state: {}, actions: ['click', 'fill'],
        bounds: { x: 0, y: 0, width: 1, height: 1, unit: 'px', coordinateSpace: 'screen' },
      },
    }),
  });
  return adapter;
}

test('the template drops what the capabilities do not declare and reparents skipped nodes', () => {
  const { snapshot, keys } = plain([
    { key: 'root' },
    { key: 'layout', parentKey: 'root', skip: true },
    { key: 'leaf', parentKey: 'root', label: 'x'.repeat(GUI_LIMITS.label + 5) },
  ]).read();
  const [root, leaf] = snapshot.elements;
  assert.equal(leaf.parentId, root.id);
  assert.equal(leaf.label.length, GUI_LIMITS.label);
  assert.deepEqual(leaf.actions, ['click']);
  assert.ok(!('bounds' in leaf));
  assert.deepEqual([...keys.values()], ['root', 'leaf']);
});

test('a skipped parent leaves no dangling link', () => {
  const { snapshot } = plain([{ key: 'gone', skip: true }, { key: 'child', parentKey: 'gone' }]).read();
  assert.ok(!('parentId' in snapshot.elements[0]));
});

test('the template marks an oversized tree as truncated and partial', () => {
  const { snapshot } = plain(Array.from({ length: GUI_LIMITS.elements + 1 }, (_, index) => ({ key: `n${index}` }))).read();
  assert.deepEqual([snapshot.elements.length, snapshot.truncated, snapshot.view.partial], [GUI_LIMITS.elements, true, true]);
});

test('nothing read across an access or content change is returned', () => {
  const nodes = [{ key: 'a' }];
  for (const [change, code] of [
    [(session) => { session.generation += 1; }, 'stale-generation'],
    [(session) => { session.state = 'denied'; }, 'access-denied'],
    [(_session, window) => { window.revision += 1; }, 'stale-view'],
  ]) {
    assert.throws(() => plain(nodes, change).read(), { code });
    assert.throws(() => plain(nodes, change).candidates(), { code });
  }
});

test('the template has no input dispatch and no native or process dependency', () => {
  assert.deepEqual(Object.keys(plain([])).sort(), ['candidates', 'capabilities', 'platform', 'read', 'windows']);
  const source = readFileSync(new URL('../lib/gui-use/adapter-template.js', import.meta.url), 'utf8');
  assert.deepEqual([...source.matchAll(/from '([^']+)'/g)].map((match) => match[1]), ['./errors.js', './contract.js']);
});
