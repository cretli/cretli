// android_tap(ref) / android_fill / android_wait / android_scroll: the real fleet,
// access policy, lease manager and ref registry over a fake device that reacts to
// input. No device or ADB process is touched.
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAndroidAccessPolicy } from '../lib/android/access-policy.js';
import { createDeviceLeaseManager } from '../lib/android/device-lease.js';
import { createAndroidFleet } from '../lib/android/fleet.js';
import { createAndroidActionEvents } from '../lib/android/action-events.js';
import { createGuiBindingRegistry } from '../lib/android/gui-binding.js';
import { inspectWindows } from '../lib/android/gui-window.js';
import { createDevicesService } from '../lib/devices/service.js';
import { createDevicesStore } from '../lib/devices/store.js';
import { validateResult, validateSnapshot } from '../lib/gui-use/contract.js';
import { createGuiRefRegistry } from '../lib/gui-use/refs.js';
import { createAndroidMcpTools } from '../lib/mcp/builtin/android-tools.js';
import { mcpBuiltinToolEncodedLength, MCP_BUILTIN_TOOL_NAME_LIMIT } from '../lib/mcp/mcp-tool-names.js';

const WS = '/projects/app';
const PKG = 'com.example.app';
const EMU = 'emulator-5554';
const POOL = '192.168.1.11:5555';
const OWNER = 'mcp:chatA';
const SECRET = 'hunter2-secret';

const attr = (value) => String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
function node({ cls = 'android.widget.TextView', text = '', hint = '', id = '', click = false, password = false, focused = false, scrollable = false, bounds = [0, 0, 100, 100] } = {}, children = '') {
  const [x1, y1, x2, y2] = bounds;
  const open = `<node text="${attr(text)}" ${hint ? `hint="${attr(hint)}" ` : ''}resource-id="${id}" class="${cls}" package="${PKG}" content-desc="" checkable="false" checked="false" clickable="${click}" enabled="true" focused="${focused}" scrollable="${scrollable}" password="${password}" selected="false" bounds="[${x1},${y1}][${x2},${y2}]"`;
  return children ? `${open}>${children}</node>` : `${open} />`;
}
const button = (text, y, extra = {}) => node({ cls: 'android.widget.Button', text, click: true, bounds: [0, y, 1080, y + 100], ...extra });
const dump = (body, rotation = 0) => `<?xml version="1.0"?><hierarchy rotation="${rotation}">${node({ cls: 'android.widget.FrameLayout', bounds: [0, 0, 1080, 2400] }, body)}</hierarchy>`;

const block = (index, hash, title, pkg, type, extra = []) => [
  `  Window #${index} Window{${hash} u0 ${title}}:`,
  `    mOwnerUid=10100 package=${pkg} appop=NONE`,
  `    mAttrs={(0,0)(fillxfill) ty=${type}}`,
  ...extra,
  `    mHasSurface=true`,
].join('\n');
/** `ime` is the content top of a shown keyboard. */
const windows = ({ ime = null, hash = 'abc1' } = {}) => [
  block(0, hash, `${PKG}/${PKG}.Main`, PKG, 'BASE_APPLICATION'),
  ...(ime === null ? [] : [block(1, 'eee1', 'InputMethod', 'com.kb', 'INPUT_METHOD', [
    `    Frames: parent=[0,0][1080,2400] frame=[0,100][1080,2400]`,
    `    mGivenContentInsets=[0,${ime - 100}][0,0]`,
  ])]),
  '', `  mCurrentFocus=Window{${hash} u0 ${PKG}/${PKG}.Main}`, '',
].join('\n');

