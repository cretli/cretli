/**
 * Browser side of the `consent` widget: answer routes per kind, the settled result view, the
 * pending-actions shortcut model, the persisted Settings preferences, and that the chat pane no
 * longer docks the three old consent cards (the Apps panel keeps the operator card).
 */
import './helpers/isolated-data-dir.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const memory = new Map();
globalThis.localStorage = /** @type {any} */ ({
  getItem: (key) => (memory.has(key) ? memory.get(key) : null),
  setItem: (key, value) => memory.set(String(key), String(value)),
  removeItem: (key) => memory.delete(String(key)),
  clear: () => memory.clear(),
  key: (index) => [...memory.keys()][index] ?? null,
  get length() { return memory.size; },
});
const events = [];
globalThis.window = /** @type {any} */ ({ dispatchEvent: (event) => { events.push(event.type); return true; }, localStorage: globalThis.localStorage });

const {
  adminFrameAllowed, consentAnswerRequest, consentWidgetView, pendingActionsView, resolvedWidgetView, resolutionLabelKey,
} = await import('../app_front/features/chat/widgets/consent/consentWidgetModel.js');
const prefs = await import('../app_front/features/chat/chatSettingsPrefs.js');

describe('Cretli Admin frame parent', () => {
  it('allows the inline frame only on the configured origin', () => {
    assert.equal(adminFrameAllowed('', 'https://your-pc:3011'), false, 'nothing configured');
    assert.equal(adminFrameAllowed(undefined, 'https://your-pc:3011'), false);
    assert.equal(adminFrameAllowed('', ''), false);
    assert.equal(adminFrameAllowed('https://your-pc:3011', 'https://127.0.0.1:3011'), false);
    assert.equal(adminFrameAllowed('https://your-pc:3011', 'https://your-pc:3011'), true);
  });
});

describe('consent answer requests', () => {
  it('uses the existing REST route and decisions of each kind', () => {
    assert.deepEqual(consentAnswerRequest('port_expose', 'pe-1', 'chat-1', 'once'),
      { url: '/api/port-exposures/consent/pe-1', body: { chatId: 'chat-1', decision: 'once' } });
    assert.deepEqual(consentAnswerRequest('port_expose', 'pe-1', 'chat-1', 'session'),
      { url: '/api/port-exposures/consent/pe-1', body: { chatId: 'chat-1', decision: 'session' } });
    assert.deepEqual(consentAnswerRequest('port_expose', 'pe-1', 'chat-1', 'allow'),
      { url: '/api/port-exposures/consent/pe-1', body: { chatId: 'chat-1', decision: 'allow' } });
    assert.equal(consentAnswerRequest('port_expose', 'pe-1', 'chat-1', 'forever'), null, 'port_expose rejects unknown decisions');
    assert.equal(consentAnswerRequest('browser_nav', 'nc 1', 'chat-1', 'allow').url, '/api/browser/consent/nc%201');
    assert.deepEqual(consentAnswerRequest('chrome_ext_domain', 'ced-1', 'chat-1', 'allow'), { url: '/api/browser/chrome-ext/domain-consents/ced-1', body: { chatId: 'chat-1', decision: 'allow' } });
    assert.deepEqual(consentAnswerRequest('chrome_ext_domain', 'ced-1', 'chat-1', 'interact'), { url: '/api/browser/chrome-ext/domain-consents/ced-1', body: { chatId: 'chat-1', decision: 'interact' } });
    assert.equal(consentAnswerRequest('chrome_ext_domain', 'ced-1', 'chat-1', 'once'), null);
    assert.equal(consentAnswerRequest('device_run', 'r-1', 'chat-1', 'deny').url, '/api/devices/chat-run-consents/r-1');
    assert.equal(consentAnswerRequest('device_run', 'r-1', '', 'deny'), null);
    assert.deepEqual(consentAnswerRequest('android_test_run', 'a-1', 'chat-1', 'once'), { url: '/api/devices/android/test-consents/a-1', body: { chatId: 'chat-1', decision: 'once' } });
    assert.equal(consentAnswerRequest('android_test_run', 'a-1', 'chat-1', 'allow'), null, 'android_test_run has no permanent grant');
    assert.deepEqual(consentAnswerRequest('android_device_access', 'ad-1', 'chat-1', 'once'), { url: '/api/devices/android/access-consents/ad-1', body: { chatId: 'chat-1', decision: 'once' } });
    assert.deepEqual(consentAnswerRequest('android_device_access', 'ad-1', 'chat-1', 'session'), { url: '/api/devices/android/access-consents/ad-1', body: { chatId: 'chat-1', decision: 'session' } });
    assert.equal(consentAnswerRequest('android_device_access', 'ad-1', 'chat-1', 'allow'), null);
    for (const decision of ['hours8', 'hours24', 'permanent']) {
      assert.deepEqual(consentAnswerRequest('android_device_access', 'ad-1', 'chat-1', decision),
        { url: '/api/devices/android/access-consents/ad-1', body: { chatId: 'chat-1', decision } });
      assert.equal(resolutionLabelKey(decision, 'android_device_access'), decision === 'permanent' ? 'chatWidgets.resolution.allow' : 'chatWidgets.resolution.approve');
    }
    assert.deepEqual(consentAnswerRequest('android_device_remove', 'ar-1', 'chat-1', 'approve'), { url: '/api/devices/android/remove-consents/ar-1', body: { chatId: 'chat-1', decision: 'approve' } });
    assert.deepEqual(consentAnswerRequest('android_device_remove', 'ar-1', 'chat-1', 'deny'), { url: '/api/devices/android/remove-consents/ar-1', body: { chatId: 'chat-1', decision: 'deny' } });
    assert.deepEqual(consentAnswerRequest('android_device_adopt', 'aa-1', 'chat-1', 'approve'), { url: '/api/devices/android/adopt-consents/aa-1', body: { chatId: 'chat-1', decision: 'approve' } });
    assert.equal(resolutionLabelKey('approve', 'android_device_adopt'), 'chatWidgets.resolution.registered');
    for (const decision of ['once', 'session', 'allow']) assert.equal(consentAnswerRequest('android_device_remove', 'ar-1', 'chat-1', decision), null, 'removal accepts approve/deny only');
    assert.deepEqual(consentAnswerRequest('widget_trust', 'wt-1', 'chat-1', 'allow'),
      { url: '/api/chat-widget-security/consent/wt-1', body: { chatId: 'chat-1', decision: 'allow' } });
    assert.equal(consentAnswerRequest('widget_trust', 'wt-1', 'chat-1', 'always'), null);
  });

  it('reads only the reference props and the server presentation', () => {
    const view = consentWidgetView({ props: { kind: 'browser_nav', consent_id: 'nc-1' }, consent: { origin: 'https://example.com' } });
    assert.deepEqual([view.kind, view.consentId, view.missing, [...view.decisions]], ['browser_nav', 'nc-1', false, ['once', 'allow', 'deny']]);
    assert.equal(consentWidgetView({ props: { kind: 'port_expose', consent_id: 'pe-1' } }).missing, true);
  });
});

