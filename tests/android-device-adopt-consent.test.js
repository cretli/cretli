import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAndroidDeviceAdoptConsent } from '../lib/android/device-adopt-consent.js';
import { createAndroidMcpTools } from '../lib/mcp/builtin/android-tools.js';
import { androidError } from '../lib/android/adb.js';

const WS = '/projects/app';
const SERIAL = '192.168.1.40:5555';
const PNG = (() => { const b = Buffer.alloc(32); b.writeUInt32BE(1, 16); b.writeUInt32BE(1, 20); return b; })();

function fixture({ waitMs = 300, hasChatClients = () => true, adoptFails = null } = {}) {
  let adopted = false;
  const calls = [];
  const fleet = { hiddenEntryId: () => 'dev-x', adopt: async (serial, opts) => { calls.push([serial, opts]); if (adoptFails) throw androidError(adoptFails, 400); adopted = true; return { adopted: 'shared' }; } };
  const policy = {
    check: async () => {
      if (adopted) return { serial: SERIAL, kind: 'registered' };
      throw Object.assign(androidError('device-not-in-pool', 403), { otherWorkspace: '/projects/other', message: 'device-not-in-pool: registered in another workspace' });
    },
  };
  const adoptConsent = createAndroidDeviceAdoptConsent({ fleet, waitMs, timeoutMs: 10_000 });
  const tools = Object.fromEntries(createAndroidMcpTools({ service: { list: async () => [{ serial: SERIAL }], screenshot: async () => PNG }, emulator: {}, policy, adoptConsent, hasChatClients }).map((t) => [t.name, t]));
  return { adoptConsent, tools, calls };
}
const run = (f, workspaceFolder = WS) => f.tools.android_screenshot.handler({ serial: SERIAL }, { session: { workspaceFolder, chatId: 'chat-1' } });
const settleSoon = () => new Promise((resolve) => setImmediate(resolve));

test('a device known only in another project raises an adopt card; approve registers it here and the call continues', async () => {
  const f = fixture({ waitMs: 2000 });
  const pending = run(f);
  await settleSoon();
  const [card] = f.adoptConsent.list('chat-1');
  assert.deepEqual([card.serial, card.otherWorkspace, card.workspace, card.toolName], [SERIAL, '/projects/other', WS, 'android_screenshot']);
  assert.equal((await f.adoptConsent.resolve(card.id, 'once', { chatId: 'chat-1' })).status, 400);
  assert.equal((await f.adoptConsent.resolve(card.id, 'approve', { chatId: 'other' })).status, 403);
  assert.deepEqual(await f.adoptConsent.resolve(card.id, 'approve', { chatId: 'chat-1' }), { ok: true, adopted: true });
  const result = await pending;
  assert.equal(result.structuredContent.width, 1);
  assert.deepEqual(f.calls, [[SERIAL, { workspace: WS, all: false, entryId: 'dev-x' }]]);
});

test('approve_all makes the device available in every project', async () => {
  const f = fixture({ waitMs: 2000 });
  const pending = run(f);
  await settleSoon();
  const [card] = f.adoptConsent.list('chat-1');
  assert.deepEqual(await f.adoptConsent.resolve(card.id, 'approve_all', { chatId: 'chat-1' }), { ok: true, adopted: true });
  await pending;
  assert.deepEqual(f.calls, [[SERIAL, { workspace: WS, all: true, entryId: 'dev-x' }]]);
});

test('deny and timeout never register; nobody answering reports a pending card; a headless chat gets no card', async () => {
  const denied = fixture({ waitMs: 2000 });
  const run1 = run(denied);
  await settleSoon();
  const [card] = denied.adoptConsent.list('chat-1');
  assert.deepEqual(await denied.adoptConsent.resolve(card.id, 'deny', { chatId: 'chat-1' }), { ok: true });
  await assert.rejects(run1, { code: 'device-adopt-denied' });
  assert.deepEqual(denied.calls, []);

  const quiet = fixture({ waitMs: 20 });
  await assert.rejects(run(quiet), { code: 'consent-pending' });
  assert.equal(quiet.adoptConsent.list('chat-1').length, 1);

  const headless = fixture({ hasChatClients: () => false });
  await assert.rejects(run(headless), { code: 'device-not-in-pool' });
  assert.equal(headless.adoptConsent.list('chat-1').length, 0);
});

test('a failed adoption settles the card with the refusal code and registers nothing', async () => {
  const f = fixture({ waitMs: 2000, adoptFails: 'device-not-active' });
  const pending = run(f);
  await settleSoon();
  const [card] = f.adoptConsent.list('chat-1');
  const answer = await f.adoptConsent.resolve(card.id, 'approve', { chatId: 'chat-1' });
  assert.equal(answer.ok, false);
  await assert.rejects(pending, { code: 'device-not-active' });
});

test('approve uses the full project path, never a shortened one that names a parent project', async () => {
  const f = fixture({ waitMs: 2000 });
  const nested = `/${'p'.repeat(511)}/sub`;
  const pending = run(f, nested);
  await settleSoon();
  const [card] = f.adoptConsent.list('chat-1');
  await f.adoptConsent.resolve(card.id, 'approve', { chatId: 'chat-1' });
  await pending;
  assert.equal(f.calls[0][1].workspace, nested);
});