function fixture(t, { serial = EMU, env = { CRETLI_GUI_USE_ENABLED: '1' } } = {}) {
  const world = {
    /** Returns the hierarchy of the current device state. */
    screen: () => dump(button('Continue', 500)),
    ime: null, hash: 'abc1', use: { state: 'free', reason: 'test' }, record: null,
    inputs: [],
    onInput: null, onDump: null,
  };
  const runner = async (_file, args, options) => {
    if (args.includes('uiautomator')) return world.onDump ? world.onDump(options) : Buffer.from(world.screen());
    if (args.includes('dumpsys')) return Buffer.from(windows({ ime: world.ime, hash: world.hash }));
    if (args[3] === 'input') {
      const command = args.slice(4);
      world.inputs.push(command);
      await world.onInput?.(command);
      return Buffer.from('');
    }
    throw new Error(`unexpected adb call ${args.join(' ')}`);
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'android-gui-actions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const devices = createDevicesService({ store: createDevicesStore({ file: path.join(dir, 'devices.json') }) });
  devices.create({ platform: 'android', kind: 'adb-wifi', port: 5555, testPool: true, name: 'Pool', host: '192.168.1.11', personal: false });
  const leases = createDeviceLeaseManager();
  const service = { async list() { return [{ serial, model: 'Device' }]; } };
  const fleet = createAndroidFleet({ devices, adbService: service, leases, getAdbPath: () => 'adb', classify: async () => world.use });
  const policy = createAndroidAccessPolicy({ fleet, classify: async () => world.use });
  const bindings = createGuiBindingRegistry();
  const emulator = { getManagedRecord: () => world.record };
  const actionEvents = createAndroidActionEvents();
  actionEvents.noteScreen(serial, { width: 1080, height: 2400 });
  const tools = Object.fromEntries(createAndroidMcpTools({ service, emulator, runner, getAdbPath: () => 'adb', policy, fleet, leases, env, guiBindings: bindings, guiRefs: createGuiRefRegistry(), actionEvents }).map((tool) => [tool.name, tool]));
  const key = { workspace: WS, chatId: 'chatA', serial };
  leases.acquire(serial, OWNER, { ttlMs: 60_000 });
  bindings.publish({ ...key, package: PKG });
  const call = (name, args = {}, { chatId = 'chatA', signal = null } = {}) => tools[name].handler({ serial, package: PKG, ...args }, { session: { workspaceFolder: WS, chatId }, signal });
  const refOf = async (label, role) => {
    const result = await call('android_find', { query: label });
    return result.structuredContent.elements.find((e) => e.label === label && (!role || e.role === role)).id;
  };
  return { world, tools, call, refOf, leases, bindings, key, serial, devices, fleet, actionEvents };
}

const assertRefused = (result, code) => {
  assert.equal(result.isError, true, result.content[0].text);
  assert.equal(result.structuredContent.code, code, result.content[0].text);
  assert.equal(result.structuredContent.ok, false);
};
const assertDispatched = (result) => {
  assert.equal(result.isError, false, result.content[0].text);
  validateResult(result.structuredContent);
  assert.equal(result.structuredContent.status, 'dispatched');
};

/** A form with one field whose value and focus follow the input it gets. */
function form(world, { value = '', hint = '', hintAttr = false, password = false } = {}) {
  const state = { value, focused: false };
  world.screen = () => dump(
    node({ cls: 'android.widget.TextView', text: 'Email', bounds: [0, 0, 1080, 90] })
    + node({ cls: 'android.widget.EditText', text: state.value || hint, hint: hintAttr ? hint : '', id: `${PKG}:id/email`, click: true, focused: state.focused, password, bounds: [0, 100, 1080, 200] }),
  );
  world.onInput = ([kind, ...rest]) => {
    if (kind === 'tap') state.focused = true;
    if (kind === 'keyevent') state.value = state.value.slice(0, Math.max(0, state.value.length - (rest.length - 1)));
    if (kind === 'text') state.value += rest[0].slice(1, -1).replaceAll('%s', ' ');
  };
  return state;
}

test('tap by ref hits the current bounds and the used ref must be read again', async (t) => {
  const f = fixture(t);
  const ref = await f.refOf('Continue');
  // The layout moved (keyboard resize, a banner): the current position is used.
  f.world.screen = () => dump(button('Continue', 900));
  assertDispatched(await f.call('android_tap', { ref }));
  assert.deepEqual(f.world.inputs, [['tap', '540', '950']]);
  assertRefused(await f.call('android_tap', { ref }), 'stale-view');
  assert.equal(f.world.inputs.length, 1);
});

test('ref taps, fills and scrolls are shown in the live view without the typed text', async (t) => {
  const { world, call, refOf, actionEvents } = fixture(t);
  const phases = () => actionEvents.read(EMU, { workspace: WS });
  assertDispatched(await call('android_tap', { ref: await refOf('Continue') }));
  form(world);
  const field = (await call('android_read', {})).structuredContent.elements.find((e) => e.role === 'textbox' || e.actions?.includes('fill'));
  assertDispatched(await call('android_fill', { ref: field.id, text: SECRET }));
  const events = actionEvents.read(EMU, { workspace: WS });
  const started = events.filter((e) => e.phase === 'start');
  assert.deepEqual([started[0].tool, started[0].kind, started[0].actor], ['android_tap', 'tap', 'agent']);
  assert.ok(started[0].box && started[0].point.y > started[0].box.y && started[0].point.y < started[0].box.y + started[0].box.h);
  const text = started.at(-1);
  assert.deepEqual([text.tool, text.kind, text.length], ['android_fill', 'text', SECRET.length]);
  assert.equal(events.filter((e) => e.phase === 'result').length, started.length);
  assert.equal(JSON.stringify(events).includes(SECRET), false);
  assert.deepEqual(actionEvents.read(EMU, { workspace: '/projects/other' }), []);

  scrollable(world, Array.from({ length: 9 }, (_, i) => `item-${i}.`));
  const swipes = world.inputs.length, seen = phases().length;
  await call('android_scroll', { query: 'item-4.' });
  const scrolls = phases().slice(seen);
  assert.deepEqual(scrolls.map((e) => `${e.tool}:${e.kind}:${e.phase}`), Array(world.inputs.length - swipes).fill(['android_scroll:scroll:start', 'android_scroll:scroll:result']).flat());
  assert.ok(scrolls[0].from.y > scrolls[0].to.y);

  const failing = form(world);
  assert.equal(failing.value, '');
  const target = (await call('android_read', {})).structuredContent.elements.find((e) => e.role === 'textbox' || e.actions?.includes('fill'));
  world.onInput = async () => { throw Object.assign(new Error(SECRET), { code: 'adb-failed' }); };
  const failed = await call('android_fill', { ref: target.id, text: SECRET });
  assert.equal(failed.structuredContent.status, 'unknown');
  assert.deepEqual([phases().at(-1).phase, phases().at(-1).error], ['error', 'adb-failed']);
  assert.equal(JSON.stringify(phases()).includes(SECRET), false);
});

test('ref and coordinates cannot be mixed, coordinates keep working', async (t) => {
  const f = fixture(t);
  const ref = await f.refOf('Continue');
  await assert.rejects(() => f.call('android_tap', { ref, x: 1, y: 1 }), { code: 'invalid-input' });
  assert.deepEqual(f.world.inputs, []);
  assert.equal((await f.call('android_tap', { x: 3, y: 4 })).content[0].text, 'Tap sent');
  assert.deepEqual(f.world.inputs, [['tap', '3', '4']]);
});

test('with GUI Use off the tap tool keeps its schema and the new tools send nothing', async (t) => {
  const f = fixture(t, { env: {} });
  assert.deepEqual(f.tools.android_tap.inputSchema.required, ['serial', 'x', 'y']);
  assert.equal(f.tools.android_tap.description, 'Cretli Android device tools: Tap device pixel coordinates.');
  assert.equal(f.tools.android_tap.inputSchema.properties.ref, undefined);
  await assert.rejects(() => f.call('android_tap', { ref: 'gui_x' }), { code: 'invalid-input' });
  for (const name of ['android_fill', 'android_wait', 'android_scroll']) {
    assertRefused(await f.call(name, { ref: 'gui_x', text: 'a', query: 'a' }), 'feature-disabled');
  }
  assert.deepEqual(f.world.inputs, []);
  await f.call('android_tap', { x: 1, y: 2 });
  await f.call('android_text', { text: 'ok' });
  assert.deepEqual(f.world.inputs, [['tap', '1', '2'], ['text', "'ok'"]]);
});

test('changed, rotated, foreign and unknown refs send nothing', async (t) => {
  const f = fixture(t);
  let ref = await f.refOf('Continue');
  assertRefused(await f.call('android_tap', { ref: 'gui_nope' }), 'unknown-ref');
  f.world.screen = () => dump(button('Delete account', 500));
  assertRefused(await f.call('android_tap', { ref }), 'element-not-found');
  f.world.screen = () => dump(button('Continue', 500), 1);
  assertRefused(await f.call('android_tap', { ref }), 'stale-view');
  f.world.screen = () => dump(button('Continue', 500));
  f.world.hash = 'abc2';
  assertRefused(await f.call('android_tap', { ref }), 'stale-view');
  f.world.hash = 'abc1';
  ref = await f.refOf('Continue');
  f.bindings.publish({ workspace: WS, chatId: 'chatB', serial: EMU, package: PKG });
  f.leases.release(EMU, OWNER);
  f.leases.acquire(EMU, 'mcp:chatB');
  assertRefused(await f.call('android_tap', { ref }, { chatId: 'chatB' }), 'foreign-scope');
  assert.deepEqual(f.world.inputs, []);
});

test('duplicates are ambiguous, whether they were there at read time or appeared later', async (t) => {
  const f = fixture(t);
  f.world.screen = () => dump(button('Delete', 100) + button('Delete', 300));
  const found = await f.call('android_find', { query: 'Delete' });
  for (const ref of found.structuredContent.matches) assertRefused(await f.call('android_tap', { ref }), 'ambiguous-element');
  // One of them left: the ref still does not say which one it meant.
  f.world.screen = () => dump(button('Delete', 100));
  assertRefused(await f.call('android_tap', { ref: found.structuredContent.matches[0] }), 'ambiguous-element');
  assertRefused(await f.call('android_tap', { ref: found.structuredContent.matches[1] }), 'ambiguous-element');
  const single = await f.refOf('Delete');
  f.world.screen = () => dump(button('Delete', 100) + button('Delete', 300));
  assertRefused(await f.call('android_tap', { ref: single }), 'ambiguous-element');
  assert.deepEqual(f.world.inputs, []);
});

test('a late duplicate is ambiguous also when it moves the original, and a moved element is not tapped', async (t) => {
  const f = fixture(t);
  const title = node({ text: 'Title', bounds: [0, 0, 1080, 90] });
  const ref = await f.refOf('Continue');
  // Neither copy is where the element was read.
  f.world.screen = () => dump(title + button('Continue', 500) + button('Continue', 700));
  assertRefused(await f.call('android_tap', { ref }), 'ambiguous-element');
  // A single element at another place is not taken for the one that was read.
  f.world.screen = () => dump(title + button('Continue', 500));
  assertRefused(await f.call('android_tap', { ref }), 'element-not-found');
  assert.deepEqual(f.world.inputs, []);
});

test('a recycled list row is not mistaken for the one that was read', async (t) => {
  const f = fixture(t);
  const list = (names) => dump(node({ cls: 'androidx.recyclerview.widget.RecyclerView', scrollable: true, bounds: [0, 0, 1080, 2000] },
    names.map((name, i) => node({ cls: 'android.widget.LinearLayout', bounds: [0, i * 200, 1080, i * 200 + 200] },
      node({ text: name, bounds: [0, i * 200, 500, i * 200 + 200] })
      + node({ cls: 'android.widget.Button', text: 'Remove', click: true, bounds: [600, i * 200, 1080, i * 200 + 200] }))).join('')));
  f.world.screen = () => list(['Alice', 'Bob']);
  const refs = (await f.call('android_find', { query: 'Remove' })).structuredContent.matches;
  assert.equal(refs.length, 2);
  f.world.screen = () => list(['Carol', 'Dan']);
  assertRefused(await f.call('android_tap', { ref: refs[0] }), 'element-not-found');
  assert.deepEqual(f.world.inputs, []);
  f.world.screen = () => list(['Alice', 'Bob']);
  assertDispatched(await f.call('android_tap', { ref: (await f.call('android_find', { query: 'Remove' })).structuredContent.matches[1] }));
  assert.deepEqual(f.world.inputs, [['tap', '840', '300']]);
});

test('an element under the keyboard is not tapped', async (t) => {
  const f = fixture(t);
  f.world.screen = () => dump(button('Send', 1800) + button('Top', 200));
  const send = await f.refOf('Send');
  f.world.ime = 1500;
  assert.equal(inspectWindows(windows({ ime: 1500 }), PKG).imeTop, 1500);
  assert.equal(inspectWindows(windows(), PKG).imeTop, null);
  assertRefused(await f.call('android_tap', { ref: send }), 'unsupported-window');
  assert.deepEqual(f.world.inputs, []);
  assertDispatched(await f.call('android_tap', { ref: await f.refOf('Top') }));
});

test('fill focuses, replaces the value and never returns it', async (t) => {
  const f = fixture(t);
  const state = form(f.world, { value: 'old@example.com' });
  const ref = await f.refOf('id:email', 'textbox');
  const result = await f.call('android_fill', { ref, text: 'new user@example.com' });
  assertDispatched(result);
  assert.equal(state.value, 'new user@example.com');
  assert.deepEqual(f.world.inputs.map(([kind]) => kind), ['tap', 'keyevent', 'text']);
  for (const value of ['old@', 'new']) assert.ok(!JSON.stringify(result).includes(value));
});

test('fill types into an empty field that shows its hint without deleting', async (t) => {
  const f = fixture(t);
  const state = form(f.world, { hint: 'you@host', hintAttr: true });
  assertDispatched(await f.call('android_fill', { ref: await f.refOf('you@host', 'textbox'), text: 'a@b' }));
  assert.equal(state.value, 'a@b');
  assert.deepEqual(f.world.inputs.map(([kind]) => kind), ['tap', 'text']);
});

test('fill replaces a value in a field with a hint', async (t) => {
  const f = fixture(t);
  const state = form(f.world, { value: 'old', hint: 'you@host', hintAttr: true });
  assertDispatched(await f.call('android_fill', { ref: await f.refOf('you@host', 'textbox'), text: 'a@b' }));
  assert.equal(state.value, 'a@b');
});

/** Nothing may be typed when the field was not proven empty. */
const assertNotTyped = (f, result) => {
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, { schemaVersion: 1, status: 'unknown', code: 'action-unavailable' });
  assert.ok(!f.world.inputs.some(([kind]) => kind === 'text'));
};

