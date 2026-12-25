// android_read / android_find: the real fleet, access policy, lease manager and
// binding registry over a fake adb. No device or ADB process is touched.
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAndroidAccessPolicy } from '../lib/android/access-policy.js';
import { createDeviceLeaseManager } from '../lib/android/device-lease.js';
import { createAndroidFleet } from '../lib/android/fleet.js';
import { createGuiBindingRegistry } from '../lib/android/gui-binding.js';
import { buildGuiItems } from '../lib/android/gui-view.js';
import { inspectWindows } from '../lib/android/gui-window.js';
import { parseUiTree } from '../lib/android/test-flow.js';
import { createDevicesService } from '../lib/devices/service.js';
import { createDevicesStore } from '../lib/devices/store.js';
import { validateSnapshot } from '../lib/gui-use/contract.js';
import { createGuiRefRegistry } from '../lib/gui-use/refs.js';
import { createAndroidMcpTools } from '../lib/mcp/builtin/android-tools.js';

const WS = '/projects/app';
const PKG = 'com.example.app';
const EMU = 'emulator-5554';
const POOL = '192.168.1.11:5555';
const OWNER = 'mcp:chatA';
const SECRET = 'hunter2-secret';
const TYPED = 'john.doe@example.com';

const attr = (value) => String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
/** One dump node; `children` is already serialized XML. */
function node({ cls = 'android.view.View', text = '', desc = '', id = '', pkg = PKG, click = false, password = false, bounds = '[0,0][100,100]', enabled = true, extra = '' } = {}, children = '') {
  const open = `<node index="0" text="${attr(text)}" resource-id="${id}" class="${cls}" package="${pkg}" content-desc="${attr(desc)}" checkable="false" checked="false" clickable="${click}" enabled="${enabled}" focusable="false" focused="false" scrollable="false" long-clickable="false" password="${password}" selected="false" bounds="${bounds}"${extra}`;
  return children ? `${open}>${children}</node>` : `${open} />`;
}
const dump = (body) => `<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0">${body}</hierarchy>UI hierchary dumped to: /dev/tty\n`;

const FORM = node({ cls: 'android.widget.FrameLayout', bounds: '[0,0][1080,2400]' },
  node({ cls: 'android.widget.TextView', text: 'Sign in > now', bounds: '[0,0][1080,100]' })
  // Compose button: a clickable View whose caption is a child.
  + node({ click: true, bounds: '[0,500][1080,600]' }, node({ cls: 'android.widget.TextView', text: 'Continue', bounds: '[10,510][200,590]' }))
  + node({ cls: 'android.widget.EditText', text: TYPED, desc: TYPED, id: `${PKG}:id/email`, click: true, bounds: '[0,100][1080,200]' },
    node({ cls: 'android.widget.TextView', text: 'Email', bounds: '[0,100][200,140]' }))
  + node({ cls: 'android.widget.EditText', text: SECRET, desc: SECRET, id: `${PKG}:id/password`, password: true, click: true, bounds: '[0,200][1080,300]' },
    node({ cls: 'android.widget.TextView', text: SECRET, bounds: '[0,200][200,240]' }))
  // The typed value echoed by ordinary widgets.
  + node({ cls: 'android.widget.TextView', text: `Signing in as ${TYPED}`, bounds: '[0,300][1080,400]' })
  + node({ cls: 'android.widget.TextView', desc: SECRET, id: `${PKG}:id/echo`, click: true, bounds: '[0,400][1080,450]' }));

const windowBlock = (index, hash, title, pkg, type, visible = true) => [
  `  Window #${index} Window{${hash} u0 ${title}}:`,
  `    mDisplayId=0 rootTaskId=1 mSession=Session{1 2:u0a1}`,
  `    mOwnerUid=10100 showForAllUsers=false package=${pkg} appop=NONE`,
  `    mAttrs={(0,0)(fillxfill) ty=${type} fmt=TRANSLUCENT}`,
  `    mHasSurface=${visible} isReadyForDisplay()=${visible}`,
].join('\n');
function windows({ focus = `${PKG}/${PKG}.Main`, pkg = PKG, type = 'BASE_APPLICATION', hash = 'abc1', extra = [] } = {}) {
  return ['WINDOW MANAGER WINDOWS (dumpsys window windows)', windowBlock(0, 'fff0', 'StatusBar', 'com.android.systemui', 'STATUS_BAR'),
    ...extra, windowBlock(1, hash, focus, pkg, type), '', `  mCurrentFocus=Window{${hash} u0 ${focus}}`, ''].join('\n');
}

