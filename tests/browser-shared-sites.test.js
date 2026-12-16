import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createChromeExtStore, INSTANCE_OWNER_ID } from '../lib/browser/chrome-ext-store.js';
import { BrowserSessionManager } from '../lib/browser/session-manager.js';
import { createNavigationConsentRegistry } from '../lib/browser/navigation-consent.js';
import { isSharedSite, sharedSiteHost } from '../lib/browser/shared-sites.js';
import { consentWidgetView } from '../app_front/features/chat/widgets/consent/consentWidgetModel.js';

const origin = 'https://shop.example.com';
const host = 'shop.example.com';

test('shared grants apply live to exact HTTPS sites in opted-in projects only', async () => {
  const store = createChromeExtStore();
  const manager = new BrowserSessionManager({
    resolvePolicy: (key) => ({ allowCretliChromeExtension: key === 'enabled', allowedOrigins: [] }),
    isSharedSite: (site) => isSharedSite(site, store),
    lookup: async () => [{ address: '93.184.216.34' }],
  });
  const check = async (url, workspaceKey = 'enabled') =>
    (await manager.evaluateRequestPolicy({ workspaceKey, dnsPins: new Map() }, url)).allowed;
  assert.equal(await check(origin), false);
  store.approveDomain(INSTANCE_OWNER_ID, host);
  assert.equal(await check(origin + '/path'), true);
  assert.equal(await check(origin, 'disabled'), false);
  for (const other of ['http://' + host, origin + ':8443', 'https://sub.' + host, 'https://127.0.0.1', 'https://a.localhost']) {
    assert.equal(await check(other), false);
  }
  store.removeDomain(INSTANCE_OWNER_ID, host);
  assert.equal(await check(origin), false);
});

test('the widget and registry both enforce sharing eligibility and recheck project consent', async () => {
  let enabled = true;
  const registry = createNavigationConsentRegistry({ canShare: () => enabled });
  const answer = registry.request({ chatId: 'a', workspaceKey: 'project', origin });
  const [prompt] = registry.list('a');
  const view = consentWidgetView({ props: { kind: 'browser_nav' }, consent: prompt });
  assert.ok(view.decisions.includes('shared'));
  const hosts = [];
  const scope = { chatId: 'a', approveShared: (name) => hosts.push(name) };
  enabled = false;
  assert.equal(registry.resolve(prompt.id, 'shared', scope).ok, false);
  enabled = true;
  assert.equal(registry.resolve(prompt.id, 'shared', scope).ok, true);
  assert.deepEqual(hosts, [host]);
  assert.equal(await answer, 'allow');
  assert.equal(sharedSiteHost(origin + ':8443'), '');
  const other = registry.request({ chatId: 'b', workspaceKey: 'project', origin });
  registry.settleShared(host);
  assert.equal(await other, 'allow');
});