test('fill types nothing when the field refuses deletion', async (t) => {
  const f = fixture(t);
  const state = form(f.world, { value: 'locked-value' });
  const react = f.world.onInput;
  f.world.onInput = (command) => (command[0] === 'keyevent' ? undefined : react(command));
  assertNotTyped(f, await f.call('android_fill', { ref: await f.refOf('id:email', 'textbox'), text: 'new' }));
  assert.equal(state.value, 'locked-value');
});

test('fill does not take unexplained text for a hint', async (t) => {
  const f = fixture(t);
  // Without a hint attribute a placeholder cannot be told apart from a value.
  const state = form(f.world, { hint: 'you@host' });
  assertNotTyped(f, await f.call('android_fill', { ref: await f.refOf('id:email', 'textbox'), text: 'a@b' }));
  assert.equal(state.value, '');
});

test('fill waits for a dump that lags behind the deletion', async (t) => {
  const f = fixture(t);
  const state = form(f.world, { value: 'old' });
  const ref = await f.refOf('id:email', 'textbox');
  const react = f.world.onInput, screen = f.world.screen;
  let stale = null, lag = 0;
  f.world.onInput = (command) => {
    if (command[0] === 'keyevent') { stale = screen(); lag = 2; }
    react(command);
  };
  f.world.screen = () => (lag-- > 0 ? stale : screen());
  assertDispatched(await f.call('android_fill', { ref, text: 'new' }));
  assert.equal(state.value, 'new');
  assert.equal(f.world.inputs.filter(([kind]) => kind === 'keyevent').length, 1);
});

