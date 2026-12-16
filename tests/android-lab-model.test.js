import test from 'node:test';
import assert from 'node:assert/strict';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';
import {
  buildMatrix, compareRuns, defaultSelection, errorCodeLabel, findDuplicateEntries, findStaleEntries, fleetTile, groupDeviceRows, formatRunTime, isDeviceInRun, reasonLabel,
  RELEASE_PERMANENT, RELEASE_PRESETS, releaseActionLabel, releaseOptionLabel, releaseRemaining,
  retryTargets, runProgress, screenshotsForColumn, sortFleetRows, statusKey, statusTone,
} from '../app_front/features/devices/androidLabModel.js';

const lookup = (dict, key) => key.split('.').reduce((node, part) => node?.[part], dict);

/** Five devices: tablet passed, phone failed, two skipped by policy, emulator with a manual step, plus a crash. */
const FIVE_DEVICE_RUN = {
  id: '11111111-1111-4111-8111-111111111111', suite: 'onboarding', status: 'completed', warnings: ['min-sdk-not-covered'], apk: { minSdk: 30 },
  devices: [
    { key: 'tab1', deviceId: 'tab1', serial: '10.0.0.5:5555', name: 'Tab S9', status: 'passed', reason: null,
      flow: [{ index: 0, action: 'launch', status: 'passed' }, { index: 1, action: 'screenshot', status: 'passed', detail: { file: 'screenshots/home.png' } }],
      artifacts: { screenshots: ['screenshots/home.png'] } },
    { key: 'phone1', deviceId: 'phone1', serial: '10.0.0.6:5555', name: 'S25 Ultra', status: 'failed', reason: null,
      flow: [{ index: 0, action: 'launch', status: 'passed' }, { index: 1, action: 'screenshot', status: 'failed', detail: { error: 'invalid-screenshot' } }], artifacts: {} },
    { key: 'phone2', deviceId: 'phone2', serial: '10.0.0.7:5555', name: 'Pixel 8', status: 'rejected', reason: 'device-in-human-use', flow: undefined, steps: [], artifacts: {} },
    { key: 'phone3', deviceId: 'phone3', serial: null, name: 'Personal', status: 'rejected', reason: 'device-not-released', steps: [], artifacts: {} },
    { key: 'emulator-5554', deviceId: null, serial: 'emulator-5554', name: 'API30', status: 'skipped-manual', reason: null,
      flow: [{ index: 0, action: 'launch', status: 'passed' }, { index: 1, action: 'screenshot', status: 'passed', detail: { file: 'screenshots/home.png' } }, { index: 2, action: 'manual', status: 'skipped-manual' }],
      artifacts: { screenshots: ['screenshots/home.png', 'screenshots/extra.png'] } },
  ],
};

test('matrix of 5 devices keeps mixed results, skip reasons and screenshot cells', () => {
  const matrix = buildMatrix(FIVE_DEVICE_RUN);
  assert.deepEqual(matrix.columns.map((c) => c.key), ['flow:0', 'flow:1', 'flow:2', 'shot:screenshots/extra.png']);
  assert.deepEqual(matrix.rows.map((r) => [r.key, r.status, r.tone]), [
    ['tab1', 'passed', 'success'], ['phone1', 'failed', 'error'], ['phone2', 'rejected', 'skipped'],
    ['phone3', 'rejected', 'skipped'], ['emulator-5554', 'skipped-manual', 'manual'],
  ]);
  assert.deepEqual(matrix.rows[2].reason, { key: 'androidLab.reason.inHumanUse', params: {} });
  assert.deepEqual(matrix.rows[3].reason, { key: 'androidLab.reason.notReleased', params: {} });
  assert.equal(matrix.rows[1].cells['flow:1'].error, 'invalid-screenshot');
  assert.equal(matrix.rows[0].cells['flow:1'].screenshot, 'screenshots/home.png');
  assert.equal(matrix.rows[4].cells['flow:2'].tone, 'manual', 'skipped-manual is its own state, never passed');
  assert.equal(matrix.rows[2].cells['flow:0'], undefined, 'a skipped device has empty cells');
  assert.deepEqual(screenshotsForColumn(matrix, 'flow:1').map((s) => s.rowKey), ['tab1', 'emulator-5554']);
  assert.deepEqual(runProgress(FIVE_DEVICE_RUN), { done: 3, total: 3 });
});

