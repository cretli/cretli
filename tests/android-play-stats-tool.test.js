import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlayMcpTools } from '../lib/mcp/builtin/play-tools.js';

const PACKAGE = 'pl.example.app';
const day = (date, installs) => ({ date, active: 1, installs, uninstalls: null, upgrades: 0 });

function toolWith(stats) {
  return createPlayMcpTools({ installStats: async () => ({ stats, owner: 'owner' }) }).find((tool) => tool.name === 'play_install_stats');
}

test('play_install_stats is read-only and lists every app without a package name', async () => {
  const tool = toolWith({ apps: async (owner) => ({ apps: [{ packageName: PACKAGE, owner }] }) });
  assert.equal(tool.readOnly, true);
  const result = await tool.handler({});
  assert.deepEqual(result.structuredContent.apps, [{ packageName: PACKAGE, owner: 'owner' }]);
});

test('play_install_stats totals the requested days and keeps unknown metrics null', async () => {
  const days = [day('2026-01-01', 5), day('2026-01-02', 2), day('2026-01-03', null)];
  const tool = toolWith({ app: async () => ({ packageName: PACKAGE, overview: { date: '2026-01-03', active: 4, days }, countries: null }) });
  const { overview } = (await tool.handler({ package_name: PACKAGE, days: 2 })).structuredContent;
  assert.equal(overview.from, '2026-01-02');
  assert.equal(overview.installs, 2);
  assert.equal(overview.uninstalls, null);
  assert.equal(overview.upgrades, 0);
  assert.equal(overview.activeDevices, 4);
});

test('play_install_stats explains a missing statistics connection', async () => {
  const tool = toolWith({ apps: async () => { throw Object.assign(new Error('x'), { code: 'reports-not-connected' }); } });
  const result = await tool.handler({});
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.error, 'reports-not-connected');
  assert.match(result.structuredContent.hint, /Install statistics/);
});