function fixture(t, { env = { CRETLI_GUI_USE_ENABLED: '1' }, serial = EMU, lease = true, bind = true } = {}) {
  const world = {
    xml: dump(FORM), windows: [windows()], use: { state: 'free', reason: 'test' }, record: null, calls: [], signals: [],
    /** Replaces the default `uiautomator dump` answer. */
    onDump: null,
  };
  let windowReads = 0;
  const runner = async (_file, args, options) => {
    world.calls.push(args);
    world.signals.push(options.signal);
    if (args.includes('monkey')) return Buffer.from('');
    if (args.includes('uiautomator')) return world.onDump ? world.onDump(options) : Buffer.from(world.xml);
    if (args.includes('dumpsys')) return Buffer.from(world.windows[Math.min(windowReads++, world.windows.length - 1)]);
    throw new Error(`unexpected adb call ${args.join(' ')}`);
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'android-gui-read-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const devices = createDevicesService({ store: createDevicesStore({ file: path.join(dir, 'devices.json') }) });
  devices.create({ platform: 'android', kind: 'adb-wifi', port: 5555, testPool: true, name: 'Pool', host: '192.168.1.11', personal: false });
  const leases = createDeviceLeaseManager();
  const service = { async list() { return [{ serial, model: 'Device' }]; } };
  const fleet = createAndroidFleet({ devices, adbService: service, leases, getAdbPath: () => 'adb', classify: async () => world.use });
  const checks = [];
  const policy = createAndroidAccessPolicy({ fleet, classify: async (_serial, options) => { checks.push([...options.allowPackages]); return world.use; } });
  const bindings = createGuiBindingRegistry();
  const refs = createGuiRefRegistry();
  const emulator = { getManagedRecord: () => world.record };
  const tools = Object.fromEntries(createAndroidMcpTools({ service, emulator, runner, getAdbPath: () => 'adb', policy, fleet, leases, env, guiBindings: bindings, guiRefs: refs }).map((tool) => [tool.name, tool]));
  const key = { workspace: WS, chatId: 'chatA', serial };
  if (lease) leases.acquire(serial, OWNER, { ttlMs: 60_000 });
  if (bind) bindings.publish({ ...key, package: PKG });
  const call = (name, args = {}, { session = {}, signal = null } = {}) => tools[name].handler({ serial, package: PKG, ...args }, { session: { workspaceFolder: WS, chatId: 'chatA', ...session }, signal });
  const dumps = () => world.calls.filter((args) => args.includes('uiautomator')).length;
  return { world, tools, call, leases, bindings, refs, checks, key, dumps, serial };
}

const contract = ({ structuredContent }) => {
  const { matches: _matches, ...snapshot } = structuredContent;
  return validateSnapshot(snapshot);
};
const assertNoSecrets = (value) => {
  const text = JSON.stringify(value);
  for (const secret of [SECRET, TYPED, 'hunter2', 'john.doe', '<node', '<hierarchy']) assert.ok(!text.includes(secret), `leaked ${secret}`);
};
const assertRefused = (result, code) => {
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, code, result.content[0].text);
  assert.equal(result.structuredContent.elements, undefined);
};

