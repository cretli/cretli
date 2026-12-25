/** Consent cards say why an answer was refused, and wait out the desktop lock instead of asking for a retry. */
import './helpers/isolated-data-dir.js';
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { DESKTOP_LOCKED_KEY, answerErrorKey, answerFailureKey } from '../app_front/core/api/answerError.js';
import { lockedBody } from '../lib/desktop/agent-lock.js';

const { DesktopLockController, desktopLockView, publishDesktopAgentState } = await import('../app_front/features/devices/desktopAgentState.js');
const { canOpenConsentDialog } = await import('../app_front/features/chat/widgets/consent/consentWidgetModel.js');
const answers = await import('../app_front/features/chat/widgets/consent/consentAnswerState.js');

it('recognises both refusals of the desktop lock', () => {
  assert.equal(answerErrorKey(lockedBody(), 'general'), DESKTOP_LOCKED_KEY, 'HTTP middleware');
  assert.equal(answerErrorKey({ ok: false, error: 'desktop-agent-active' }, 'general'), DESKTOP_LOCKED_KEY, 'consent route');
});

it('separates a settled request, an ended session and a lost reply from other failures', () => {
  assert.equal(answerErrorKey({ ok: false, error: 'consent-not-found' }, 'general'), 'chatWidgets.consent.answerGone');
  assert.equal(answerErrorKey({ ok: false, error: 'No session', code: 'owner-session-required' }, 'general'), 'chatWidgets.consent.answerSession');
  assert.equal(answerFailureKey(new TypeError('fetch failed'), 'general'), 'chatWidgets.consent.answerUnknown');
  assert.equal(answerFailureKey(new Error(), 'general'), 'general');
  for (const payload of [null, undefined, {}, { ok: false, code: 'desktop-consent-active' }, { ok: false, error: 'persist-failed' }]) {
    assert.equal(answerErrorKey(payload, 'general'), 'general');
  }
});

it('reads the lock state: controlled, handing back, free', () => {
  const consent = { chatId: 'c1', paused: false, ending: false };
  assert.deepEqual(desktopLockView({ active: true, lock: 'active', consent }), { locked: true, releasing: false, chatId: 'c1', canPause: true });
  assert.deepEqual(desktopLockView({ active: true, lock: 'releasing', consent: { ...consent, paused: true } }), { locked: true, releasing: true, chatId: 'c1', canPause: false });
  // A session that only watches, or a paused one, does not block approvals.
  assert.equal(desktopLockView({ active: true, lock: 'inactive', consent }).locked, false);
  // An error reply is not a lock: the server still decides on the answer.
  assert.equal(desktopLockView({ error: 'forbidden' }).locked, false);
});

it('a waiting card follows the lock and drops its refusal when the lock comes off', (t) => {
  t.mock.method(globalThis, 'fetch', () => new Promise(() => {}));
  globalThis.document = /** @type {any} */ ({ hidden: true });
  t.after(() => { delete globalThis.document; });
  let waiting = true;
  let released = 0;
  let updates = 0;
  const host = { isConnected: true, addController() {}, requestUpdate() { updates += 1; } };
  const lock = new DesktopLockController(host, () => waiting, () => { released += 1; });
  lock.hostConnected();
  const active = { active: true, lock: 'active', consent: { chatId: 'c1' } };
  publishDesktopAgentState(active);
  publishDesktopAgentState({ ...active });
  assert.deepEqual([lock.locked, updates, released], [true, 1, 0]);
  publishDesktopAgentState({ active: false, lock: 'inactive', consent: null });
  assert.deepEqual([lock.locked, updates, released], [false, 2, 1]);
  waiting = false;
  lock.hostUpdated();
  publishDesktopAgentState(active);
  assert.equal(lock.locked, false, 'a settled card no longer listens');
  publishDesktopAgentState({ active: false, lock: 'inactive', consent: null });
});

it('copies of one card share the answer in progress', () => {
  const seen = [];
  const stop = answers.onConsentAnswer((id) => seen.push(id));
  answers.setConsentAnswer('r1', { busy: true });
  answers.setConsentAnswer('r1', { busy: false, error: 'x' });
  assert.deepEqual(answers.consentAnswer('r1'), { busy: false, error: 'x', agent: null });
  assert.equal(answers.consentAnswer('r2').busy, false);
  answers.forgetConsentAnswer('r1');
  assert.equal(answers.consentAnswer('r1').error, '');
  stop();
  assert.deepEqual(seen, ['r1', 'r1']);
});

it('opens every live consent in a dialog except the ones that lead to a signature', () => {
  const item = (kind, consent = {}, state = 'live') => ({ type: 'consent', state, props: { kind, consent_id: 'x' }, consent });
  for (const kind of ['play_release', 'port_expose', 'browser_nav', 'device_run', 'terminal_run', 'desktop_agent']) assert.equal(canOpenConsentDialog(item(kind)), true, kind);
  assert.equal(canOpenConsentDialog(item('admin_run')), false);
  assert.equal(canOpenConsentDialog(item('desktop_agent', { locked: true })), false);
  assert.equal(canOpenConsentDialog(item('play_release', {}, 'done')), false);
  assert.equal(canOpenConsentDialog({ type: 'secret_request', state: 'live' }), false);
});