test('instrumentation and smoke runs map tests/steps to columns; crash shows logcat', () => {
  const matrix = buildMatrix({ devices: [
    { key: 'a', status: 'crash', crashes: [{ text: 'FATAL' }], anrs: [], logcatTail: 'FATAL EXCEPTION', tests: { testcases: [{ classname: 'C', name: 't1', status: 'passed' }, { classname: 'C', name: 't2', status: 'crash' }] } },
    { key: 'b', status: 'passed', steps: [{ name: 'launch', status: 'passed' }], artifacts: { screenshots: ['screenshots/smoke.png'] } },
  ] });
  assert.deepEqual(matrix.columns.map((c) => c.key), ['test:C#t1', 'test:C#t2', 'step:launch', 'shot:screenshots/smoke.png']);
  assert.equal(matrix.rows[0].logcatTail, 'FATAL EXCEPTION');
  assert.equal(matrix.rows[1].logcatTail, '');
  assert.equal(matrix.columns[3].label, 'smoke');
});

test('retry targets include only devices that ran and failed', () => {
  const run = { devices: [
    ...FIVE_DEVICE_RUN.devices,
    { key: 'x', deviceId: 'x', status: 'crash' }, { key: 'y', serial: 'emulator-5556', status: 'error' },
    { key: 'z', deviceId: 'z', status: 'interrupted' }, { key: 'c', deviceId: 'c', status: 'cancelled' }, { key: 'dup', deviceId: 'x', status: 'failed' },
  ] };
  assert.deepEqual(retryTargets(run), ['phone1', 'x', 'emulator-5556', 'z']);
  assert.deepEqual(retryTargets(null), []);
});