test('fill refuses passwords and non-printable text before any input', async (t) => {
  const f = fixture(t);
  form(f.world, { value: SECRET, password: true });
  const found = await f.call('android_find', { query: 'email' });
  const field = found.structuredContent.elements.find((e) => e.state.password);
  assertRefused(await f.call('android_fill', { ref: field.id, text: 'x' }), 'action-unavailable');
  for (const text of ['', 'zażółć', 'a\nb', 'x'.repeat(513)]) await assert.rejects(() => f.call('android_fill', { ref: field.id, text }), { code: 'invalid-text' });
  assert.deepEqual(f.world.inputs, []);
});

test('a failure after the first input is unknown and nothing more is typed or leaked', async (t) => {
  const f = fixture(t);
  const state = form(f.world);
  const ref = await f.refOf('id:email', 'textbox');
  // The lease is lost right after the focusing tap.
  f.world.onInput = () => { state.focused = true; f.leases.release(EMU, OWNER); };
  const result = await f.call('android_fill', { ref, text: 'private-value' });
  assert.equal(result.isError, true);
  validateResult(result.structuredContent);
  assert.equal(result.structuredContent.status, 'unknown');
  assert.equal(result.structuredContent.code, 'access-denied');
  assert.ok(!JSON.stringify(result).includes('private-value'));
  assert.deepEqual(f.world.inputs.map(([kind]) => kind), ['tap']);
});