describe('settled result view', () => {
  it('shows the server resolution only once the instance left live', () => {
    assert.equal(resolvedWidgetView({ state: 'live', resolution: { decision: 'once' } }), null);
    assert.equal(resolvedWidgetView({ state: 'done' }), null, 'no outcome recorded: the old inert card is kept');
    assert.deepEqual(resolvedWidgetView({ state: 'done', resolution: { decision: 'deny', summary: 'port 5173', decidedAt: '2026-11-28T10:00:00.000Z' } }),
      { decision: 'deny', labelKey: 'chatWidgets.resolution.deny', summary: 'port 5173', decidedAt: '2026-11-28T10:00:00.000Z' });
    assert.equal(resolutionLabelKey('timeout'), 'chatWidgets.resolution.timeout');
    assert.equal(resolutionLabelKey('weird'), 'chatWidgets.resolution.other');
    assert.equal(resolutionLabelKey('approve', 'play_release'), 'chatWidgets.resolution.approve');
    assert.equal(resolutionLabelKey('auto', 'play_release'), 'chatWidgets.resolution.auto');
    assert.equal(resolutionLabelKey('completed', 'play_release'), 'chatWidgets.resolution.completed');
    assert.equal(resolutionLabelKey('approve', 'android_device_remove'), 'chatWidgets.resolution.removed');
  });
});

describe('pending actions shortcut', () => {
  const live = { id: 'w1', type: 'consent', state: 'live' };
  it('appears for a live consent card out of view and points at it', () => {
    assert.deepEqual(pendingActionsView([live, { id: 'w2', type: 'todo', state: 'live' }], new Set(), true), { visible: true, count: 1, targetIds: ['w1'] });
  });
  it('hides when the card is in view, after resolution, and when the toggle is off', () => {
    assert.equal(pendingActionsView([live], new Set(['w1']), true).visible, false);
    assert.equal(pendingActionsView([{ ...live, state: 'done' }], new Set(), true).visible, false);
    assert.equal(pendingActionsView([live], new Set(), false).visible, false);
  });
});

describe('chat widget preferences', () => {
  it('persist in localStorage with safe defaults and announce changes', () => {
    memory.clear();
    events.length = 0;
    assert.equal(prefs.getChatWidgetResolvedStyle(), 'compact');
    assert.equal(prefs.getChatWidgetPendingBarEnabled(), true);
    prefs.setChatWidgetResolvedStyle('expanded');
    prefs.setChatWidgetPendingBarEnabled(false);
    assert.equal(memory.get(prefs.CHAT_WIDGET_RESOLVED_STYLE_KEY), 'expanded');
    assert.equal(memory.get(prefs.CHAT_WIDGET_PENDING_BAR_KEY), '0');
    assert.equal(prefs.getChatWidgetResolvedStyle(), 'expanded');
    assert.equal(prefs.getChatWidgetPendingBarEnabled(), false);
    prefs.setChatWidgetResolvedStyle('bogus');
    assert.equal(prefs.getChatWidgetResolvedStyle(), 'compact');
    assert.deepEqual(events, Array(3).fill(prefs.CHAT_WIDGET_PREFS_EVENT));
  });
});