test('release window countdown and default selection follow the policy', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  assert.equal(releaseRemaining(null, now), null);
  assert.equal(releaseRemaining('2026-12-05T11:59:59Z', now), null, 'an ended window is not shown');
  assert.deepEqual(releaseRemaining('2026-12-05T12:12:05Z', now), { ms: 725000, minutes: 13, label: '12:05' });
  assert.equal(releaseRemaining('2026-12-05T13:30:00Z', now).label, '1:30:00');
  const fleet = [
    { serial: 'emulator-5554', kind: 'emulator', connected: true },
    { serial: 'a:5555', kind: 'registered', connected: true, device: { id: 'a', testPool: true, personal: false } },
    { serial: 'b:5555', kind: 'registered', connected: true, device: { id: 'b', testPool: true, personal: true }, releaseUntil: '2026-12-05T12:30:00Z' },
    { serial: 'c:5555', kind: 'registered', connected: true, device: { id: 'c', testPool: true, personal: true }, releaseUntil: null },
    { serial: 'd:5555', kind: 'registered', connected: true, device: { id: 'd', testPool: true, personal: false }, use: { state: 'busy', reason: 'foreground-app', foreground: 'com.android.chrome' } },
    { serial: 'd2:5555', kind: 'registered', connected: true, device: { id: 'd2', testPool: true, personal: true }, releaseUntil: '2026-12-05T12:30:00Z', use: { state: 'busy', reason: 'foreground-app', foreground: 'com.android.chrome' } },
    { serial: 'd3:5555', kind: 'registered', connected: true, device: { id: 'd3', testPool: true, personal: false }, use: { state: 'unknown', reason: 'keyguard-unreadable' } },
    { serial: 'e:5555', kind: 'registered', connected: false, device: { id: 'e', testPool: true, personal: false } },
    { serial: 'usb1', kind: 'unregistered', connected: true },
    { serial: 'f:5555', kind: 'registered', connected: true, device: { id: 'f', testPool: false, personal: false } },
  ];
  assert.deepEqual(defaultSelection(fleet, now), ['emulator-5554', 'a', 'b', 'd2']);
  // The same window is closed 31 minutes later: the device drops out without a reload.
  assert.deepEqual(defaultSelection(fleet, now + 31 * 60000), ['emulator-5554', 'a']);
  assert.equal(fleetTile(fleet[4], now).useReason, 'foreground-app (com.android.chrome)');
  assert.equal(fleetTile(fleet[6], now).useReason, 'keyguard-unreadable');
  const tile = fleetTile({ ...fleet[2], lease: { ownerType: 'test-run', owner: 'test-run:1' }, device: { ...fleet[2].device, name: 'Tab', resolvedFormFactor: 'tablet', androidFacts: { model: 'SM-X', androidVersion: '14', sdk: 34, battery: { level: 80, charging: true } } } }, now);
  assert.equal(tile.release.label, '30:00');
  assert.equal(tile.formFactor, 'tablet');
  assert.deepEqual(tile.android, { version: '14', sdk: 34 });
  assert.equal(tile.lease.ownerType, 'test-run');
  assert.equal(fleetTile(fleet[8], now).state, 'unregistered');
  // Registry scope: global devices vs a project folder; a foreign-project device names that project.
  assert.equal(fleetTile({ serial: 's:5555', kind: 'registered', connected: true, device: { id: 's' } }, now).scope, '');
  assert.equal(fleetTile({ serial: 's:5555', kind: 'registered', connected: true, device: { id: 's', workspace: '/home/u/www/cretli' } }, now).scope, 'cretli');
  assert.equal(fleetTile({ serial: 'o:5555', kind: 'unregistered', connected: true, otherWorkspace: 'C:\\work\\Shop\\' }, now).otherWorkspace, 'Shop');
  assert.equal(fleetTile(fleet[8], now).otherWorkspace, '');
  // A connected unregistered transport offers registration; USB/mDNS has no address yet.
  const reg = fleetTile({ serial: '172.16.10.60:5555', model: 'moto', kind: 'unregistered', connected: true }, now);
  assert.deepEqual([reg.registerable, reg.host, reg.port], [true, '172.16.10.60', 5555]);
  assert.equal(fleetTile({ serial: 'adb-ABC._adb-tls-connect._tcp', kind: 'unregistered', connected: true }, now).registerable, true);
  assert.equal(fleetTile({ serial: 'R58M123', kind: 'unregistered', connected: true }, now).registerable, true);
  assert.equal(fleetTile({ serial: '172.16.10.61:5555', kind: 'registered', connected: true, device: { id: 'r' } }, now).registerable, false);
  assert.equal(fleetTile({ serial: 'g:5555', kind: 'registered', connected: false, state: 'tcpip-lost', device: { id: 'g' } }, now).stateKey, 'androidLab.state.tcpipLost');
});

test('run comparison marks changed device statuses', () => {
  const before = { devices: [{ key: 'a', name: 'A', status: 'failed' }, { key: 'b', name: 'B', status: 'passed' }] };
  const after = { devices: [{ key: 'a', name: 'A', status: 'passed' }, { key: 'b', name: 'B', status: 'passed' }, { key: 'c', name: 'C', status: 'crash' }] };
  assert.deepEqual(compareRuns(before, after), [
    { key: 'a', name: 'A', before: 'failed', after: 'passed', changed: true },
    { key: 'b', name: 'B', before: 'passed', after: 'passed', changed: false },
    { key: 'c', name: 'C', before: null, after: 'crash', changed: true },
  ]);
});