test('lost permission, lease, generation or a Live takeover: no input reaches the device', async (t) => {
  /** Each change happens while the action dumps the screen, the latest possible moment. */
  const cases = [
    ['access-denied', (f) => f.leases.release(f.serial, OWNER)],
    ['access-denied', (f) => f.bindings.revoke(f.key)],
    ['stale-generation', (f) => { f.world.record = { generation: 7 }; }],
    ['target-busy', (f) => { f.world.use = { state: 'busy', reason: 'foreground-app' }; }, POOL],
    ['target-unavailable', (f) => { f.world.use = { state: 'locked', reason: 'keyguard-secure' }; }, POOL],
  ];
  for (const [code, change, serial] of cases) {
    const f = fixture(t, { serial });
    const ref = await f.refOf('Continue');
    f.world.onDump = () => { change(f); return Buffer.from(f.world.screen()); };
    assertRefused(await f.call('android_tap', { ref }), code);
    assert.deepEqual(f.world.inputs, [], code);
  }
});

test('a Live takeover while the action waits for the device sends nothing', async (t) => {
  const f = fixture(t, { serial: POOL });
  const ref = await f.refOf('Continue');
  // The classifier runs before the device slot, where Live can still take over.
  let taken = false;
  Object.defineProperty(f.world, 'use', { get() {
    if (!taken) {
      taken = true;
      f.leases.release(POOL, OWNER);
      f.leases.acquire(POOL, 'live:human');
      f.leases.release(POOL, 'live:human');
      f.leases.acquire(POOL, OWNER);
    }
    return { state: 'free', reason: 'test' };
  } });
  const result = await f.call('android_tap', { ref }).catch((error) => error);
  assert.equal(result.structuredContent?.code ?? result.code, 'stale-view', result.message);
  assert.deepEqual(f.world.inputs, []);
});

test('Live cannot take a device whose slot an action holds, and the action then sends nothing', async (t) => {
  const f = fixture(t, { serial: POOL });
  const ref = await f.refOf('Continue');
  let tried = false;
  f.world.onDump = () => {
    f.leases.release(POOL, OWNER);
    assert.throws(() => f.leases.acquire(POOL, 'live:human'), { code: 'device-busy' });
    tried = true;
    return Buffer.from(f.world.screen());
  };
  assertRefused(await f.call('android_tap', { ref }), 'access-denied');
  assert.equal(tried, true);
  assert.deepEqual(f.world.inputs, []);
});

