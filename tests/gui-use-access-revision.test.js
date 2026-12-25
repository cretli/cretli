// Every place that stores a change of access must move the revision that drops
// remembered GUI views. Temp files only.
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createGuiBindingRegistry } from '../lib/android/gui-binding.js';
import { createChromeExtStore } from '../lib/browser/chrome-ext-store.js';
import { accessRevision } from '../lib/gui-use/access-revision.js';
import { closeAllWorkspacesStores, replaceWorkspaceSettings } from '../lib/persist/workspaces-store.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gui-access-revision-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** How far `change` moves the revision. */
function moved(change) {
  const before = accessRevision();
  change();
  return accessRevision() - before;
}

test('pairing and unpairing the extension move the revision; a sign-in does not', (t) => {
  const store = createChromeExtStore({ dir: tempDir(t) });
  const { code } = store.createPairingCode('owner');
  let paired;
  assert.equal(moved(() => { paired = store.redeemPairingCode(code, { extensionId: 'a'.repeat(32) }); }), 1);
  assert.equal(moved(() => store.authenticate(paired.install.installId, paired.token, 'a'.repeat(32))), 0);
  assert.equal(moved(() => store.revokeOwner('owner')), 1);
});

test('a changed workspace membership moves the revision, an unchanged save does not', (t) => {
  const dir = tempDir(t);
  t.after(() => closeAllWorkspacesStores());
  const settings = (label) => ({ workspaces: [{ id: 'cretli:ws:one', kind: 'folders', label }] });
  assert.equal(moved(() => replaceWorkspaceSettings(dir, settings('A'))), 1);
  assert.equal(moved(() => replaceWorkspaceSettings(dir, settings('A'))), 0);
  assert.equal(moved(() => replaceWorkspaceSettings(dir, settings('B'))), 1);
});

test('a binding gets a new number every time it is published', () => {
  const bindings = createGuiBindingRegistry({ maxBindings: 1 });
  const key = { workspace: '/w', chatId: 'c', serial: 's' };
  bindings.publish({ ...key, package: 'a.b' });
  const first = bindings.revision(key);
  bindings.revoke(key);
  assert.equal(bindings.revision(key), 0);
  bindings.publish({ ...key, package: 'a.b' });
  assert.ok(bindings.revision(key) > first);
  bindings.publish({ ...key, chatId: 'other', package: 'a.b' });
  assert.equal(bindings.revision(key), 0, 'an evicted binding leaves no number behind');
});