test('every status, reason, state and form factor label exists in both languages', () => {
  const keys = [
    ...['passed', 'completed', 'failed', 'crash', 'error', 'build-failed', 'consent-denied', 'consent-timeout', 'skipped-manual', 'rejected', 'interrupted', 'cancelled', 'pending', 'building', 'running', 'awaiting-consent', 'weird'].map(statusKey),
    ...['device-in-human-use', 'device-locked', 'device-not-released', 'device-not-in-pool', 'device-busy', 'device-offline', 'device-not-found', 'tcpip-lost', 'abi-mismatch', 'sdk-below-min-sdk', 'lease-lost', 'lease-failed', 'suite-timeout', 'odd'].map((r) => reasonLabel(r).key),
    ...['connected', 'offline', 'tcpipLost', 'unregistered'].map((s) => `androidLab.state.${s}`),
    ...['phone', 'tablet', 'emulator', 'unknown'].map((f) => `androidLab.formFactor.${f}`),
    'androidLab.pollStopped',
    ...['free', 'busy', 'locked', 'unknown'].map((u) => `androidLab.use.${u}`),
  ];
  for (const key of keys) {
    assert.equal(typeof lookup(en, key), 'string', `en ${key}`);
    assert.equal(typeof lookup(pl, key), 'string', `pl ${key}`);
  }
  assert.equal(statusTone('weird'), 'neutral');
  assert.deepEqual(reasonLabel('odd'), { key: 'androidLab.reason.other', params: { code: 'odd' } });
  assert.equal(reasonLabel(null), null);
});

test('R1A1-F1: progress mid-run counts only finished devices; running and pending are in run', () => {
  const run = { status: 'running', devices: [
    { key: 'a', status: 'running' }, { key: 'b', status: 'pending' }, { key: 'c', status: 'passed' }, { key: 'd', status: 'rejected', reason: 'device-locked' },
  ] };
  assert.deepEqual(runProgress(run), { done: 1, total: 3 });
  assert.equal(isDeviceInRun('running'), true);
  assert.equal(isDeviceInRun('pending'), true);
  assert.equal(isDeviceInRun('passed'), false);
  assert.equal(buildMatrix(run).rows[0].tone, 'running');
});

test('R1A1-F2: a device without facts (resolvedFormFactor unknown) gets a translated label', () => {
  const tile = fleetTile({ serial: 'h:5555', kind: 'registered', connected: true, device: { id: 'h', resolvedFormFactor: 'unknown' } }, Date.now());
  assert.equal(tile.formFactor, 'unknown');
  assert.equal(typeof lookup(en, `androidLab.formFactor.${tile.formFactor}`), 'string');
  assert.equal(typeof lookup(pl, `androidLab.formFactor.${tile.formFactor}`), 'string');
});

test('R1A1-F3: ignored and assumption-failure tests are shown as skipped', () => {
  for (const status of ['ignored', 'assumption-failure']) {
    assert.equal(statusTone(status), 'skipped');
    assert.equal(statusKey(status), 'androidLab.status.skipped');
  }
  const matrix = buildMatrix({ devices: [{ key: 'a', status: 'passed', tests: { testcases: [{ classname: 'C', name: 'i', status: 'ignored' }, { classname: 'C', name: 'f', status: 'assumption-failure' }] } }] });
  assert.deepEqual(Object.values(matrix.rows[0].cells).map((c) => c.tone), ['skipped', 'skipped']);
});

test('R1A1-F6: run timestamps follow the UI language, not the browser locale', () => {
  const iso = '2026-12-05T12:00:00Z';
  assert.equal(formatRunTime(iso, 'pl'), new Date(iso).toLocaleString('pl'));
  assert.equal(formatRunTime(iso, 'en'), new Date(iso).toLocaleString('en'));
  assert.notEqual(formatRunTime(iso, 'pl'), formatRunTime(iso, 'en'));
  assert.equal(formatRunTime('nope', 'pl'), '');
});