test('read keeps the hierarchy and strips field values, passwords and their echoes', async (t) => {
  const logged = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, level, (...args) => logged.push(args));
  const f = fixture(t);
  const published = [];
  const publish = f.refs.publish.bind(f.refs);
  t.mock.method(f.refs, 'publish', (scope, snapshot, keys) => { published.push({ scope, snapshot, keys: [...keys] }); return publish(scope, snapshot, keys); });
  for (const mode of ['text', 'wireframe']) {
    const result = await f.call('android_read', { mode });
    assert.equal(result.isError, false);
    contract(result);
    assertNoSecrets(result);
    const { elements, text, truncated, view } = result.structuredContent;
    assert.equal(truncated, false);
    assert.equal(view.partial, false);
    const button = elements.find((e) => e.label === 'Continue' && e.role === 'button');
    assert.deepEqual(button.actions, ['click']);
    assert.equal(elements.find((e) => e.label === 'Continue' && e.role === 'text').parentId, button.id);
    const email = elements.find((e) => e.role === 'textbox' && !e.state.password);
    assert.equal(email.label, 'Email');
    assert.deepEqual(email.actions, ['click', 'fill']);
    const password = elements.find((e) => e.state.password);
    assert.equal(password.label, 'id:password');
    assert.deepEqual(password.actions, ['click']);
    assert.ok(elements.every((e) => e.id.startsWith('gui_')));
    assert.equal(elements.every((e) => (mode === 'wireframe') === Boolean(e.bounds)), true);
    if (mode === 'text') assert.match(text, /textbox: Email \(value hidden\)/);
    else assert.equal(text, undefined);
  }
  assert.equal(published.length, 2);
  assertNoSecrets(published);
  assertNoSecrets(logged);
});

test('a hint is kept as the field label and an empty web input does not leak its description', () => {
  const xml = node({ cls: 'android.widget.EditText', text: 'Search', click: true, extra: ' hint="Search"' })
    + node({ cls: 'android.widget.EditText', desc: TYPED, id: `${PKG}:id/web`, click: true })
    + node({ cls: 'android.widget.TextView', text: TYPED });
  const { items } = buildGuiItems(parseUiTree(`<hierarchy>${xml}</hierarchy>`), { package: PKG });
  assert.deepEqual(items.map((item) => item.label), ['Search', 'id:web']);
  // A resource id built from a typed value must not survive in the label, name or ref key.
  const tagged = node({ cls: 'android.widget.EditText', text: TYPED }) + node({ text: 'Row', id: `row-${TYPED}`, click: true });
  assert.ok(!JSON.stringify(buildGuiItems(parseUiTree(`<hierarchy>${tagged}</hierarchy>`), { package: PKG })).includes(TYPED));
});

test('parseUiTree keeps nesting and refuses a dump it cannot account for', () => {
  const tree = parseUiTree(`<hierarchy rotation="1">${node({ text: 'a > b' }, node({ text: 'child' }))}</hierarchy>`);
  assert.equal(tree.rotation, '1');
  assert.equal(tree.roots[0].attrs.text, 'a > b');
  assert.equal(tree.roots[0].children[0].attrs.text, 'child');
  for (const broken of ['<hierarchy><node text="a"></hierarchy>', '<hierarchy><node text=a /></hierarchy>', '<hierarchy></node></hierarchy>']) {
    assert.throws(() => parseUiTree(broken), { code: 'ui-dump-failed' });
  }
});

test('find returns matches with their clickable parent and cannot probe values', async (t) => {
  const f = fixture(t);
  const found = await f.call('android_find', { query: 'contin' });
  contract(found);
  const { elements, matches } = found.structuredContent;
  assert.equal(matches.length, 2);
  assert.ok(matches.every((ref) => elements.some((e) => e.id === ref)));
  assert.equal(elements.find((e) => e.role === 'text').parentId, elements.find((e) => e.role === 'button').id);
  const byName = await f.call('android_find', { query: 'EMAIL' });
  assert.ok(byName.structuredContent.elements.some((e) => e.role === 'textbox' && e.actions.includes('fill')));
  for (const query of [SECRET, 'john.doe', 'hunter']) {
    const probe = await f.call('android_find', { query });
    assert.deepEqual(probe.structuredContent.matches, []);
    assertNoSecrets(probe.structuredContent.elements);
  }
  const limited = await f.call('android_find', { query: 'contin', limit: 1 });
  assert.equal(limited.structuredContent.truncated, true);
  assert.equal(limited.structuredContent.view.partial, true);
  await assert.rejects(() => f.call('android_find', { query: ' ' }), { code: 'invalid-query' });
});

