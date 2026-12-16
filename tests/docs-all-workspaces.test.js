import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDocsApi } from '../app_front/core/api/docs.js';
import {
  docsNoteParentDir,
  docsScopeForEntry,
  filterDocsByHiddenWorkspaces,
  groupDocsByWorkspace,
} from '../app_front/features/docs/docsWorkspaceGroups.js';
import { loadSettings, saveSettings } from '../lib/persist/settings.js';
import { registerDocsRoutes } from '../lib/routes/docs-routes.js';

test('createDocsApi allTree and allSearch call /api/docs with scope=all', async () => {
  const calls = [];
  const fakeReq = async (url) => {
    calls.push(url);
    return { ok: true, status: 200, json: async () => ({ ok: true, scope: 'all', items: [] }) };
  };
  const api = createDocsApi({}, fakeReq);
  await api.allTree();
  await api.allSearch('architecture');
  assert.equal(calls[0], '/api/docs/tree?scope=all');
  assert.equal(calls[1], '/api/docs/search?scope=all&q=architecture');
});

test('docsScopeForEntry and docsNoteParentDir extract workspace scope and parent folder', () => {
  assert.deepEqual(
    docsScopeForEntry({ workspaceFolder: '/ws/a', workspaceFile: '/ws/a.code-workspace', workspaceId: 'id-a' }),
    { workspaceFolder: '/ws/a', workspaceFile: '/ws/a.code-workspace' },
  );
  assert.equal(docsNoteParentDir('README.md'), '');
  assert.equal(docsNoteParentDir('guides/setup/intro.md'), 'guides/setup');
});

test('filterDocsByHiddenWorkspaces and groupDocsByWorkspace mirror sidebar behavior', () => {
  const workspaces = [
    { id: 'ws-a', sidebarKey: '/ws/a.code-workspace', workspaceFile: '/ws/a.code-workspace', workspaceDir: '/ws/a', name: 'Alpha', color: 'blue' },
    { id: 'ws-b', sidebarKey: '/ws/b.code-workspace', workspaceFile: '/ws/b.code-workspace', workspaceDir: '/ws/b', name: 'Beta', icon: '📘' },
  ];
  const items = [
    { path: 'a.md', title: 'Alpha Note', workspaceFolder: '/ws/a', workspaceFile: '/ws/a.code-workspace', workspaceId: 'ws-a' },
    { path: 'b.md', title: 'Beta Note', workspaceFolder: '/ws/b', workspaceFile: '/ws/b.code-workspace', workspaceId: 'ws-b' },
  ];
  const filtered = filterDocsByHiddenWorkspaces(items, {
    searching: false,
    hiddenKeys: new Set(['/ws/a.code-workspace']),
    workspaces,
    getPreferredFolder: () => '',
  });
  assert.deepEqual(filtered.map((n) => n.path), ['b.md']);

  const groups = groupDocsByWorkspace(items, {
    workspaces,
    getPreferredFolder: () => '',
    activeWorkspaceFile: '/ws/b.code-workspace',
    activeWorkspaceFolder: '/ws/b',
    pinActiveOnTop: true,
    order: [],
    locale: 'en',
  });
  assert.equal(groups.length, 2);
  assert.equal(groups[0].name, 'Beta');
  assert.equal(groups[0].isActive, true);
  assert.equal(groups[1].name, 'Alpha');
});

test('GET /api/docs/tree?scope=all and /search?scope=all aggregate enabled workspaces and reject agents', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-docs-all-'));
  const dataDir = process.env.CRETLI_DATA_DIR;
  const wsA = path.join(tmpDir, 'ws-a');
  const wsB = path.join(tmpDir, 'ws-b');
  const wsNoDocs = path.join(tmpDir, 'ws-nodocs');
  const wsDisabled = path.join(tmpDir, 'ws-disabled');
  fs.mkdirSync(path.join(wsA, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(wsB, 'docs'), { recursive: true });
  fs.mkdirSync(wsNoDocs, { recursive: true });
  fs.mkdirSync(path.join(wsDisabled, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(wsA, 'docs', 'alpha.md'), '# Alpha Guide\nUnique keyword xylophone\n');
  fs.writeFileSync(path.join(wsB, 'docs', 'beta.md'), '# Beta Guide\nShared keyword common\n');
  fs.writeFileSync(path.join(wsDisabled, 'docs', 'hidden.md'), '# Disabled Note\nxylophone\n');

  const previousSettings = loadSettings();
  try {
    const idA = 'cretli:ws:docs-all-a';
    const idB = 'cretli:ws:docs-all-b';
    const idNoDocs = 'cretli:ws:docs-all-nodocs';
    const idDisabled = 'cretli:ws:docs-all-disabled';
    saveSettings({
      ...previousSettings,
      workspaces: [
        { id: idA, kind: 'folders', label: 'WS A' },
        { id: idB, kind: 'folders', label: 'WS B' },
        { id: idNoDocs, kind: 'folders', label: 'WS NoDocs' },
        { id: idDisabled, kind: 'folders', label: 'WS Disabled' },
      ],
      workspaceSidebarConfig: {
        [idA]: { enabled: true, folder: wsA },
        [idB]: { enabled: true, folder: wsB },
        [idNoDocs]: { enabled: true, folder: wsNoDocs },
        [idDisabled]: { enabled: false, folder: wsDisabled },
      },
    });

    const routes = new Map();
    const fakeApp = {
      get(route, handler) { routes.set(`GET ${route}`, handler); },
      post(route, handler) { routes.set(`POST ${route}`, handler); },
      put(route, handler) { routes.set(`PUT ${route}`, handler); },
      delete(route, handler) { routes.set(`DELETE ${route}`, handler); },
    };
    registerDocsRoutes(fakeApp, { dataDir });

    const callRoute = async (route, req) => {
      let statusCode = 200;
      let body = null;
      await routes.get(route)(req, {
        status(code) { statusCode = code; return this; },
        json(payload) { body = payload; return payload; },
      });
      return { statusCode, body };
    };

    const treeRes = await callRoute('GET /api/docs/tree', { query: { scope: 'all' } });
    assert.equal(treeRes.statusCode, 200);
    assert.equal(treeRes.body.ok, true);
    assert.equal(treeRes.body.scope, 'all');
    assert.deepEqual(treeRes.body.items.map((n) => n.path).sort(), ['alpha.md', 'beta.md']);
    assert.equal(treeRes.body.items.find((n) => n.path === 'alpha.md').workspaceId, idA);

    const searchRes = await callRoute('GET /api/docs/search', { query: { scope: 'all', q: 'xylophone' } });
    assert.equal(searchRes.statusCode, 200);
    assert.deepEqual(searchRes.body.items.map((n) => n.path), ['alpha.md']);

    const agentRes = await callRoute('GET /api/docs/tree', {
      query: { scope: 'all' },
      mcpIntegration: { workspaceId: idA, workspaceFolder: wsA },
    });
    assert.equal(agentRes.statusCode, 403);
    assert.equal(agentRes.body.code, 'docs-human-required');
  } finally {
    saveSettings(previousSettings);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
