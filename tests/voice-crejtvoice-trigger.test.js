import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  attachCrejtVoiceMic,
  buildCrejtVoiceUrl,
  isAndroidBrowser,
} from '../app_front/features/voice/crejtVoiceTrigger.js';

/** Minimal EventTarget-based element with classList and focus. */
function fakeElement() {
  const el = new EventTarget();
  const classes = new Set();
  const attributes = new Map();
  return Object.assign(el, {
    title: '',
    setAttribute: (name, value) => attributes.set(name, String(value)),
    getAttribute: (name) => (attributes.has(name) ? attributes.get(name) : null),
    readOnly: false,
    focused: false,
    focus() { this.focused = true; },
    classList: {
      toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)),
      contains: (name) => classes.has(name),
    },
  });
}

function click(el) {
  const event = new Event('click', { cancelable: true });
  el.dispatchEvent(event);
  return event;
}

test('builds an intent link scoped to the Crejt Voice package', () => {
  assert.equal(
    buildCrejtVoiceUrl(),
    'intent://dictate?action=toggle#Intent;scheme=crejtvoice;package=com.crejt.voice;end',
  );
  assert.match(buildCrejtVoiceUrl('stop'), /action=stop#/);
  assert.match(buildCrejtVoiceUrl('toggle', 1700000000123.7), /action=toggle&t=1700000000123#Intent;/);
});

test('detects Android user agents', () => {
  assert.equal(isAndroidBrowser({ userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) Chrome/140' }), true);
  assert.equal(isAndroidBrowser({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140' }), false);
  assert.equal(isAndroidBrowser(undefined), false);
});

test('when enabled, the tap goes to Crejt Voice and not to the browser dictation', () => {
  const micBtn = fakeElement();
  const input = fakeElement();
  const launches = [];
  let browserHandlerRan = false;
  const mic = attachCrejtVoiceMic({
    micBtn,
    getInputElement: () => input,
    isEnabled: () => true,
    launch: (action, options) => launches.push({ action, focusTarget: options.focusTarget }),
    listeningTitle: () => 'listening',
    idleTitle: () => 'idle',
  });
  micBtn.addEventListener('click', () => { browserHandlerRan = true; });

  const event = click(micBtn);
  assert.equal(browserHandlerRan, false);
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(launches, [{ action: 'toggle', focusTarget: input }]);
  assert.equal(mic.isListening(), true);
  assert.equal(micBtn.classList.contains('listening'), true);
  assert.equal(micBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(micBtn.title, 'listening');

  // The dictated text lands in the field: the button goes back to idle.
  input.dispatchEvent(new Event('input'));
  assert.equal(mic.isListening(), false);
  assert.equal(micBtn.title, 'idle');
});

test('when disabled, the browser dictation keeps the tap', () => {
  const micBtn = fakeElement();
  const launches = [];
  let browserHandlerRan = false;
  attachCrejtVoiceMic({
    micBtn,
    getInputElement: () => fakeElement(),
    isEnabled: () => false,
    launch: (action) => launches.push(action),
  });
  micBtn.addEventListener('click', () => { browserHandlerRan = true; });
  click(micBtn);
  assert.equal(browserHandlerRan, true);
  assert.deepEqual(launches, []);
});

test('a read-only field does not start Crejt Voice', () => {
  const micBtn = fakeElement();
  const input = Object.assign(fakeElement(), { readOnly: true });
  const launches = [];
  attachCrejtVoiceMic({ micBtn, getInputElement: () => input, isEnabled: () => true, launch: (a) => launches.push(a) });
  click(micBtn);
  assert.deepEqual(launches, []);
});

test('device choice wins; the global default applies only on Android', async () => {
  const { resolveCrejtVoiceDictation } = await import('../app_front/features/voice/crejtVoiceTrigger.js');
  assert.equal(resolveCrejtVoiceDictation({ device: 'crejtvoice', global: 'browser', android: false }), true);
  assert.equal(resolveCrejtVoiceDictation({ device: 'browser', global: 'crejtvoice', android: true }), false);
  assert.equal(resolveCrejtVoiceDictation({ device: null, global: 'crejtvoice', android: true }), true);
  assert.equal(resolveCrejtVoiceDictation({ device: null, global: 'crejtvoice', android: false }), false);
  assert.equal(resolveCrejtVoiceDictation({ device: null, global: 'browser', android: true }), false);
});

test('starting Crejt Voice hides the keyboard until the field is tapped', () => {
  const micBtn = fakeElement();
  const attrs = new Map([['inputmode', 'text']]);
  const input = Object.assign(fakeElement(), {
    dataset: {},
    getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
    setAttribute: (name, value) => attrs.set(name, value),
    removeAttribute: (name) => attrs.delete(name),
  });
  attachCrejtVoiceMic({ micBtn, getInputElement: () => input, isEnabled: () => true, launch: () => {} });
  click(micBtn);
  assert.equal(attrs.get('inputmode'), 'none');
  click(micBtn); // stop: still no keyboard
  assert.equal(attrs.get('inputmode'), 'none');
  input.dispatchEvent(new Event('pointerdown'));
  assert.equal(attrs.get('inputmode'), 'text');
});

test('settings PATCH stores the global dictation engine', async () => {
  const { applySettingsPatch } = await import('../lib/routes/settings-routes.js');
  const settings = {};
  assert.deepEqual(await applySettingsPatch({ body: { dictationEngine: 'crejtvoice' } }, settings), { changed: true });
  assert.equal(settings.dictationEngine, 'crejtvoice');
  await applySettingsPatch({ body: { dictationEngine: 'browser' } }, settings);
  assert.equal('dictationEngine' in settings, false);
  assert.deepEqual(await applySettingsPatch({ body: { dictationEngine: 'evil' } }, settings), { changed: false });
});

test('reports the transcript that lands after the stop tap, not typing or a late paste', () => {
  const micBtn = fakeElement();
  const input = Object.assign(fakeElement(), { value: '' });
  let time = 0;
  let dictated = 0;
  attachCrejtVoiceMic({
    micBtn,
    getInputElement: () => input,
    isEnabled: () => true,
    launch: () => {},
    now: () => time,
    onDictated: () => { dictated += 1; },
  });
  const edit = (value) => { input.value = value; input.dispatchEvent(new Event('input')); };
  click(micBtn);
  click(micBtn);
  edit('a');
  assert.equal(dictated, 0, 'one typed character');
  edit('a spoken words');
  assert.equal(dictated, 1);
  edit('a spoken words and a paste');
  assert.equal(dictated, 1, 'the transcript was already delivered');
  click(micBtn);
  time += 11 * 60 * 1000;
  edit('something pasted much later than the tap');
  assert.equal(dictated, 1);
});