test('permanent release presets, countdown state, tile flags and current-device sorting', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  assert.deepEqual(RELEASE_PRESETS, [15, 30, 60, 120, 240, 480, 1440]);
  assert.deepEqual(releaseOptionLabel(30), { key: 'androidLab.minutes', params: { minutes: 30 } });
  assert.deepEqual(releaseOptionLabel(240), { key: 'androidLab.hours', params: { hours: 4 } });
  assert.deepEqual(releaseOptionLabel(1440), { key: 'androidLab.hours', params: { hours: 24 } });
  assert.deepEqual(releaseOptionLabel(RELEASE_PERMANENT), { key: 'androidLab.permanent', params: {} });
  assert.deepEqual(releaseActionLabel(30), { key: 'androidLab.release', params: { minutes: 30 } });
  assert.deepEqual(releaseActionLabel(480), { key: 'androidLab.releaseHours', params: { hours: 8 } });
  assert.deepEqual(releaseActionLabel(RELEASE_PERMANENT), { key: 'androidLab.releasePermanent', params: {} });

  // Permanent release never expires and satisfies the policy in defaultSelection.
  assert.deepEqual(releaseRemaining(null, now, { permanent: true }), { permanent: true, ms: Infinity, minutes: Infinity, label: '' });
  assert.deepEqual(releaseRemaining('permanent', now), { permanent: true, ms: Infinity, minutes: Infinity, label: '' });

  const permRow = {
    serial: '192.168.1.13:5555', kind: 'registered', connected: true,
    device: { id: 'p', name: 'My phone', testPool: true, personal: true, usedByMe: false },
    releaseUntil: null, releasePermanent: true, isClient: true,
  };
  const manualRow = {
    serial: '192.168.1.14:5555', kind: 'registered', connected: true,
    device: { id: 'm', name: 'Backup', testPool: true, personal: true, usedByMe: true },
    releaseUntil: null, releasePermanent: false, isClient: false,
  };
  const otherRow = {
    serial: '192.168.1.11:5555', kind: 'registered', connected: true,
    device: { id: 'o', name: 'Pool', testPool: true, personal: false, usedByMe: false },
    releaseUntil: null, releasePermanent: false, isClient: false,
  };

  assert.deepEqual(defaultSelection([otherRow, manualRow, permRow], now + 365 * 86400 * 1000), ['o', 'p']);
  const permTile = fleetTile(permRow, now);
  assert.equal(permTile.releasePermanent, true);
  assert.equal(permTile.release.permanent, true);
  assert.equal(permTile.allowed, true);
  assert.equal(permTile.isClient, true);
  assert.equal(permTile.usedByMe, false);
  assert.equal(permTile.isCurrentDevice, true);

  const manualTile = fleetTile(manualRow, now);
  assert.equal(manualTile.isClient, false);
  assert.equal(manualTile.usedByMe, true);
  assert.equal(manualTile.isCurrentDevice, true);
  assert.equal(manualTile.release, null);

  // Sorting puts IP-matched client first, then manual usedByMe fallback, preserving other order.
  const emu = { serial: 'emulator-5554', kind: 'emulator', connected: true };
  assert.deepEqual(sortFleetRows([otherRow, emu, manualRow, permRow]).map((r) => r.serial), [
    '192.168.1.13:5555', '192.168.1.14:5555', '192.168.1.11:5555', 'emulator-5554',
  ]);

  // All new i18n keys exist in both English and Polish dictionaries.
  for (const key of [
    'androidLab.thisDevice', 'androidLab.usedByMeToggle', 'androidLab.hours', 'androidLab.permanent',
    'androidLab.releaseHours', 'androidLab.releasePermanent', 'androidLab.releasedPermanent',
    'androidLab.permanentRiskHint', 'androidLab.permanentConfirmTitle', 'androidLab.permanentConfirmText',
    'androidLab.permanentConfirmAllow', 'androidLab.permanentCancel',
  ]) {
    assert.equal(typeof lookup(en, key), 'string', `en ${key}`);
    assert.equal(typeof lookup(pl, key), 'string', `pl ${key}`);
  }
});

test('an offline registered tile carries the live alias; only a wireless-debugging alias can be rebound', () => {
  const base = { serial: '172.16.2.2:5555', kind: 'registered', connected: false, state: 'offline', model: 'SM-S938B', device: { id: 'd1', name: 'SM S938B', testPool: true, personal: true } };
  const mdns = fleetTile({ ...base, liveAlias: { serial: 'adb-TESTSERIAL1-Abc123._adb-tls-connect._tcp', model: 'SM_S938B' } }, 0);
  assert.deepEqual(mdns.liveAlias, { serial: 'adb-TESTSERIAL1-Abc123._adb-tls-connect._tcp', rebindable: true });
  const usb = fleetTile({ ...base, liveAlias: { serial: 'R58M123', model: 'SM_S938B' } }, 0);
  assert.equal(usb.liveAlias.rebindable, false);
  assert.equal(fleetTile(base, 0).liveAlias, null);
  assert.equal(fleetTile({ serial: 'adb-X._adb-tls-connect._tcp', kind: 'unregistered', connected: true, state: 'connected', candidates: ['a', 'b'] }, 0).ambiguous, true);
});

