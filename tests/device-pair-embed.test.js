import assert from 'node:assert/strict';
import test from 'node:test';
import { runRichViewScenario } from './helpers/rich-view-chromium.js';

test('phone pairing card mints a code only on click, draws it in a body dialog and wipes it on close and unmount', async () => {
  const { result, pageErrors } = await runRichViewScenario(async () => {
    const payload = `CRETLI:PAIR:1:https://127.0.0.1:3011|${'a'.repeat(64)}|${'B'.repeat(43)}`;
    const calls = [];
    window.fetch = async (url, opts = {}) => {
      calls.push([opts.method || 'GET', String(url)]);
      return Response.json({ ok: true, origin: 'https://127.0.0.1:3011', expiresAt: new Date(Date.now() + 300000).toISOString(), qrPayload: payload });
    };
    const { mountDevicePairEmbed } = await import('/app_front/features/settings/devicePairEmbed.js');
    const { devicePairDialogState } = await import('/app_front/features/settings/devicePairDialog.js');
    const until = async (ready) => {
      for (const end = Date.now() + 15000; !ready();) {
        if (Date.now() > end) throw new Error(`Timed out waiting for ${ready}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    const qr = () => document.querySelector('[data-role="device-pair-qr"] svg');
    const root = document.body.appendChild(document.createElement('div'));
    const dispose = mountDevicePairEmbed(root);
    const button = () => root.querySelector('[data-device-pair-embed-open]');
    await until(button);
    const mounted = { calls: calls.length, dialog: Boolean(document.querySelector('[data-role="device-pair-dialog"]')) };
    button().click();
    await until(qr);
    const opened = { calls: calls.slice(), outsideCard: !root.contains(qr()), textLeak: document.body.textContent.includes('CRETLI:PAIR') };
    document.querySelector('[data-role="device-pair-close"]').click();
    await until(() => !document.querySelector('[data-role="device-pair-dialog"]'));
    const closed = { payload: devicePairDialogState.qrPayload, open: devicePairDialogState.open };
    button().click();
    await until(qr);
    dispose();
    const unmounted = { payload: devicePairDialogState.qrPayload, open: devicePairDialogState.open, dialog: Boolean(document.querySelector('[data-role="device-pair-dialog"]')), left: root.children.length };
    // A dialog opened by the Settings page survives the card.
    const { openDevicePairDialog, closeDevicePairDialog } = await import('/app_front/features/settings/devicePairDialog.js');
    const disposeOther = mountDevicePairEmbed(root);
    await openDevicePairDialog({ onChange: () => {} });
    disposeOther();
    const foreignOpen = devicePairDialogState.open;
    closeDevicePairDialog();
    return { mounted, opened, closed, unmounted, foreignOpen };
  });
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(result.mounted, { calls: 0, dialog: false });
  assert.deepEqual(result.opened, { calls: [['POST', '/api/auth/device-pair']], outsideCard: true, textLeak: false });
  assert.deepEqual(result.closed, { payload: '', open: false });
  assert.deepEqual(result.unmounted, { payload: '', open: false, dialog: false, left: 0 });
  assert.equal(result.foreignOpen, true);
});
