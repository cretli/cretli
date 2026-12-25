import assert from 'node:assert/strict';
import test from 'node:test';
import { runRichViewScenario } from './helpers/rich-view-chromium.js';

test('Android connect card scopes to its chat, reads only on mount and adds a device to the pool on click', async () => {
  const { result, pageErrors } = await runRichViewScenario(async () => {
    const calls = [];
    let fail = true, stale = false, rows = [];
    window.fetch = async (url, opts = {}) => {
      calls.push([opts.method || 'GET', String(url), opts.body ? JSON.parse(opts.body) : null]);
      if (opts.method === 'PATCH' && stale) return Response.json({ ok: false, error: 'projects-changed' }, { status: 409 });
      if (opts.method === 'PATCH') return Response.json({ ok: true, device: { id: 'dev-1', name: 'Tablet', testPool: true, projects: JSON.parse(opts.body).projects === 'all' ? [] : JSON.parse(opts.body).projects?.length === 1 ? ['/path/to/second'] : ['/path/to/project'] } });
      if (String(url).includes('/api/workspaces')) return Response.json({ workspaces: [{ name: 'Second', workspaceFolder: '/path/to/second' }] });
      if (fail) return Response.json({ ok: false, error: 'forbidden' }, { status: 403 });
      return Response.json({ ok: true, workspace: '/path/to/project', devices: rows });
    };
    const { mountAndroidDevicesEmbed } = await import('/app_front/features/devices/androidDevicesEmbed.js');
    // Waits for the state each step needs: a fixed pause is too short on a slow machine.
    const until = async (ready) => {
      for (const end = Date.now() + 15000; !ready();) {
        if (Date.now() > end) throw new Error(`Timed out waiting for ${ready}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
    };
    const patches = () => calls.filter(([method]) => method === 'PATCH');
    const root = document.body.appendChild(document.createElement('div'));
    const dispose = mountAndroidDevicesEmbed(root, { chatId: 'chat 1' });
    await until(() => root.querySelector('[data-android-embed-retry]'));
    const failed = Boolean(root.querySelector('cr-alert')) && !root.querySelector('cr-android-pairing-wizard');
    fail = false;
    root.querySelector('[data-android-embed-retry]').click();
    await until(() => root.querySelector('cr-android-pairing-wizard'));
    const wizard = root.querySelector('cr-android-pairing-wizard');
    const mounted = { workspace: wizard.workspace, noUsb: Boolean(root.querySelector('[data-android-embed-no-usb]')), methods: calls.map(([method]) => method), url: calls[0][1] };
    wizard.dispatchEvent(new CustomEvent('cr-android-paired', { detail: { device: { id: 'dev-1', name: 'Tablet' } } }));
    await until(() => root.querySelector('[data-android-embed-pool]'));
    root.querySelector('[data-android-embed-pool]').click();
    await until(() => !root.querySelector('[data-android-embed-pool]') && root.querySelector('cr-android-device-projects details'));
    const pooled = !root.querySelector('[data-android-embed-pool]') && Boolean(root.querySelector('[data-android-embed-device="dev-1"]'));
    const patch = calls.at(-1);
    const picker = root.querySelector('cr-android-device-projects');
    picker.querySelector('details').open = true;
    await until(() => picker.querySelector('[data-android-project="/path/to/second"]'));
    const boxes = [...picker.querySelectorAll('[data-android-project]')].map((box) => [box.dataset.androidProject, box.checked, box.disabled]);
    picker.querySelector('[data-android-project="/path/to/second"]').click();
    await until(() => patches().length === 2);
    const added = calls.at(-1)[2];
    // Changed elsewhere: the card shows the current list and says why nothing was saved.
    stale = true; rows = [{ device: { id: 'dev-1', name: 'Tablet', testPool: true, projects: ['/path/to/project', '/path/to/third'] } }];
    const box = () => picker.querySelector('[data-android-project="/path/to/second"]');
    box().click();
    await until(() => root.querySelector('cr-alert')?.textContent.includes('projects-changed') && !box().checked);
    const refreshed = { sent: calls.filter(([method]) => method === 'PATCH').at(-1)[2].projects, ticked: box().checked, projects: root.querySelector('cr-android-device-projects').projects, error: root.querySelector('cr-alert')?.textContent || '' };
    stale = false;
    picker.querySelector('[data-android-projects-all]').click();
    await until(() => patches().length === 4 && !picker.querySelector('[data-android-project]'));
    const toAll = calls.at(-1)[2], left = picker.querySelectorAll('[data-android-project]').length;
    // Leaving this project ends the actions of the card.
    picker.dispatchEvent(new CustomEvent('cr-android-projects-change', { detail: { projects: ['/path/to/second'] } }));
    await until(() => root.querySelector('[data-android-embed-left]'));
    const leftHere = Boolean(root.querySelector('[data-android-embed-left]')) && !root.querySelector('cr-android-device-projects');
    dispose();
    // A device registered earlier is listed right away.
    rows = [{ serial: 'usb-1' }, { device: { id: 'dev-2', name: 'Phone', testPool: true, projects: ['/path/to/project'] } }, { device: { id: 'dev-3', name: 'Pad', testPool: true, projects: [] } }];
    const disposeAgain = mountAndroidDevicesEmbed(root, { chatId: 'chat 1' });
    await until(() => root.querySelector('[data-android-embed-device="dev-2"] [data-android-projects-all]'));
    const listed = [...root.querySelectorAll('[data-android-embed-device]')].map((el) => el.dataset.androidEmbedDevice);
    root.querySelector('[data-android-embed-device="dev-2"] [data-android-projects-all]').click();
    await until(() => patches().at(-1)[1].includes('/fleet/dev-2?'));
    const listedPatch = calls.filter(([method]) => method === 'PATCH').at(-1)[1];
    const stillListed = root.querySelectorAll('[data-android-embed-device]').length;
    disposeAgain();
    return { listed, listedPatch, stillListed, failed, mounted, pooled, patch, boxes, added, toAll, left, leftHere, refreshed, empty: root.children.length };
  });
  assert.deepEqual(pageErrors, []);
  assert.equal(result.failed, true);
  assert.deepEqual(result.mounted.methods, ['GET', 'GET']);
  assert.match(result.mounted.url, /\/fleet\?chatId=chat%201$/);
  assert.equal(result.mounted.workspace, '/path/to/project');
  assert.equal(result.mounted.noUsb, true);
  assert.equal(result.pooled, true);
  assert.deepEqual(result.patch, ['PATCH', '/api/devices/android/fleet/dev-1?workspaceFolder=%2Fpath%2Fto%2Fproject', { testPool: true }]);
  // The only project cannot be unticked; the picker sends the whole choice.
  assert.deepEqual(result.boxes, [['/path/to/project', true, true], ['/path/to/second', false, false]]);
  assert.deepEqual(result.added, { projects: ['/path/to/project', '/path/to/second'], expectedProjects: ['/path/to/project'] });
  assert.deepEqual(result.toAll, { projects: 'all', expectedProjects: ['/path/to/project', '/path/to/third'] });
  assert.deepEqual(result.refreshed.sent, ['/path/to/project', '/path/to/second']);
  assert.equal(result.refreshed.ticked, false, 'the refused project is not shown as chosen');
  assert.deepEqual(result.refreshed.projects, ['/path/to/project', '/path/to/third']);
  assert.match(result.refreshed.error, /projects-changed/);
  assert.equal(result.left, 0);
  assert.equal(result.leftHere, true);
  assert.equal(result.empty, 0);
  assert.deepEqual(result.listed, ['dev-2', 'dev-3']);
  assert.match(result.listedPatch, /\/fleet\/dev-2\?/);
  assert.equal(result.stillListed, 2);
});