const entry = (id, name, extra = {}, facts = null) => ({ serial: `10.0.0.${id.length}:5555`, model: name, connected: false, kind: 'registered', state: 'offline', device: { id, name, androidFacts: facts }, ...extra });

test('Devices settings: rows are grouped Connected / Offline / To register, including USB transports', () => {
  const rows = [
    entry('a', 'Pixel', { connected: true, state: 'connected' }),
    entry('bb', 'Old'),
    entry('ccc', 'Lost', { state: 'tcpip-lost' }),
    { serial: '10.0.0.9:5555', model: 'New', connected: true, kind: 'unregistered', state: 'connected' },
    { serial: 'USB123', model: 'Usb', connected: true, kind: 'unregistered', state: 'connected' },
  ];
  const groups = groupDeviceRows(rows, Date.now());
  assert.deepEqual(groups.connected.map((r) => r.device.id), ['a']);
  assert.deepEqual(groups.offline.map((r) => r.device.id), ['bb', 'ccc']);
  assert.deepEqual(groups.toRegister.map((r) => r.serial), ['10.0.0.9:5555', 'USB123']);
});

test('duplicates: identical hardware serial = same phone; same model without any serial = possible; stale list excludes connected', () => {
  const rows = [
    entry('a', 'Pixel 8', { connected: true, state: 'connected' }, { serialno: 'R58M123', model: 'Pixel 8' }),
    entry('bb', 'Pixel 8 (old)', {}, { serialno: 'R58M123', model: 'Pixel 8' }),
    entry('ccc', 'Tab', {}, { serialno: 'TAB1', model: 'SM-X810' }),
    entry('dddd', 'Galaxy S25', {}, null),
    entry('eeeee', 'galaxy-s25', {}, null),
  ];
  const dups = findDuplicateEntries(rows);
  assert.deepEqual([dups.get('a')?.kind, dups.get('bb')?.kind, dups.has('ccc')], ['same', 'same', false]);
  assert.deepEqual([dups.get('dddd')?.kind, dups.get('eeeee')?.kind], ['possible', 'possible']);
  // Only an offline duplicate of a CONNECTED entry is stale; two offline possible duplicates are not removed blindly.
  assert.deepEqual(findStaleEntries(rows).map((item) => item.id), ['bb']);
  assert.deepEqual(findStaleEntries([rows[0]]), []);
});

test('error codes: known codes and a body-less http-4xx get readable keys that exist in en and pl', () => {
  assert.deepEqual(errorCodeLabel('device-busy'), { key: 'androidLab.errorCode.deviceBusy', params: {} });
  assert.deepEqual(errorCodeLabel('http-400'), { key: 'androidLab.errorCode.httpNoBody', params: { status: '400' } });
  assert.deepEqual(errorCodeLabel('weird'), { key: 'androidLab.errorCode.other', params: { code: 'weird' } });
  for (const code of ['device-busy', 'device-not-found', 'forbidden', 'csrf-required', 'use-android-fleet-route', 'http-400', 'x']) {
    const { key } = errorCodeLabel(code);
    assert.equal(typeof lookup(en, key), 'string', `en ${key}`);
    assert.equal(typeof lookup(pl, key), 'string', `pl ${key}`);
  }
  for (const key of ['androidLab.settings.group.connected', 'androidLab.settings.group.offline', 'androidLab.settings.group.toRegister', 'androidLab.settings.duplicate.same', 'androidLab.settings.duplicate.possible', 'androidLab.settings.bulkRemove', 'androidLab.settings.updateAddressFor', 'chat.androidDeviceRemoveText', 'chatWidgets.resolution.approve', 'chatWidgets.resolution.removed']) {
    assert.equal(typeof lookup(en, key), 'string', `en ${key}`);
    assert.equal(typeof lookup(pl, key), 'string', `pl ${key}`);
  }
});