test('refs resolve against the re-read view and earlier ones become stale', async (t) => {
  const f = fixture(t);
  const scopes = [];
  const publish = f.refs.publish.bind(f.refs);
  t.mock.method(f.refs, 'publish', (scope, snapshot, keys) => { scopes.push({ scope, snapshot, keys }); return publish(scope, snapshot, keys); });
  const first = (await f.call('android_read')).structuredContent.elements.find((e) => e.role === 'button' && e.label === 'Continue');
  const current = () => {
    const { scope, snapshot, keys } = scopes.at(-1);
    return { scope, action: 'click', elements: snapshot.elements.map((e) => ({ ...e, key: keys.get(e.id) })) };
  };
  assert.equal(f.refs.resolve(first.id, current()).label, 'Continue');
  await f.call('android_read');
  assert.throws(() => f.refs.resolve(first.id, current()), { code: 'stale-view' });
  assert.equal(scopes[0].scope.viewId, scopes[1].scope.viewId);
});

test('limits are explicit', async (t) => {
  const f = fixture(t);
  const few = await f.call('android_read', { max_nodes: 2 });
  contract(few);
  assert.equal(few.structuredContent.elements.length, 2);
  assert.equal(few.structuredContent.truncated, true);
  assert.equal(few.structuredContent.view.partial, true);
  f.world.xml = dump(Array.from({ length: 20 }, (_, i) => node({ cls: 'android.widget.TextView', text: `row ${i} ${'x'.repeat(20)}` })).join(''));
  const short = await f.call('android_read', { max_chars: 100 });
  assert.equal(short.structuredContent.truncated, true);
  assert.ok(short.structuredContent.text.length <= 100);
  assert.ok(short.structuredContent.elements.map((e) => e.label).join('').length <= 100);
  for (const [args, code] of [[{ max_nodes: 0 }, 'invalid-max-nodes'], [{ max_chars: 99 }, 'invalid-max-chars'], [{ timeout_ms: 30_001 }, 'invalid-timeout'], [{ mode: 'xml' }, 'invalid-mode']]) {
    await assert.rejects(() => f.call('android_read', args), { code });
  }
});

test('an empty tree and a web view without nodes are reported as incomplete', async (t) => {
  const f = fixture(t);
  f.world.xml = dump('');
  const empty = await f.call('android_read');
  assert.deepEqual(empty.structuredContent.elements, []);
  assert.equal(empty.structuredContent.view.partial, true);
  f.world.xml = dump(node({ cls: 'android.widget.TextView', text: 'Title' }) + node({ cls: 'android.webkit.WebView' }));
  assert.equal((await f.call('android_read')).structuredContent.view.partial, true);
  f.world.xml = 'ERROR: could not get idle state.\n';
  await assert.rejects(() => f.call('android_read'), { code: 'ui-dump-not-idle' });
});

test('GUI Use off refuses both tools before any device work', async (t) => {
  const f = fixture(t, { env: {} });
  for (const name of ['android_read', 'android_find']) assertRefused(await f.call(name, { query: 'x' }), 'feature-disabled');
  assert.deepEqual(f.world.calls, []);
  assert.deepEqual(f.checks, []);
});

test('lease: only the chat\'s own explicit lease allows a dump, and a read takes or renews none', async (t) => {
  const f = fixture(t, { lease: false });
  await assert.rejects(() => f.call('android_read'), { code: 'lease-required' });
  assert.equal(f.leases.get(EMU), null);
  // The implicit lease of a running call is not an explicit one.
  await f.leases.withLease(EMU, OWNER, () => assert.rejects(() => f.call('android_read'), { code: 'lease-required' }));
  for (const owner of ['mcp:chatB', 'test-run:run1', 'live:session1']) {
    f.leases.acquire(EMU, owner);
    await assert.rejects(() => f.call('android_read'), { code: 'device-busy', ownerType: owner.split(':')[0] });
    f.leases.release(EMU, owner);
  }
  assert.deepEqual(f.world.calls, []);
  // Control by a person happened, so a change now needs a screenshot and a read does not clear that.
  const lease = f.leases.acquire(EMU, OWNER, { ttlMs: 60_000 });
  assert.equal((await f.call('android_read')).isError, false);
  assert.equal(f.leases.get(EMU).expiresAt, lease.expiresAt);
  assert.throws(() => f.leases.assertStateVerified(EMU, OWNER), { code: 'state-verification-required' });
});

