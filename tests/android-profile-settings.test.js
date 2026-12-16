import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunnerFixture, BASE_CONFIG } from './helpers/android-test-fixture.js';
import { effectiveFontScale, applyProfileOrientation } from '../lib/android/profile-settings.js';

const profile = { fontScale: '1.5', orientation: 'landscape', language: 'pl', theme: 'dark' };
const config = { ...BASE_CONFIG, profiles: { large: profile } };
const waitForInstrument = async f => {
  for (let i = 0; i < 200 && !f.calls.some(c => c.args.includes('instrument')); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(f.calls.some(c => c.args.includes('instrument')));
};

test('F1/F2: cancel with retained lease restores every profile setting and deletes originally absent rows', async t => {
  const f = createRunnerFixture({ count: 1, config, instrumentation: () => 'HANG' }); t.after(f.cleanup);
  const state = f.settings.get(f.serials[0]); delete state['system/user_rotation']; delete state['system/accelerometer_rotation'];
  const initial = structuredClone(state);
  const started = await f.runner.start({ workspace: f.workspace, source: 'rest', consentHash: await f.hash(), suite: 'slow', profile: 'large', devices: 'pool' });
  await waitForInstrument(f);
  assert.equal(state['system/font_scale'], '1.5'); assert.equal(state['system/user_rotation'], '1');
  f.runner.stop(started.run.id, f.workspace); const run = await started.done;
  assert.equal(run.devices[0].status, 'cancelled'); assert.deepEqual(state, initial);
  for (const command of ['shell settings delete system font_scale', 'shell settings delete system user_rotation', 'shell settings delete system accelerometer_rotation', "shell cmd locale set-app-locales com.example.app --user current --locales ''", 'shell cmd uimode night auto']) assert.ok(f.calls.some(c => c.args.join(' ') === command), command);
});

test('F1: suite timeout with retained lease restores profile rows', async t => {
  const clock = { t: 1_000_000 };
  const f = createRunnerFixture({ count: 1, clock, config: { ...config, suites: { timed: { type: 'flow', timeoutMs: 1000, steps: [{ action: 'sleep', ms: 600 }, { action: 'sleep', ms: 600 }] } } }, sleep: async ms => { clock.t += ms; } }); t.after(f.cleanup);
  const initial = structuredClone(f.settings.get(f.serials[0]));
  const { run } = await f.grantAndStart({ suite: 'timed', profile: 'large' });
  assert.equal(run.devices[0].reason, 'suite-timeout'); assert.deepEqual(f.settings.get(f.serials[0]), initial);
  assert.ok(!run.devices[0].notes.some(note => note.startsWith('profile-restore-failed')));
});

test('F1: lost allocation forbids all cleanup ADB, including profile restoration', async t => {
  const clock = { t: 1_000_000 }; let fixture, boundary;
  const f = createRunnerFixture({ count: 1, clock, config, leaseTtlMs: 1000, hook: (_serial, args, _state, options) => {
    if (args.includes('instrument')) {
      boundary = fixture.calls.length; clock.t += 5000;
      for (const h of fixture.heartbeats) h.fn();
      return new Promise((_resolve, reject) => {
        const stop = () => reject(Object.assign(new Error('aborted'), { code: 'adb-aborted' }));
        if (options.signal.aborted) stop(); else options.signal.addEventListener('abort', stop, { once: true });
      });
    }
  } }); fixture = f; t.after(f.cleanup);
  const { run } = await f.grantAndStart({ suite: 'slow', profile: 'large' });
  assert.equal(run.devices[0].reason, 'lease-lost'); assert.equal(f.calls.length, boundary, 'no ADB after ownership loss');
  assert.equal(f.settings.get(f.serials[0])['system/font_scale'], '1.5');
});

test('F2: absent font scale uses platform default; unknown/failed reads are not defaults', () => {
  assert.equal(effectiveFontScale('null'), '1'); assert.equal(effectiveFontScale('1.0'), '1');
  for (const value of ['', 'error', 'NaN', '-1', '0']) assert.equal(effectiveFontScale(value), null);
});

for (const landscape of [false, true]) test(`F4: natural ${landscape ? 'landscape' : 'portrait'} device verifies requested orientation and exact raw restoration`, async () => {
  const state = { user_rotation: 'null', accelerometer_rotation: 'null' }, restores = [], calls = [];
  const shell = async (args, options = {}) => {
    calls.push({ args, options });
    if (args[0] === 'wm') return `Physical size: ${landscape ? '2560x1600' : '1080x2400'}`;
    if (args[0] === 'dumpsys') return landscape ? `Viewport INTERNAL: displayId=0, orientation=${state.user_rotation}, logicalFrame=[0,0,2560,1600]` : `SurfaceOrientation: ${state.user_rotation}`;
    if (args[1] === 'get') return state[args[3]];
    state[args[3]] = args[1] === 'delete' ? 'null' : args[4]; return '';
  };
  await applyProfileOrientation(shell, 'landscape', fn => restores.push(fn));
  assert.equal(state.user_rotation, landscape ? '0' : '1');
  await restores[0](); assert.deepEqual(state, { user_rotation: 'null', accelerometer_rotation: 'null' });
  assert.ok(calls.filter(c => c.args[1] === 'delete').every(c => c.options.restore === true));
});

test('F4: unavailable observed orientation fails instead of claiming profile coverage', async () => {
  const restores = [];
  await assert.rejects(applyProfileOrientation(async args => args[0] === 'wm' ? 'Physical size: 1080x2400' : args[1] === 'get' ? 'null' : '', 'landscape', fn => restores.push(fn)), /orientation-change-unverified/);
  assert.equal(restores.length, 1);
});