test('after human control an action needs a fresh screenshot and a read does not count', async (t) => {
  const f = fixture(t);
  f.leases.release(EMU, OWNER);
  f.leases.acquire(EMU, 'live:human');
  f.leases.release(EMU, 'live:human');
  f.leases.acquire(EMU, OWNER);
  const ref = await f.refOf('Continue');
  await assert.rejects(() => f.call('android_tap', { ref }), { code: 'state-verification-required' });
  await assert.rejects(() => f.call('android_scroll', { query: 'missing' }), { code: 'state-verification-required' });
  assert.deepEqual(f.world.inputs, []);
});

test('wait returns refs when the element appears and confirms that it left', async (t) => {
  const f = fixture(t);
  let reads = 0;
  f.world.screen = () => dump(++reads < 3 ? button('Loading', 100) : button('Done', 100));
  const appeared = await f.call('android_wait', { query: 'done', timeout_ms: 5000 });
  assert.equal(appeared.structuredContent.matched, true);
  const { matched: _m, matches, waitedMs: _w, ...snapshot } = appeared.structuredContent;
  validateSnapshot(snapshot);
  assertDispatched(await f.call('android_tap', { ref: matches[0] }));
  reads = 0;
  const gone = await f.call('android_wait', { query: 'loading', state: 'disappear', timeout_ms: 5000 });
  assert.equal(gone.structuredContent.matched, true);
});

test('wait ends at its deadline, also with an empty view or a hung dump, and on cancel', async (t) => {
  const f = fixture(t);
  let started = Date.now();
  assertRefused(await f.call('android_wait', { query: 'never', timeout_ms: 1000 }), 'timeout');
  assert.ok(Date.now() - started < 3000);
  // An empty tree proves no absence.
  f.world.screen = () => '<hierarchy rotation="0"></hierarchy>';
  assertRefused(await f.call('android_wait', { query: 'never', state: 'disappear', timeout_ms: 1000 }), 'timeout');
  f.world.onDump = () => new Promise(() => {});
  started = Date.now();
  assertRefused(await f.call('android_wait', { query: 'never', timeout_ms: 1000 }), 'timeout');
  assert.ok(Date.now() - started < 3000);
  const controller = new AbortController();
  f.world.onDump = null;
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(() => f.call('android_wait', { query: 'never', timeout_ms: 30_000 }, { signal: controller.signal }), { code: 'adb-cancelled' });
  assert.deepEqual(f.leases.stats(), { active: 0, queued: 0, running: [] });
});

test('wait stops at once when the lease is lost or a person took over between polls', async (t) => {
  for (const [code, change] of [
    ['access-denied', (f) => f.leases.release(EMU, OWNER)],
    ['stale-view', (f) => {
      f.leases.release(EMU, OWNER);
      f.leases.acquire(EMU, 'live:human');
      f.leases.release(EMU, 'live:human');
      f.leases.acquire(EMU, OWNER);
    }],
  ]) {
    const f = fixture(t);
    let changed = false;
    // Scheduled from the first dump, so it runs in the pause after that observation.
    f.world.onDump = () => {
      if (!changed) { changed = true; setTimeout(() => change(f), 100); }
      return Buffer.from(f.world.screen());
    };
    const started = Date.now();
    assertRefused(await f.call('android_wait', { query: 'never', timeout_ms: 10_000 }), code);
    assert.ok(Date.now() - started < 3000);
  }
});

test('input that hangs past the deadline is an unknown outcome and is not repeated', async (t) => {
  const f = fixture(t);
  const ref = await f.refOf('Continue');
  f.world.onInput = () => new Promise(() => {});
  const result = await f.call('android_tap', { ref, timeout_ms: 1000 });
  assert.deepEqual(result.structuredContent, { schemaVersion: 1, status: 'unknown', code: 'timeout' });
  assert.equal(result.isError, true);
  assert.equal(f.world.inputs.length, 1);
});

/** A list that shows three rows and moves by one row per swipe. */
function scrollable(world, names) {
  let top = 0;
  world.screen = () => dump(node({ cls: 'androidx.recyclerview.widget.RecyclerView', scrollable: true, bounds: [0, 0, 1080, 2000] },
    names.slice(top, top + 3).map((name, i) => button(name, i * 200)).join('')));
  world.onInput = ([kind, , y1, , y2]) => {
    if (kind === 'swipe') top = Math.max(0, Math.min(names.length - 3, top + (Number(y1) > Number(y2) ? 1 : -1)));
  };
}