test('binding: the package argument grants nothing; restart, other chat and generation are refused', async (t) => {
  const f = fixture(t, { bind: false });
  assertRefused(await f.call('android_read'), 'access-denied');
  f.bindings.publish({ ...f.key, package: PKG });
  assertRefused(await f.call('android_read', { package: 'com.other.app' }), 'access-denied');
  f.world.record = { generation: 3 };
  assertRefused(await f.call('android_read'), 'access-denied');
  assert.deepEqual(f.world.calls, []);
  f.bindings.publish({ ...f.key, generation: 3, package: PKG });
  f.leases.release(EMU, OWNER);
  f.leases.acquire(EMU, OWNER, { generation: 3 });
  assert.equal((await f.call('android_read')).structuredContent.target.generation, 3);
});

test('the access policy of a phone applies with the bound package and passes refusals on', async (t) => {
  const f = fixture(t, { serial: POOL });
  assert.equal((await f.call('android_read')).isError, false);
  assert.ok(f.checks.length >= 3);
  assert.deepEqual(f.checks.at(-1), [PKG]);
  f.world.use = { state: 'locked', reason: 'keyguard-secure' };
  await assert.rejects(() => f.call('android_read'), { code: 'device-locked' });
  // Access lost while the dump ran: nothing is published.
  f.world.use = { state: 'free', reason: 'test' };
  f.world.onDump = () => { f.world.use = { state: 'busy', reason: 'foreground-app' }; return Buffer.from(f.world.xml); };
  const size = f.refs.size();
  await assert.rejects(() => f.call('android_read'), { code: 'device-in-human-use' });
  assert.equal(f.refs.size(), size);
});

const foreignWindows = {
  launcher: windows({ focus: 'com.android.launcher/.Home', pkg: 'com.android.launcher' }),
  ime: windows({ focus: 'InputMethod', pkg: 'com.google.android.inputmethod.latin', type: 'INPUT_METHOD' }),
  'permission dialog': windows({ focus: 'com.google.android.permissioncontroller/.GrantPermissionsActivity', pkg: 'com.google.android.permissioncontroller' }),
  'other package': windows({ focus: 'com.other.app/.Main', pkg: 'com.other.app' }),
  'package with the same prefix': windows({ focus: `${PKG}.evil/.Main`, pkg: `${PKG}.evil` }),
  'notification shade': windows({ focus: 'NotificationShade', pkg: 'com.android.systemui', type: 'NOTIFICATION_SHADE' }),
  popup: windows({ focus: 'PopupWindow:1a2b', type: 'APPLICATION_SUB_PANEL' }),
  overlay: windows({ extra: [windowBlock(2, 'bad2', 'com.chat.heads', 'com.chat.heads', 'APPLICATION_OVERLAY')] }),
  'unconfirmed origin': `  mCurrentFocus=Window{abc1 u0 ${PKG}/.Main}\n`,
  'no focus': '  mCurrentFocus=null\n',
};

test('foreign windows and overlays yield no content and no refs', async (t) => {
  const f = fixture(t);
  for (const [name, output] of Object.entries(foreignWindows)) {
    f.world.windows = [output];
    const result = await f.call('android_read');
    assertRefused(result, 'unsupported-window');
    assert.ok(!result.content[0].text.includes('Continue'), name);
  }
  assert.equal(f.dumps(), 0);
  assert.equal(f.refs.size(), 0);
  // A hidden overlay does not cover anything.
  f.world.windows = [windows({ extra: [windowBlock(2, 'bad2', 'com.chat.heads', 'com.chat.heads', 'APPLICATION_OVERLAY', false)] })];
  assert.equal(inspectWindows(f.world.windows[0], PKG).id, `abc1:u0:${PKG}/${PKG}.Main`);
});

