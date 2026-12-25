import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFixtureOracle, parseState } from './fixtures/android-gui-app/oracle.mjs';
import { startFixtureServer } from './fixtures/gui-web/serve.mjs';
import { RECORD_COUNT, seedState } from './fixtures/gui-web/state.mjs';
import { validateTestConfig } from '../lib/android/test-config.js';
import { createDeviceLeaseManager } from '../lib/android/device-lease.js';

const fixture = (path) => readFileSync(new URL(`./fixtures/android-gui-app/${path}`, import.meta.url), 'utf8');

function oracleSetup({ state = seedState('t1'), policy, output } = {}) {
  const leases = createDeviceLeaseManager({ maxTotal: 2 });
  const lease = leases.acquire('emulator-5554', 'mcp:chat-a', { generation: 3 });
  const calls = [];
  const runAdb = async (args) => {
    calls.push(args);
    return { stdout: output ?? (args.includes('broadcast') ? 'Broadcast completed: result=1' : JSON.stringify(state)) };
  };
  const make = (overrides = {}) => createFixtureOracle({
    serial: 'emulator-5554', owner: 'mcp:chat-a', allocationId: lease.allocationId, generation: 3, workspace: '/fictional',
    policy: policy || { check: async () => ({}) }, leases, runAdb, ...overrides,
  });
  return { leases, calls, make };
}

test('the fixture test config is valid and builds only the debug app', () => {
  const config = validateTestConfig(JSON.parse(fixture('.cretli/android-test.json')));
  assert.equal(config.apks.package, 'com.cretli.guifixture');
  assert.equal(config.apks.app, 'app/build/outputs/apk/debug/app-debug.apk');
});

test('both fixtures share the seed data and the reset receiver is shell only', () => {
  const state = seedState('t');
  assert.equal(state.records.length, RECORD_COUNT);
  assert.deepEqual(state.records[37], { id: 'REC-038', text: 'Record 038' });
  const java = fixture('app/src/main/java/com/cretli/guifixture/FixtureState.java');
  assert.match(java, new RegExp(`RECORD_COUNT = ${RECORD_COUNT};`));
  assert.match(java, /"REC-%03d"/);
  assert.match(java, /"Record %03d"/);
  assert.match(fixture('app/src/debug/AndroidManifest.xml'), /android:permission="android.permission.DUMP"/);
  assert.doesNotMatch(fixture('app/src/main/AndroidManifest.xml'), /uses-permission/);
});

// Static checks of the sources; the behaviour on a device is part of the stage 9 smoke.
test('system Back reaches the activity and a restored screen is tied to its trial', () => {
  assert.match(fixture('app/src/main/AndroidManifest.xml'), /android:enableOnBackInvokedCallback="false"/);
  const activity = fixture('app/src/main/java/com/cretli/guifixture/MainActivity.java');
  assert.match(activity, /out\.putString\(KEY_TRIAL, trialId\)/);
  assert.match(activity, /trialId = saved\.getString\(KEY_TRIAL\)/);
  assert.match(activity, /if \(!state\.getString\("trialId"\)\.equals\(trialId\)\) \{[^}]*screen = LIST;/);
});

test('oracle reset and read use fixed argv', async () => {
  const { make, calls } = oracleSetup();
  await make().reset('t1');
  assert.deepEqual(calls[0], ['-s', 'emulator-5554', 'shell', 'am', 'broadcast', '--include-stopped-packages', '-a',
    'com.cretli.guifixture.RESET', '-n', 'com.cretli.guifixture/.ResetReceiver', '--es', 'trialId', 't1']);
  assert.equal((await make().read('t1')).mutationCount, 0);
  assert.deepEqual(calls[1], ['-s', 'emulator-5554', 'exec-out', 'run-as', 'com.cretli.guifixture', 'cat', 'files/gui-state.json']);
  await assert.rejects(make().reset('a b; rm'), { code: 'oracle-invalid-trial' });
  await assert.rejects(make().read('t2'), { code: 'oracle-trial-mismatch' });
});

test('oracle reports the selected ID and every repeated save', async () => {
  const state = { ...seedState('t1'), selectedId: 'REC-007', mutationCount: 2 };
  const read = await oracleSetup({ state }).make().read('t1');
  assert.deepEqual([read.selectedId, read.mutationCount], ['REC-007', 2]);
  assert.throws(() => parseState('{"schemaVersion":1}'), { code: 'oracle-state-invalid' });
  await assert.rejects(oracleSetup({ output: 'Broadcast completed: result=0' }).make().reset('t1'), { code: 'oracle-reset-failed' });
});

test('oracle refuses without the own lease and never touches the device', async () => {
  const { leases, calls, make } = oracleSetup();
  await assert.rejects(make({ allocationId: 'other' }).read('t1'), { code: 'lease-required' });
  await assert.rejects(make({ generation: 4 }).reset('t1'), { code: 'stale-generation' });
  leases.release('emulator-5554', 'mcp:chat-a');
  await assert.rejects(make().read('t1'), { code: 'lease-required' });
  leases.acquire('emulator-5554', 'mcp:chat-b');
  await assert.rejects(make().reset('t1'), { code: 'lease-required' });
  assert.equal(calls.length, 0);
});

test('oracle publishes nothing when access is lost during the read', async () => {
  let checks = 0;
  const { make, calls } = oracleSetup({
    policy: { check: async () => { checks += 1; if (checks > 1) throw Object.assign(new Error('device-in-human-use'), { code: 'device-in-human-use' }); } },
  });
  await assert.rejects(make().read('t1'), { code: 'device-in-human-use' });
  assert.equal(calls.length, 1);
});

test('the web oracle resets per trial and stays outside the page API', async (t) => {
  const server = await startFixtureServer();
  t.after(() => server.close());
  const post = (path, body, headers = {}) => fetch(new URL(path, server.url), { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  server.oracle.reset('web-1');
  await post('api/select', { id: 'REC-007' });
  await post('api/save', { text: 'trial-note-42' });
  const page = await (await fetch(new URL('api/state', server.url))).json();
  assert.ok(!('trialId' in page) && !('selectedId' in page));
  let state = server.oracle.read('web-1');
  assert.deepEqual([state.selectedId, state.mutationCount, state.records.length], ['REC-007', 1, RECORD_COUNT + 1]);
  await post('api/save', { text: 'trial-note-42' });
  assert.equal(server.oracle.read('web-1').mutationCount, 2);

  assert.equal((await fetch(new URL('oracle/state?trialId=web-1', server.url))).status, 403);
  assert.equal((await post('oracle/reset', { trialId: 'x' })).status, 403);
  assert.equal((await fetch(new URL('api/archive', server.url), { method: 'POST', body: '{}' })).status, 415);
  const token = { 'x-oracle-token': server.token };
  assert.equal((await post('oracle/reset', { trialId: 'web-2' }, token)).status, 200);
  state = await (await fetch(new URL('oracle/state?trialId=web-2', server.url), { headers: token })).json();
  assert.deepEqual([state.mutationCount, state.selectedId], [0, null]);
  assert.throws(() => server.oracle.read('web-1'), /oracle-trial-mismatch/);
});