test('scroll finds the element within the step limit and returns a usable ref', async (t) => {
  const f = fixture(t);
  scrollable(f.world, Array.from({ length: 20 }, (_, i) => `item-${i}.`));
  const found = await f.call('android_scroll', { query: 'item-5.' });
  assert.equal(found.structuredContent.scrolled, 3);
  assert.deepEqual(f.world.inputs[0], ['swipe', '540', '1500', '540', '500', '300']);
  assertDispatched(await f.call('android_tap', { ref: found.structuredContent.matches[0] }));
  f.world.inputs.length = 0;
  const limited = await f.call('android_scroll', { query: 'item-19.', max_steps: 2 });
  assertRefused(limited, 'element-not-found');
  assert.equal(limited.structuredContent.scrolled, 2);
  assert.equal(f.world.inputs.length, 2);
  await assert.rejects(() => f.call('android_scroll', { query: 'x', max_steps: 11 }), { code: 'invalid-max-steps' });
});

test('scroll stops at the end of the content and on a lost lease', async (t) => {
  const f = fixture(t);
  scrollable(f.world, ['a', 'b', 'c', 'd']);
  const end = await f.call('android_scroll', { query: 'missing' });
  assertRefused(end, 'element-not-found');
  assert.equal(end.structuredContent.scrolled, 2);
  f.world.inputs.length = 0;
  f.world.onDump = () => { f.leases.release(EMU, OWNER); return Buffer.from(f.world.screen()); };
  assertRefused(await f.call('android_scroll', { query: 'missing' }), 'access-denied');
  assert.deepEqual(f.world.inputs, []);
});

test('new tool names fit the bridge limit', (t) => {
  const f = fixture(t);
  for (const name of ['android_fill', 'android_wait', 'android_scroll']) {
    assert.ok(mcpBuiltinToolEncodedLength(name) <= MCP_BUILTIN_TOOL_NAME_LIMIT, name);
    assert.equal(f.tools[name].readOnly, name === 'android_wait');
  }
});

/** A screen with a button whose tap shows the next screen. */
function saving(world, { after = () => button('Saved', 500) + button('Open report', 700) } = {}) {
  let tapped = false;
  world.screen = () => dump(tapped ? after() : button('Save', 500) + button('Cancel', 900));
  world.onInput = () => { tapped = true; };
}
const effectOf = (result) => {
  assert.equal(result.isError, false, result.content[0].text);
  validateResult(result.structuredContent);
  return result.structuredContent;
};
const labels = (elements) => elements.map((element) => element.label);

test('tap with expect is confirmed with the added, changed and removed elements', async (t) => {
  const f = fixture(t);
  saving(f.world);
  const result = effectOf(await f.call('android_tap', { ref: await f.refOf('Save'), expect: { query: 'Open report' } }));
  assert.equal(result.status, 'confirmed');
  assert.ok(labels(result.effect.changes.added).includes('Open report'), JSON.stringify(result.effect));
  assert.deepEqual(labels(result.effect.changes.changed), ['Saved']);
  assert.deepEqual(labels(result.effect.changes.removed), ['Cancel']);
  assert.equal(f.world.inputs.length, 1);
  // A ref from the changes is usable.
  assertDispatched(await f.call('android_tap', { ref: result.effect.changes.added.find((e) => e.label === 'Open report').id }));
});

test('an unmet expect times out as unknown and the input is not repeated', async (t) => {
  const f = fixture(t);
  const result = effectOf(await f.call('android_tap', { ref: await f.refOf('Continue'), expect: { query: 'Never' }, timeout_ms: 1500 }));
  assert.equal(result.status, 'unknown');
  assert.equal(result.code, 'timeout');
  assert.equal(result.effect.met, false);
  assert.equal(f.world.inputs.length, 1);
});

test('a condition that already held is only dispatched', async (t) => {
  const f = fixture(t);
  const result = effectOf(await f.call('android_tap', { ref: await f.refOf('Continue'), expect: { query: 'Continue' } }));
  assert.equal(result.status, 'dispatched');
  assert.equal(result.effect.heldBefore, true);
});

test('another window after the action gives a full view instead of changes', async (t) => {
  const f = fixture(t);
  saving(f.world);
  const press = f.world.onInput;
  f.world.onInput = (command) => { press(command); f.world.hash = 'def2'; };
  const result = effectOf(await f.call('android_tap', { ref: await f.refOf('Save'), expect: { query: 'Saved' } }));
  assert.equal(result.status, 'confirmed');
  assert.equal(result.effect.fullRead, 'window-changed');
  assert.equal(result.effect.changes, undefined);
  validateSnapshot(result.effect.view);
});