test('a foreign node in the dump or a window change during it publishes nothing', async (t) => {
  const f = fixture(t);
  f.world.xml = dump(FORM + node({ pkg: 'com.google.android.inputmethod.latin', text: 'q' }));
  assertRefused(await f.call('android_read'), 'unsupported-window');
  f.world.xml = dump(FORM);
  // The window read after the dump sees another window than the one before it.
  f.world.onDump = () => { f.world.windows = [windows({ hash: 'abc2' })]; return Buffer.from(f.world.xml); };
  assertRefused(await f.call('android_read'), 'stale-view');
  assert.equal(f.refs.size(), 0);
});

test('lost lease, lost binding and a replaced instance during the dump publish nothing', async (t) => {
  const cases = [
    ['lease-lost', (f) => { f.leases.release(EMU, OWNER); }],
    ['stale-generation', (f) => { f.world.record = { generation: 9 }; }],
    ['access-denied', (f) => { f.bindings.revoke(f.key); }],
  ];
  for (const [code, change] of cases) {
    const f = fixture(t);
    f.world.onDump = () => { change(f); return Buffer.from(f.world.xml); };
    if (code === 'lease-lost') await assert.rejects(() => f.call('android_read'), { code });
    else assertRefused(await f.call('android_read'), code);
    assert.equal(f.refs.size(), 0, code);
  }
});

test('a Live takeover during the read publishes nothing, also after the lease returns', async (t) => {
  const f = fixture(t, { serial: POOL });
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
  assertRefused(await f.call('android_read'), 'stale-view');
  assert.equal(f.dumps(), 0);
  assert.equal(f.refs.size(), 0);
});

test('the timeout covers retries and a hung dump; cancel aborts the running adb call', async (t) => {
  const f = fixture(t);
  f.world.onDump = () => new Promise(() => {});
  const started = Date.now();
  assertRefused(await f.call('android_read', { timeout_ms: 1000 }), 'timeout');
  assert.ok(Date.now() - started < 3000);
  assert.equal(f.dumps(), 1);
  assert.equal(f.world.signals.at(-1).aborted, true);
  assert.deepEqual(f.leases.stats(), { active: 0, queued: 0, running: [] });

  const controller = new AbortController();
  f.world.onDump = () => { controller.abort(); return new Promise(() => {}); };
  await assert.rejects(() => f.call('android_read', {}, { signal: controller.signal }), { code: 'adb-cancelled' });
  assert.equal(f.world.signals.at(-1).aborted, true);
  await assert.rejects(() => f.call('android_read', {}, { signal: controller.signal }), { code: 'adb-cancelled' });
  assert.equal(f.refs.size(), 0);
});

test('the reads are read-only tools with short names', async (t) => {
  const f = fixture(t);
  for (const name of ['android_read', 'android_find']) assert.equal(f.tools[name].readOnly, true);
  await f.call('android_read');
  assert.ok(f.world.calls.every((args) => !args.includes('input')));
});

test('android_launch binds the app, so the same chat can then read it', async (t) => {
  const f = fixture(t, { bind: false });
  assertRefused(await f.call('android_read'), 'access-denied');
  const launched = await f.call('android_launch', { package: PKG }).catch((error) => error);
  assert.equal(launched.structuredContent?.foreground, true, launched.message);
  assert.equal((await f.call('android_read')).isError, false);
  assertRefused(await f.call('android_read', {}, { session: { workspaceFolder: '/projects/elsewhere' } }), 'access-denied');
});

test('a closing instance and an expired lease are refused before any device work', async (t) => {
  const f = fixture(t, { lease: false });
  f.leases.acquire(EMU, OWNER, { ttlMs: 1 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  await assert.rejects(() => f.call('android_read'), { code: 'lease-lost' });
  f.leases.acquire(EMU, OWNER);
  f.world.record = { generation: 1, closing: true };
  await assert.rejects(() => f.call('android_read'), { code: 'device-busy' });
  assert.deepEqual(f.world.calls, []);
});
