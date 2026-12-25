import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createDevicesStore } from '../lib/devices/store.js';
import { createDevicesService } from '../lib/devices/service.js';
import { createAndroidFleet } from '../lib/android/fleet.js';
import { createAndroidAccessPolicy } from '../lib/android/access-policy.js';
import { createDeviceLeaseManager } from '../lib/android/device-lease.js';
import { createAndroidDeviceAccessConsent, DEVICE_ACCESS_CONSENT_KIND } from '../lib/android/device-access-consent.js';
import { createAndroidMcpTools } from '../lib/mcp/builtin/android-tools.js';

const WS = '/projects/app';
const POOL = '192.168.1.11:5555';
const PERSONAL = '192.168.1.13:5555';

function makeFixture({ use = () => ({ state: 'busy', reason: 'foreground-app', foreground: 'com.android.chrome' }), waitMs = 500, timeoutMs = 10_000, hasChatClients = () => true, now } = {}) {
  const calls = [];
  const events = [];
  const service = {
    async list() { return [{ serial: POOL, model: 'PoolPhone' }, { serial: PERSONAL, model: 'MyPhone' }]; },
    async screenshot() {
      const png = Buffer.alloc(33);
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png);
      png.write('IHDR', 12);
      png.writeUInt32BE(100, 16);
      png.writeUInt32BE(200, 20);
      return png;
    },
  };
  const emulator = { async status() { return { avds: [], running: [] }; }, async start() { return {}; }, async stop() { return {}; } };
  const runner = async (_file, args) => {
    calls.push(args);
    return Buffer.from(args.includes('logcat') ? 'line1\nline2\n' : 'Success');
  };
  const devices = createDevicesService({
    store: createDevicesStore({ file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'android-access-consent-')), 'devices.json') }),
  });
  const add = (input) => devices.create({ platform: 'android', kind: 'adb-wifi', port: 5555, testPool: true, ...input }).device.id;
  const ids = {
    pool: add({ name: 'PoolPhone', host: '192.168.1.11', personal: false }),
    personal: add({ name: 'MyPhone', host: '192.168.1.13', personal: true }),
  };
  const leases = createDeviceLeaseManager();
  const fleet = createAndroidFleet({ devices, adbService: service, leases, now, getAdbPath: () => 'adb', classify: async (serial, o) => use(serial, o) });
  const policy = createAndroidAccessPolicy({ fleet, classify: async (serial, o) => use(serial, o) });
  const accessConsent = createAndroidDeviceAccessConsent({ fleet, waitMs, timeoutMs, now });
  accessConsent.observe((ev) => events.push(ev));
  const tools = Object.fromEntries(
    createAndroidMcpTools({ service, emulator, runner, getAdbPath: () => 'adb', policy, fleet, leases, accessConsent, hasChatClients })
      .map((tool) => [tool.name, tool]),
  );
  return { tools, calls, fleet, ids, accessConsent, events };
}

const invoke = (tool, args, session = {}) => tool.handler(args, { session: { workspaceFolder: WS, chatId: 'chat-1', ...session } });

test('foreground app (busy) raises android_device_access consent card; approving once opens 15 min release and unblocks logcat and launch', async () => {
  let time = 1_000_000;
  const { tools, calls, fleet, ids, accessConsent, events } = makeFixture({ now: () => time });

  const pending = invoke(tools.android_logcat, { serial: POOL });
  // Wait a microtask so the policy check finishes and the consent card is created.
  await new Promise((r) => setTimeout(r, 10));

  const cards = accessConsent.list('chat-1');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].deviceId, ids.pool);
  assert.equal(cards[0].deviceName, 'PoolPhone');
  assert.equal(cards[0].reason, 'device-in-human-use');
  assert.equal(cards[0].foreground, 'com.android.chrome');
  assert.equal(cards[0].toolName, 'android_logcat');
  assert.equal(events[0].type, 'create');

  // Foreign chat or invalid decision is refused.
  assert.equal(accessConsent.resolve(cards[0].id, 'once', { chatId: 'other-chat' }).status, 403);
  assert.equal(accessConsent.resolve(cards[0].id, 'allow', { chatId: 'chat-1' }).status, 400);

  // Human approves for 15 min (`once`).
  const resolved = accessConsent.resolve(cards[0].id, 'once', { chatId: 'chat-1' });
  assert.deepEqual(resolved, { ok: true, minutes: 15 });
  assert.equal(fleet.isReleased(ids.pool), true);

  const result = await pending;
  assert.equal(result.structuredContent.lines, 2);

  // Subsequent launch on the same busy phone succeeds immediately without another consent card.
  await invoke(tools.android_launch, { serial: POOL, package: 'com.example.target' });
  assert.equal(events.filter((e) => e.type === 'create').length, 1);
  assert.equal(calls.some((args) => args.includes('monkey')), true);

  // After 15 minutes the window expires and a new call prompts again.
  time += 15 * 60 * 1000;
  assert.equal(fleet.isReleased(ids.pool), false);
});

