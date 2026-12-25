import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

const dir = new URL('../extensions/cretli-chrome/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8'));

test('MV3 manifest: optional host permissions only, no <all_urls>, no downloads, no tabs', () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, '0.2.39');
  assert.ok(manifest.permissions.includes('activeTab'));
  assert.ok(!JSON.stringify(manifest).includes('<all_urls>'));
  assert.equal(manifest.commands['capture-allow'].suggested_key.default, 'Alt+Shift+C');
  assert.deepEqual(manifest.optional_host_permissions, ['https://*/*', 'http://127.0.0.1/*', 'http://localhost/*']);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.content_scripts, undefined);
  assert.ok(!JSON.stringify(manifest).includes('<all_urls>'));
  assert.ok(!manifest.permissions.includes('downloads'));
  assert.ok(!manifest.permissions.includes('tabs'));
  assert.deepEqual([...manifest.permissions].sort(), ['activeTab', 'alarms', 'debugger', 'offscreen', 'scripting', 'storage', 'tabGroups']);
});

test('referenced files exist and the popup carries the kill switch', () => {
  for (const file of [manifest.background.service_worker, manifest.action.default_popup, manifest.options_ui.page,
    'agent-tabs.js', 'content-script.js', 'page-read.js', 'popup.js', 'options.js', 'domains.js', 'messaging.js', 'updates.js', 'blob-hook.js',
    'click-download.js']) {
    assert.ok(existsSync(new URL(file, dir)), file);
  }
  assert.match(readFileSync(new URL('popup.html', dir), 'utf8'), /id="kill"/);
  assert.ok(!/chrome\.downloads/.test(readFileSync(new URL('service-worker.js', dir), 'utf8')));
});

test('blob download capture adds no Chrome permission and never calls the download manager API', () => {
  for (const key of ['permissions', 'optional_permissions']) {
    for (const forbidden of ['downloads', 'downloads.open', 'downloads.shelf', 'downloads.ui', 'webRequestBlocking']) {
      assert.ok(!(manifest[key] || []).includes(forbidden), `${key} must not include ${forbidden}`);
    }
  }
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.js')) continue;
    const source = readFileSync(new URL(file, dir), 'utf8');
    assert.ok(!/chrome\s*\.\s*downloads|\bdownloads\s*\.\s*download\(/.test(source), file);
  }
});

test('webRequest is optional and debugger is declared for the opt-in advanced features', () => {
  assert.deepEqual(manifest.optional_permissions, ['webRequest']);
  assert.ok(!manifest.permissions.includes('webRequest'));
  assert.ok(manifest.permissions.includes('debugger'));
  assert.ok(!manifest.optional_permissions.includes('debugger'));
});
