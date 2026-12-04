import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ANTIGRAVITY_MODELS_CACHE_TTL_MS,
  getAntigravityModelsCached,
  resetAntigravityModelsCacheForTests,
} from '../harnesses/antigravity/antigravity-config.js';

test('antigravity model list: one CLI run for concurrent pickers, cached, stale served while refreshing', async () => {
  resetAntigravityModelsCacheForTests();
  let runs = 0;
  let clock = 1_000_000;
  const now = () => clock;
  const list = async () => { runs += 1; await new Promise((r) => setTimeout(r, 5)); return { models: [{ id: `m${runs}`, name: 'M' }], catalog: [], modelsSource: 'cli' }; };
  const [a, b] = await Promise.all([getAntigravityModelsCached({ list, now }), getAntigravityModelsCached({ list, now })]);
  assert.equal(runs, 1, 'concurrent callers share one CLI run');
  assert.deepEqual(a, b);
  assert.equal((await getAntigravityModelsCached({ list, now })).models[0].id, 'm1');
  assert.equal(runs, 1, 'a fresh cache does not run the CLI');
  clock += ANTIGRAVITY_MODELS_CACHE_TTL_MS + 1;
  const stale = await getAntigravityModelsCached({ list, now });
  assert.equal(stale.models[0].id, 'm1', 'a stale list is answered at once');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(runs, 2, 'and refreshed in the background');
  assert.equal((await getAntigravityModelsCached({ list, now })).models[0].id, 'm2');
  resetAntigravityModelsCacheForTests();
});
