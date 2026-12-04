import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { CrServerOperationsDialog } from '../app_front/features/servers/operationsDialog.js';

// Exercise the actual component methods with a minimal input/render-root adapter.
test('approval UI waits for a fresh snapshot and clears password before submission and after failure', async () => {
  const dialog = new CrServerOperationsDialog(); const field = { value: '' };
  Object.defineProperty(dialog, 'renderRoot', { value: { querySelector: () => field } });
  const calls = []; const snapshot = { at: '2026-11-29T00:00:00Z', snapshot: { updates: { listsAgeSeconds: 42, packages: [{ name: 'openssl', security: true }] }, ops: { restartUnits: [] } } };
  const operation = { id: 'op', hostId: 'web', verb: 'security-upgrade', arg: '', expiresAt: 'future', requestedBy: 'chat:test', state: 'pending' };
  let complete;
  dialog.request = (url, payload) => {
    calls.push({ url, payload });
    if (url.endsWith('/preview')) return new Promise((resolve) => { complete = resolve; });
    assert.equal(field.value, ''); assert.equal(payload.passphrase, 'test-passphrase'); throw Error('test-error');
  };
  const opening = dialog.openFor('op'); assert.equal(dialog.preview, null); assert.equal(dialog.busy, true);
  await dialog.approve(); assert.equal(calls.length, 1);
  complete({ operation, snapshot, host: 'web', environment: 'prod' }); await opening;
  assert.equal(dialog.preview.snapshot.snapshot.updates.listsAgeSeconds, 42);
  field.value = 'test-passphrase'; await dialog.approve(); assert.equal(field.value, ''); assert.equal(dialog.error, 'test-error');
  assert.ok(!Object.values(dialog).includes('test-passphrase'));
  assert.deepEqual(calls[1].payload, { hostId: 'web', verb: 'security-upgrade', arg: '', expiresAt: 'future', passphrase: 'test-passphrase' });
  field.value = 'another-secret'; dialog.close(); assert.equal(field.value, '');
});

test('notification action opens and reuses the actual approval dialog without losing its id', async () => {
  const { openOperationNotification } = await import('../app_front/features/servers/operationsDialog.js');
  const { serverOpsNotification } = await import('../lib/notifications/server-ops-producer.ts');
  const id = '11111111-1111-4111-8111-111111111111';
  let mounted = null; let previews = 0;
  const ownerDocument = {
    querySelector: () => mounted,
    createElement: () => {
      const dialog = new CrServerOperationsDialog();
      dialog.setAttribute = () => {};
      dialog.request = async (url) => { assert.ok(url.includes(id)); previews++; return { operation: { id, state: 'pending' } }; };
      return dialog;
    },
    body: { append: (element) => { mounted = element; } },
  };
  const notification = serverOpsNotification({ id, state: 'pending', requestedBy: 'chat:test', hostId: 'web', verb: 'security-upgrade' });
  assert.equal(await openOperationNotification(notification.actionUrl, ownerDocument), true);
  assert.equal(mounted.open, true); assert.equal(mounted.preview.operation.id, id);
  const first = mounted;
  assert.equal(await openOperationNotification(notification.actionUrl, ownerDocument), true);
  assert.equal(first, mounted); assert.equal(previews, 2);
  assert.equal(await openOperationNotification('/?serverOperation=invalid', ownerDocument), false);
});