test('a Live takeover during the wait is unknown, returns no content and needs a screenshot', async (t) => {
  const f = fixture(t);
  const ref = await f.refOf('Continue');
  f.world.onInput = () => setTimeout(() => { f.leases.release(f.serial, OWNER); f.leases.acquire(f.serial, 'live:human'); }, 50);
  const result = effectOf(await f.call('android_tap', { ref, expect: { query: 'Never' } }));
  assert.equal(result.status, 'unknown');
  assert.equal(result.effect.view, undefined);
  assert.equal(result.effect.changes, undefined);
  assert.equal(f.world.inputs.length, 1);
  f.leases.release(f.serial, 'live:human');
  f.leases.acquire(f.serial, OWNER, { ttlMs: 60_000 });
  const fresh = await f.refOf('Continue');
  await assert.rejects(() => f.call('android_tap', { ref: fresh }), { code: 'state-verification-required' });
  assert.equal(f.world.inputs.length, 1);
});

test('fill with expect reports changes without the typed value or values echoed elsewhere', async (t) => {
  const f = fixture(t);
  const state = form(f.world, { value: SECRET });
  const screen = f.world.screen;
  const typed = 'fresh-typed-value';
  // The page echoes the old and the new value in ordinary text.
  f.world.screen = () => screen().replace('</hierarchy>', '').replace(/<\/node><\/hierarchy>$|<\/node>$/, '')
    + node({ text: state.value === typed ? `Saved ${typed}` : `Editing ${SECRET}`, bounds: [0, 300, 1080, 400] }) + '</node></hierarchy>';
  const ref = await f.refOf('id:email', 'textbox');
  const result = effectOf(await f.call('android_fill', { ref, text: typed, expect: { query: 'Email' }, timeout_ms: 5000 }));
  const text = JSON.stringify(result);
  assert.ok(!text.includes(typed) && !text.includes(SECRET), text);
});

test('an invalid expect sends nothing', async (t) => {
  const f = fixture(t);
  const ref = await f.refOf('Continue');
  assertRefused(await f.call('android_tap', { ref, expect: { query: '' } }), 'invalid-contract');
  await assert.rejects(() => f.call('android_tap', { x: 1, y: 1, expect: { query: 'a' } }), { code: 'invalid-input' });
  assert.deepEqual(f.world.inputs, []);
});

test('android_read since returns changes, or a full read when the base is lost', async (t) => {
  const f = fixture(t);
  const read = async (args) => effectlessRead(await f.call('android_read', args));
  const first = await read({ remember: true });
  assert.ok(first.baseline);
  f.world.screen = () => dump(button('Continue', 500) + button('Retry', 700));
  const changed = await read({ since: first.baseline });
  assert.deepEqual(labels(changed.changes.added), ['Retry']);
  assert.equal(changed.elements, undefined);
  f.world.hash = 'def2';
  const lost = await read({ since: changed.baseline });
  assert.equal(lost.fullRead, 'window-changed');
  assert.ok(lost.elements.length);
  assert.equal((await read({ since: first.baseline })).fullRead, 'no-base');
  // A takeover changes the access stamp.
  const before = await read({ remember: true });
  f.leases.release(f.serial, OWNER);
  f.leases.acquire(f.serial, 'live:human');
  f.leases.release(f.serial, 'live:human');
  f.leases.acquire(f.serial, OWNER, { ttlMs: 60_000 });
  assert.equal((await read({ since: before.baseline })).fullRead, 'access-changed');
});

test('with GUI Use off an expect or since reaches no device', async (t) => {
  const f = fixture(t, { env: {} });
  for (const [name, args] of [['android_read', { remember: true }], ['android_fill', { ref: 'gui_x', text: 'a', expect: { query: 'a' } }]]) {
    assertRefused(await f.call(name, args), 'feature-disabled');
  }
  assert.deepEqual(f.world.inputs, []);
});

function effectlessRead(result) {
  assert.equal(result.isError, false, result.content[0].text);
  return result.structuredContent;
}

test('a binding or access change that is undone still gives a full read', async (t) => {
  const f = fixture(t, { serial: POOL });
  const read = async (args) => effectlessRead(await f.call('android_read', args));
  const [entry] = f.devices.store.list();
  let { baseline } = await read({ remember: true });
  const undone = [
    ['binding', () => { f.bindings.revoke(f.key); f.bindings.publish({ ...f.key, package: PKG }); }],
    ['test pool', () => { for (const testPool of [false, true]) f.devices.update(entry.id, { testPool }); }],
    ['timed release', () => { f.fleet.openRelease(entry.id, 5); f.fleet.closeRelease(entry.id); }],
    ['permanent release', () => { f.fleet.openRelease(entry.id, { permanent: true }); f.fleet.closeRelease(entry.id); }],
  ];
  for (const [name, change] of undone) {
    change();
    const next = await read({ since: baseline });
    assert.equal(next.fullRead, 'access-changed', name);
    assert.ok(next.elements.length, name);
    baseline = next.baseline;
  }
  f.devices.update(entry.id, { notes: 'unrelated' });
  assert.ok((await read({ since: baseline })).changes, 'an unrelated edit keeps the base');
});