for (const [decision, minutes] of Object.entries({ hours8: 480, hours24: 1440, permanent: 0 })) {
  test(`personal phone: ${decision} resumes the waiting tool and respects the selected duration`, async () => {
    let time = 2_000_000;
    const { tools, fleet, ids, accessConsent } = makeFixture({ now: () => time });
    const pending = invoke(tools.android_tap, { serial: PERSONAL, x: 10, y: 20 });
    await new Promise((resolve) => setImmediate(resolve));
    const [card] = accessConsent.list('chat-1');
    assert.equal(accessConsent.resolve(card.id, decision, { chatId: 'other' }).status, 403);
    const resolved = accessConsent.resolve(card.id, decision, { chatId: 'chat-1' });
    assert.deepEqual(resolved, minutes ? { ok: true, minutes } : { ok: true });
    await pending;
    time += (minutes || 2880) * 60_000 - 1;
    assert.equal(fleet.isReleased(ids.personal), true);
    if (!minutes) fleet.closeRelease(ids.personal, { workspace: WS });
    time += 1;
    assert.equal(fleet.isReleased(ids.personal), false);
  });
}

test('personal unreleased phone raises consent card; approving session opens 60 min release', async () => {
  let time = 2_000_000;
  const { tools, fleet, ids, accessConsent } = makeFixture({
    use: () => ({ state: 'free', reason: 'launcher' }),
    now: () => time,
  });

  const pending = invoke(tools.android_tap, { serial: PERSONAL, x: 10, y: 20 });
  await new Promise((r) => setTimeout(r, 10));

  const [card] = accessConsent.list('chat-1');
  assert.equal(card.deviceId, ids.personal);
  assert.equal(card.reason, 'device-not-released');

  const resolved = accessConsent.resolve(card.id, 'session', { chatId: 'chat-1' });
  assert.deepEqual(resolved, { ok: true, minutes: 60 });
  await pending;

  time += 59 * 60 * 1000;
  assert.equal(fleet.isReleased(ids.personal), true);
  time += 60 * 1000;
  assert.equal(fleet.isReleased(ids.personal), false);
});

test('denying consent blocks the tool with device-access-denied and does not open a release window', async () => {
  const { tools, fleet, ids, accessConsent } = makeFixture();

  const pending = invoke(tools.android_logcat, { serial: POOL });
  await new Promise((r) => setTimeout(r, 10));

  const [card] = accessConsent.list('chat-1');
  assert.equal(accessConsent.resolve(card.id, 'deny', { chatId: 'chat-1' }).ok, true);
  await assert.rejects(() => pending, { code: 'device-access-denied', status: 403 });
  assert.equal(fleet.isReleased(ids.pool), false);
});

test('wait timeout returns consent-pending while keeping the card live; approving later unblocks the retry', async () => {
  const { tools, fleet, ids, accessConsent } = makeFixture({ waitMs: 20, timeoutMs: 10_000 });

  await assert.rejects(() => invoke(tools.android_logcat, { serial: POOL }), { code: 'consent-pending', status: 409 });

  const [card] = accessConsent.list('chat-1');
  assert.ok(card, 'card stays live after waitMs');
  assert.equal(accessConsent.resolve(card.id, 'once', { chatId: 'chat-1' }).ok, true);
  assert.equal(fleet.isReleased(ids.pool), true);

  const retry = await invoke(tools.android_logcat, { serial: POOL });
  assert.equal(retry.structuredContent.lines, 2);
});

test('locked and unknown states never raise a consent card; headless chats without clients fail immediately', async () => {
  for (const use of [
    { state: 'locked', reason: 'keyguard-secure' },
    { state: 'unknown', reason: 'system-window', foreground: 'NotificationShade' },
  ]) {
    const { tools, accessConsent } = makeFixture({ use: () => use });
    await assert.rejects(() => invoke(tools.android_logcat, { serial: POOL }), {
      code: use.state === 'locked' ? 'device-locked' : 'device-in-human-use',
    });
    assert.equal(accessConsent.list('chat-1').length, 0);
  }

  const headless = makeFixture({ hasChatClients: () => false });
  await assert.rejects(() => invoke(headless.tools.android_logcat, { serial: POOL }), { code: 'device-in-human-use' });
  assert.equal(headless.accessConsent.list('chat-1').length, 0);
  assert.equal(DEVICE_ACCESS_CONSENT_KIND, 'android_device_access');
});
