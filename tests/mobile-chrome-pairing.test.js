import test from 'node:test';
import assert from 'node:assert/strict';
import { setSharedSpaNavigation } from '../app_front/app/appShell/spaNavigationBridge.js';
import { openChromePairingSettings, confirmChromePairing } from '../app_front/core/mobileChromePairing.js';

for (const ready of [false, true]) {
  test('Chrome QR opens extension settings on ' + (ready ? 'resume' : 'cold start'), async t => {
    const events = [];
    const win = new EventTarget();
    win.__crAppBootReady = ready;
    win.requestAnimationFrame = cb => cb();
    win.document = { querySelector(selector) {
      assert.match(selector, /#settings-panel.active.*workspace-browser/);
      return selector.endsWith('.chrome-ext-settings-root')
        ? { scrollIntoView: () => events.push('scroll') }
        : { getAttribute: () => 'all' };
    } };
    setSharedSpaNavigation({ navigate: async (route, options) => {
      assert.deepEqual(route, { panel: 'settings', settingsTab: 'workspace-browser' });
      assert.equal(options.explicit, true);
      events.push('settings');
    } });
    t.after(() => setSharedSpaNavigation(null));
    const opened = openChromePairingSettings(win);
    if (!ready) {
      assert.deepEqual(events, []);
      win.dispatchEvent(new Event('cr-app-boot-ready'));
    }
    assert.equal(await opened, true);
    assert.deepEqual(events, ['settings', 'scroll']);
  });
}

test('invalid Chrome ticket does not access the window or navigate', async () => {
  await confirmChromePairing('invalid');
});
