import './helpers/isolated-data-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateAppsDocument, loadAppsFile, saveAppsFile } from '../lib/apps/schema.js';

/** @param {Record<string, any>} [extra] */
function app(extra = {}) {
  return {
    id: 'calc',
    name: 'Cost calculator',
    start: { command: 'node', args: ['server.js'] },
    ports: [{ port: 5173, role: 'http' }, { port: 5432, role: 'db' }],
    ...extra,
  };
}

test('a valid widget is kept with its fields and a default path', () => {
  const full = validateAppsDocument({ apps: [app({ widget: { port: 5173, path: '/widget', title: ' Cost calculator ', height: 420, permissions: { tools: ['calc_run', 'calc_run'] } } })] });
  assert.equal(full.ok, true, JSON.stringify(full.errors));
  assert.deepEqual(full.apps?.[0].widget, { port: 5173, path: '/widget', title: 'Cost calculator', height: 420, permissions: { tools: ['calc_run'] } });

  const minimal = validateAppsDocument({ apps: [app({ widget: { port: 5173 } })] });
  assert.equal(minimal.ok, true);
  assert.deepEqual(minimal.apps?.[0].widget, { port: 5173, path: '/' });
});

test('a widget port outside the app or without role http is a validation error', () => {
  const foreign = validateAppsDocument({ apps: [app({ widget: { port: 8080 } })] });
  assert.equal(foreign.ok, false);
  assert.match(String(foreign.errors), /widget\.port 8080 is not one of this app's ports/);

  const notHttp = validateAppsDocument({ apps: [app({ widget: { port: 5432 } })] });
  assert.equal(notHttp.ok, false);
  assert.match(String(notHttp.errors), /widget\.port 5432 must have role "http"/);

  // A port without a role defaults to "other", which is not http either.
  const defaultRole = validateAppsDocument({ apps: [app({ ports: [{ port: 5173 }], widget: { port: 5173 } })] });
  assert.equal(defaultRole.ok, false);
});

test('a non-http widget and malformed fields are refused', () => {
  const cases = [
    [{ port: 5173, path: 'widget' }, /widget\.path/],
    [{ port: 5173, path: '//evil.example/x' }, /widget\.path/],
    [{ port: 5173, path: '/a/../b' }, /widget\.path/],
    [{ port: 5173, path: '/a\\b' }, /widget\.path/],
    [{ port: 5173, path: 'http://127.0.0.1:5173/' }, /widget\.path/],
    [{ port: 5173, height: 10 }, /widget\.height/],
    [{ port: 5173, height: 'tall' }, /widget\.height/],
    [{ port: 5173, title: '' }, /widget\.title/],
    [{ port: 5173, permissions: { tools: [1] } }, /widget\.permissions/],
    [{ port: 5173, permissions: { camera: true } }, /widget\.permissions/],
    [{ port: 5173, url: 'http://evil.example' }, /unknown fields: url/],
    [{ port: '5173' }, /widget\.port must be an integer/],
    ['http://127.0.0.1:5173', /widget must be an object/],
  ];
  for (const [widget, re] of cases) {
    const result = validateAppsDocument({ apps: [app({ widget })] });
    assert.equal(result.ok, false, `expected refusal for ${JSON.stringify(widget)}`);
    assert.match(String(result.errors), /** @type {RegExp} */ (re));
  }
});

test('a file without widget is loaded and saved unchanged', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apps-widget-schema-'));
  try {
    const doc = { version: 1, apps: [{ id: 'web', name: 'Web', start: { command: 'node' }, ports: [{ port: 3000, bind: '127.0.0.1', role: 'http' }], exposure: 'local' }] };
    fs.mkdirSync(path.join(dir, '.cretli'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.cretli', 'apps.json'), JSON.stringify(doc));
    const loaded = loadAppsFile(dir);
    assert.equal(loaded.ok, true);
    assert.deepEqual(loaded.apps, doc.apps);
    assert.equal('widget' in /** @type {any} */ (loaded.apps)[0], false);
    const saved = saveAppsFile(dir, loaded.apps);
    assert.equal(saved.ok, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '.cretli', 'apps.json'), 'utf8')), doc);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a saved widget round-trips through the file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apps-widget-schema-'));
  try {
    const saved = saveAppsFile(dir, [app({ widget: { port: 5173, path: '/widget?embed=1', height: 300 } })]);
    assert.equal(saved.ok, true, JSON.stringify(saved.errors));
    const loaded = loadAppsFile(dir);
    assert.deepEqual(loaded.apps?.[0].widget, { port: 5173, path: '/widget?embed=1', height: 300 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