describe('surfaces', () => {
  const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  it('the chat pane mounts the shortcut, not the three docked consent cards', () => {
    const pane = read('app_front/features/chat/views/chatPane.js');
    for (const tag of ['cr-expose-consent', 'cr-browser-consent', 'cr-device-run-consent']) assert.equal(pane.includes(tag), false, tag);
    assert.match(pane, /cr-pending-actions-bar/);
    assert.equal(fs.existsSync(new URL('../app_front/features/browser/browserConsentCard.js', import.meta.url)), false);
    assert.equal(fs.existsSync(new URL('../app_front/features/devices/runConsentCard.js', import.meta.url)), false);
  });
  it('the Apps panel keeps the operator consent card', () => {
    assert.match(read('app_front/features/apps/appsPanel.js'), /<cr-expose-consent operator/);
  });
  it('every new UI string exists in pl and en', async () => {
    const { en } = await import('../app_front/i18n/en.js');
    const { pl } = await import('../app_front/i18n/pl.js');
    for (const lang of [en, pl]) {
      const w = lang.chatWidgets;
      for (const kind of ['port_expose', 'browser_nav', 'chrome_ext_domain', 'chrome_ext_upload', 'device_run', 'android_test_run', 'android_device_access', 'android_device_remove', 'widget_trust']) assert.equal(typeof w.consent.title[kind], 'string');
      for (const key of ['chromeExtDomainText', 'chromeExtDomainHint', 'chromeExtDomainAllow', 'chromeExtDomainAllowHint', 'chromeExtDomainInteract', 'chromeExtDomainInteractHint', 'chromeExtDomainDeny', 'chromeExtDomainDenyHint']) assert.equal(typeof lang.chat[key], 'string');
      for (const key of ['androidTestConsentText', 'androidTestConsentHash', 'androidTestConsentCommands', 'androidTestConsentDevices', 'androidTestConsentPool', 'androidTestConsentUnsandboxed', 'androidTestConsentOnce', 'androidTestConsentDeny']) assert.equal(typeof lang.chat[key], 'string');
      for (const key of ['androidDeviceAccess8h', 'androidDeviceAccess24h', 'androidDeviceAccessPermanent', 'androidDeviceAccessPermanentHint', 'androidDeviceAccessText', 'androidDeviceAccessBusyText', 'androidDeviceAccessHint', 'androidDeviceAccessOnce', 'androidDeviceAccessOnceHint', 'androidDeviceAccessSession', 'androidDeviceAccessSessionHint', 'androidDeviceAccessDeny', 'androidDeviceAccessDenyHint']) assert.equal(typeof lang.chat[key], 'string');
      for (const key of ['once', 'session', 'allow', 'interact', 'deny', 'timeout', 'unavailable', 'other']) assert.equal(typeof w.resolution[key], 'string');
      for (const key of ['portExposeConsentOnce', 'portExposeConsentSession', 'portExposeConsentAlways', 'portExposeConsentDeny']) assert.equal(typeof lang.chat[key], 'string');
      for (const key of ['count', 'go']) assert.equal(typeof w.pending[key], 'string');
      for (const key of ['title', 'resolvedStyle', 'resolvedCompact', 'resolvedExpanded', 'pendingBar', 'hint']) assert.equal(typeof w.settings[key], 'string');
    }
  });
});

it('offers a new Play card only for a timeout and drafts for lost prompts', async () => {
  const { expiredWidgetAction } = await import('../app_front/features/chat/widgets/consent/consentWidgetModel.js');
  const item = { type: 'consent', state: 'expired', props: { kind: 'play_release', consent_id: 'p' }, chatId: 'c', resolution: { decision: 'timeout' } };
  assert.equal(expiredWidgetAction(item), 'draft');
  assert.equal(expiredWidgetAction({ ...item, renewalStatus: 'available' }), 'renew');
  assert.equal(expiredWidgetAction({ ...item, renewalStatus: 'superseded' }), '');
  assert.equal(expiredWidgetAction({ ...item, state: 'live' }), '');
  assert.equal(expiredWidgetAction({ ...item, resolution: { decision: 'unavailable' } }), 'draft');
  assert.equal(expiredWidgetAction({ ...item, props: { kind: 'browser_nav' } }), 'draft');
  assert.equal(expiredWidgetAction({ ...item, type: 'secret_request' }), 'draft');
  for (const decision of ['cancelled', 'approve', 'deny']) {
    assert.equal(expiredWidgetAction({ ...item, resolution: { decision } }), '');
  }
});
