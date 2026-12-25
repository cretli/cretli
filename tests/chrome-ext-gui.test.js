// chrome_gui_*: the GUI Use view of the Chrome extension. The real
// page-read.js / content-script.js run on a fake DOM behind the real bridge, so
// native refs, sanitization and domain/interact policy are the production ones.
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import { setWorkspacePolicy } from '../lib/browser/policy-store.js';
import { accessRevision, validateResult, validateSnapshot } from '../lib/gui-use/index.js';
import { createChromeExtToolExecutor } from '../lib/mcp/builtin/chrome-ext-tools.js';
import { CHROME_EXT_GUI_MCP_TOOLS, createChromeExtGuiExecutor } from '../lib/mcp/builtin/chrome-ext-gui-tools.js';
import { CRETILI_MCP_TOOL_DEFS, createCretliMcpToolHandlers } from '../lib/mcp/mcp-builtin-tools.js';
import { createFixture, openShopTab, OWNER } from './helpers/chrome-ext-fixture.js';

const source = (name) => fs.readFileSync(new URL(`../extensions/cretli-chrome/${name}`, import.meta.url), 'utf8');
const pageReadSource = source('page-read.js');
const contentSource = source('content-script.js');

const folder = '/work/acme';
const session = { chatId: 'chat-1', sessionId: 'run-1', harness: 'codex', workspaceFolder: folder, mode: 'agent' };
const NAMES = ['chrome_gui_read', 'chrome_gui_elems', 'chrome_gui_click', 'chrome_gui_fill'];
const SECRET = 'prefilled-private-value';

/** Just enough DOM for the two extension helpers. */
function createPage() {
  const matchesOne = (el, selector) => {
    const match = /^([a-z0-9]*)(?:\[([a-z-]+)="([^"]*)"[^\]]*\])?$/i.exec(selector.trim());
    if (!match) return false;
    const [, tag, attr, value] = match;
    return (!tag || el.tagName === tag.toUpperCase()) && (!attr || el.getAttribute(attr) === value);
  };
  class El {
    constructor(tag, attrs = {}, ...kids) {
      this.nodeType = 1;
      this.tagName = tag.toUpperCase();
      this.attrs = attrs;
      this.style = {};
      this.childNodes = [];
      this.parentElement = null;
      this.isConnected = true;
      this.clicks = 0;
      if (attrs.type) this.type = attrs.type;
      else if (tag === 'input') this.type = 'text';
      if (attrs.id) this.id = attrs.id;
      if (attrs.href) this.href = attrs.href;
      if (attrs.value !== undefined) this.value = attrs.value;
      for (const kid of kids) this.append(kid);
    }

    append(kid) {
      const node = typeof kid === 'string' ? { nodeType: 3, nodeValue: kid, textContent: kid } : kid;
      node.parentElement = this;
      this.childNodes.push(node);
    }

    get children() { return this.childNodes.filter((node) => node.nodeType === 1); }

    get textContent() { return this.childNodes.map((node) => node.textContent).join(''); }

    remove() {
      this.parentElement.childNodes = this.parentElement.childNodes.filter((node) => node !== this);
      this.parentElement = null;
      this.isConnected = false;
    }

    getAttribute(name) { return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null; }

    hasAttribute(name) { return Object.hasOwn(this.attrs, name); }

    getBoundingClientRect() { return { left: -5, top: 10, x: -5, y: 10, width: 100, height: 20, right: 95, bottom: 30 }; }

    matches(selector) { return selector.split(',').some((part) => matchesOne(this, part)); }

    querySelectorAll(selector) {
      return this.children.flatMap((child) => [...(child.matches(selector) || selector === '*' ? [child] : []), ...child.querySelectorAll(selector)]);
    }

    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }

    closest(selector) {
      for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node;
      return null;
    }

    contains(other) {
      for (let node = other; node; node = node.parentElement) if (node === this) return true;
      return false;
    }

    focus() {}

    scrollIntoView() {}

    click() { this.clicks += 1; }

    dispatchEvent() { return true; }
  }

  const h = (tag, attrs, ...kids) => new El(tag, attrs, ...kids);
  const name = h('input', { 'aria-label': 'Name', value: SECRET });
  const password = h('input', { type: 'password', 'aria-label': 'Password', value: SECRET });
  const save = h('button', {}, 'Save');
  const link = h('a', { href: '/detail' }, 'Open detail');
  const form = h('form', { 'aria-label': 'Profile' }, name, password, save);
  const heading = h('h1', {}, 'Account');
  const body = h('body', {}, heading, form, link);
  const root = h('html', {}, body);
  let url = 'https://shop.example.com/invoices';
  const document = {
    body, documentElement: root, title: 'Account',
    contains: (node) => root.contains(node),
    querySelectorAll: (selector) => root.querySelectorAll(selector),
    querySelector: (selector) => root.querySelector(selector),
    getElementById: () => null,
  };
  const sandbox = {
    document, location: { get href() { return url; } }, innerWidth: 1280, innerHeight: 800,
    Event: class { constructor(type) { this.type = type; } }, TextEncoder, crypto: globalThis.crypto,
    getComputedStyle: (el) => ({ display: el.style.display || 'block', visibility: 'visible' }),
    addEventListener() {},
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(pageReadSource, sandbox);
  vm.runInNewContext(contentSource, sandbox);
  return {
    h, name, save, link, form, body,
    ext: sandbox.__cretliExt,
    navigate: (next) => { url = next; },
  };
}

/** Real bridge and fake extension that answers from the content script. */
async function setup(t, { interact = true, env = { CRETLI_GUI_USE_ENABLED: '1' } } = {}) {
  const fx = await createFixture();
  t.after(() => fx.close());
  const client = await fx.pairedClient();
  const tabId = await openShopTab(fx, client);
  if (interact) fx.store.approveDomain(OWNER, 'shop.example.com', { interact: true });
  const page = createPage();
  const sent = [];
  const overrides = {};
  client.respondWith((cmd) => {
    sent.push(cmd);
    if (overrides[cmd.name]) return overrides[cmd.name](cmd);
    const method = { page_read: 'pageRead', list_elements: 'listElements', fill: 'fill', click: 'click' }[cmd.name];
    const result = structuredClone(page.ext[method](cmd.args));
    return result.error ? { ok: false, error: { code: result.error, message: 'x' } } : { ok: true, data: result };
  });
  const deps = {
    bridge: fx.bridge,
    loadChat: async (id) => ({ id, workspaceFolder: folder }),
    resolveOwner: () => 'user-1', ownerActive: () => true, allowsExtension: () => true, policyConsent: () => null, anyOwner: () => '',
  };
  const gui = createChromeExtGuiExecutor({ ...deps, env });
  const old = createChromeExtToolExecutor({ ...deps, env });
  const call = async (name, args = {}, as = session) => gui(`chrome_gui_${name}`, { tabId, ...args }, as);
  const data = async (name, args, as) => {
    const result = await call(name, args, as);
    assert.equal(result.isError, false, result.content[0].text);
    return result.structuredContent;
  };
  const fails = async (code, name, args, as) => {
    const result = await call(name, args, as);
    assert.equal(result.isError, true, result.content[0].text);
    assert.equal(result.structuredContent.code, code, result.content[0].text);
  };
  const mutations = () => sent.filter((cmd) => cmd.name === 'click' || cmd.name === 'fill');
  return { fx, page, tabId, sent, overrides, deps, gui, old, call, data, fails, mutations };
}

const find = (view, label) => view.elements.find((element) => element.label === label);

test('the four GUI tools are in the catalog, mutating and blocked outside Agent mode', async () => {
  assert.deepEqual(CHROME_EXT_GUI_MCP_TOOLS.map((tool) => tool.name), NAMES);
  for (const tool of CHROME_EXT_GUI_MCP_TOOLS) {
    assert.ok(CRETILI_MCP_TOOL_DEFS.some((row) => row.name === tool.name));
    assert.equal(tool.readOnly, false);
    for (const mode of ['plan', 'ask', '']) {
      const result = await createCretliMcpToolHandlers({}, { ...session, mode })[tool.name]({});
      assert.equal(result.structuredContent.code, 'PLAN_MODE_DENIED', `${tool.name}/${mode}`);
    }
  }
});

test('flag off: every GUI tool is feature-disabled before any browser work or consent', async () => {
  const touched = [];
  const trap = (name) => () => { touched.push(name); throw new Error(name); };
  for (const env of [{}, { CRETLI_GUI_USE_ENABLED: 'true' }]) {
    const gui = createChromeExtGuiExecutor({
      env, bridge: { status: trap('status'), execute: trap('execute') }, loadChat: trap('loadChat'),
      allowsExtension: trap('policy'), policyConsent: trap('consent'),
    });
    for (const name of NAMES) {
      const result = await gui(name, { tabId: 1, ref: 'gui_x', text: 'a', confirm: true }, session);
      assert.equal(result.structuredContent.code, 'feature-disabled', name);
    }
  }
  assert.deepEqual(touched, []);
});

test('flag on: the old access gates apply to every GUI tool before any command', async () => {
  for (const name of NAMES) {
    for (const overrides of [
      { allowsExtension: () => false }, { resolveOwner: () => '' }, { ownerActive: () => false },
      { loadChat: async () => ({ workspaceFolder: '/another' }) },
      { loadChat: async () => ({ workspaceFolder: folder, delegationId: 'd' }) },
    ]) {
      const calls = [];
      const gui = createChromeExtGuiExecutor({
        env: { CRETLI_GUI_USE_ENABLED: '1' }, bridge: { execute: async () => { calls.push(name); return { ok: true, data: {} }; } },
        loadChat: async () => ({ workspaceFolder: folder }), resolveOwner: () => 'user-1', ownerActive: () => true,
        allowsExtension: () => true, policyConsent: () => null, anyOwner: () => '', ...overrides,
      });
      await assert.rejects(gui(name, { tabId: 1, ref: 'gui_x', text: 'a', confirm: true }, session), { code: 'OUT_OF_SCOPE' }, name);
      assert.equal(calls.length, 0);
    }
  }
});

test('round-trip: elems -> fill and click, without field values or native refs in the results', async (t) => {
  const { data, call, page, sent, mutations } = await setup(t);
  const view = validateSnapshot(await data('elems'));
  assert.equal(view.target.platform, 'chrome');
  assert.ok(view.target.generation > 0);
  assert.equal(view.truncated, false);
  assert.deepEqual(view.capabilities, { read: false, elements: true, click: true, fill: true, bounds: false, relations: false, multiWindow: false });
  assert.deepEqual(view.elements.map((element) => element.label), ['Name', 'Save'], 'password fields are not listed');
  assert.deepEqual(find(view, 'Name').actions, ['click', 'fill']);
  assert.deepEqual(find(view, 'Save').actions, ['click']);
  assert.ok(view.elements.every((element) => element.id.startsWith('gui_') && !element.bounds && !element.parentId));

  const filled = await call('fill', { ref: find(view, 'Name').id, text: 'typed-text', confirm: true });
  assert.deepEqual(validateResult(filled.structuredContent), { schemaVersion: 1, status: 'confirmed' });
  assert.equal(page.name.value, 'typed-text');
  assert.ok(!filled.content[0].text.includes('typed-text'));
  assert.deepEqual((await data('click', { ref: find(view, 'Save').id, confirm: true })), { schemaVersion: 1, status: 'dispatched' });
  assert.equal(page.save.clicks, 1);

  assert.deepEqual(mutations().map((cmd) => cmd.name), ['fill', 'click']);
  assert.match(mutations()[0].args.ref, /^e[0-9a-f]{8}-\d+$/, 'the extension only ever sees native refs');
  const serialized = JSON.stringify(view) + JSON.stringify((await data('read', { mode: 'wireframe' }))) + JSON.stringify(await data('read'));
  assert.ok(!serialized.includes(SECRET) && !serialized.includes('typed-text'));
  assert.ok(!/"e[0-9a-f]{8}-/.test(serialized));
  assert.ok(sent.some((cmd) => cmd.name === 'list_elements' && cmd.args.ref), 'the action re-read the element first');
});

test('wireframe read carries bounds, parents and link refs; a text read has no elements and keeps older refs', async (t) => {
  const { data, fails, page, mutations } = await setup(t);
  const view = validateSnapshot(await data('read', { mode: 'wireframe' }));
  assert.deepEqual(view.capabilities, { read: true, elements: true, click: true, fill: true, bounds: true, relations: true, multiWindow: false });
  const link = find(view, 'Open detail');
  assert.equal(link.role, 'link');
  assert.deepEqual(link.bounds, { x: -5, y: 10, width: 100, height: 20, unit: 'css-px', coordinateSpace: 'viewport' });
  const form = find(view, 'Profile');
  assert.equal(find(view, 'Save').parentId, form.id);
  assert.deepEqual(form.actions, [], 'a node without a native ref is not actionable');

  const text = validateSnapshot(await data('read'));
  assert.deepEqual(text.elements, []);
  assert.equal(text.capabilities.elements, false);
  assert.equal(text.capabilities.click, false);
  assert.match(text.text, /Account/);

  await data('click', { ref: link.id, confirm: true });
  assert.equal(page.link.clicks, 1);
  await fails('action-unavailable', 'click', { ref: form.id, confirm: true });
  await fails('action-unavailable', 'fill', { ref: link.id, text: 'a', confirm: true });
  assert.equal(mutations().length, 1);
});

test('missing capability: a view without a fillable field refuses fill without a re-read', async (t) => {
  const { data, fails, page, sent } = await setup(t);
  page.name.remove();
  const view = await data('elems');
  assert.equal(view.capabilities.fill, false);
  const before = sent.length;
  await fails('capability-unavailable', 'fill', { ref: find(view, 'Save').id, text: 'a', confirm: true });
  assert.equal(sent.length, before);
});

test('each ref family is rejected by the other tools', async (t) => {
  const { data, fails, old, tabId, sent, mutations } = await setup(t);
  const view = await data('elems');
  const native = (await old('chrome_ext_elems', { tabId }, session)).structuredContent.elements[0].ref;
  await fails('unknown-ref', 'click', { ref: native, confirm: true });
  await fails('unknown-ref', 'fill', { ref: native, text: 'a', confirm: true });
  const before = sent.length;
  const ref = view.elements[0].id;
  for (const [name, args] of [['click', { confirm: true }], ['fill', { value: 'a', confirm: true }], ['type', { text: 'a', confirm: true }], ['elems', {}], ['scroll', {}]]) {
    const result = await old(`chrome_ext_${name}`, { tabId, ref, ...args }, session);
    assert.equal(result.structuredContent.code, 'E_STALE_REF', name);
  }
  assert.equal(sent.length, before);
  assert.equal(mutations().length, 0);
});

test('navigation between read and action sends no input', async (t) => {
  const { data, fails, page, mutations } = await setup(t);
  const listed = await data('elems');
  page.navigate('https://shop.example.com/other');
  await fails('stale-view', 'click', { ref: find(listed, 'Save').id, confirm: true });
  await fails('stale-view', 'fill', { ref: find(listed, 'Name').id, text: 'a', confirm: true });
  const wire = await data('read', { mode: 'wireframe' });
  page.navigate('https://shop.example.com/third');
  await fails('stale-generation', 'click', { ref: find(wire, 'Save').id, confirm: true });
  assert.equal(mutations().length, 0);
});

test('navigation after the revalidating read is still refused by the extension', async (t) => {
  const { data, fails, page, overrides } = await setup(t);
  const view = await data('elems');
  overrides.click = () => ({ ok: false, error: { code: 'E_STALE_REF', message: 'x' } });
  await fails('stale-view', 'click', { ref: find(view, 'Save').id, confirm: true });
  assert.equal(page.save.clicks, 0);
});

test('detached, hidden, relabelled and superseded elements are refused', async (t) => {
  const { data, fails, page, mutations } = await setup(t);
  let view = await data('elems');
  page.save.style.display = 'none';
  await fails('element-not-found', 'click', { ref: find(view, 'Save').id, confirm: true });
  page.save.style.display = '';
  page.name.attrs['aria-label'] = 'Surname';
  await fails('element-not-found', 'fill', { ref: find(view, 'Name').id, text: 'a', confirm: true });
  page.name.attrs['aria-label'] = 'Name';
  page.save.remove();
  await fails('stale-view', 'click', { ref: find(view, 'Save').id, confirm: true });

  const older = await data('elems');
  view = await data('elems');
  await fails('stale-view', 'fill', { ref: find(older, 'Name').id, text: 'a', confirm: true });
  assert.equal(mutations().length, 0);
});

test('a detached frame fails the re-read and sends no input', async (t) => {
  const { data, call, overrides, mutations } = await setup(t);
  const view = await data('elems');
  overrides.list_elements = () => ({ ok: false, error: { code: 'E_NO_TAB', message: 'Frame was removed.' } });
  const result = await call('click', { ref: find(view, 'Save').id, confirm: true });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, 'E_NO_TAB');
  assert.equal(mutations().length, 0);
});

test('a ref works only in its chat, workspace and tab', async (t) => {
  const { data, fails, sent } = await setup(t);
  const view = await data('elems');
  const ref = find(view, 'Save').id;
  const before = sent.length;
  await fails('foreign-scope', 'click', { ref, confirm: true }, { ...session, chatId: 'chat-2' });
  // Same chat id, different Browser policy scope (multi-root project file).
  await fails('foreign-scope', 'click', { ref, confirm: true }, { ...session, workspaceFile: 'cretli:ws:other' });
  await fails('foreign-scope', 'click', { ref, tabId: 99, confirm: true });
  assert.equal(sent.length, before);
});

test('domain, interact and confirm policy are the ones of the old tools', async (t) => {
  const { data, call, page, mutations } = await setup(t, { interact: false });
  const elems = await call('elems');
  assert.equal(elems.structuredContent.code, 'E_INTERACT_NOT_ALLOWED');
  const view = await data('read', { mode: 'wireframe' });
  const click = await call('click', { ref: find(view, 'Save').id, confirm: true });
  assert.equal(click.structuredContent.code, 'E_INTERACT_NOT_ALLOWED');
  for (const args of [{ ref: find(view, 'Save').id }, { ref: find(view, 'Save').id, confirm: false }]) {
    await assert.rejects(call('click', args), { code: 'VALIDATION_ERROR' });
  }
  await assert.rejects(call('fill', { ref: find(view, 'Name').id, text: 'x'.repeat(10_001), confirm: true }), { code: 'VALIDATION_ERROR' });
  await assert.rejects(call('read', { mode: 'html' }), { code: 'VALIDATION_ERROR' });
  assert.equal(page.save.clicks, 0);
  assert.equal(mutations().length, 0);
});

test('a failure after dispatch is reported as unknown, not as a retryable error', async (t) => {
  const { data, overrides } = await setup(t);
  const view = await data('elems');
  overrides.click = () => ({ ok: false, error: { code: 'E_INTERNAL', message: 'x' } });
  assert.deepEqual(await data('click', { ref: find(view, 'Save').id, confirm: true }), { schemaVersion: 1, status: 'unknown' });
  overrides.click = () => ({ ok: false, error: { code: 'E_TIMEOUT', message: 'x' } });
  assert.deepEqual(await data('click', { ref: find(view, 'Save').id, confirm: true }), { schemaVersion: 1, status: 'unknown', code: 'timeout' });
});

test('old tool responses are the same with the flag on and off', async (t) => {
  const responses = [];
  for (const env of [{}, { CRETLI_GUI_USE_ENABLED: '1' }]) {
    const previous = process.env.CRETLI_GUI_USE_ENABLED;
    process.env.CRETLI_GUI_USE_ENABLED = env.CRETLI_GUI_USE_ENABLED || '';
    t.after(() => {
      if (previous === undefined) delete process.env.CRETLI_GUI_USE_ENABLED;
      else process.env.CRETLI_GUI_USE_ENABLED = previous;
    });
    const { old, tabId } = await setup(t, { env });
    const elems = (await old('chrome_ext_elems', { tabId }, session)).structuredContent;
    const [name, save] = elems.elements.map((element) => element.ref);
    const outputs = [
      elems,
      (await old('chrome_ext_fill', { tabId, ref: name, value: 'abc', confirm: true }, session)).structuredContent,
      (await old('chrome_ext_click', { tabId, ref: save, confirm: true }, session)).structuredContent,
      (await old('chrome_ext_read', { tabId, mode: 'wireframe' }, session)).structuredContent,
    ];
    // The hex generation of native refs is random per document.
    responses.push(JSON.stringify(outputs).replace(/e[0-9a-f]{8}-/g, 'e-'));
  }
  assert.equal(responses[0], responses[1]);
  assert.match(responses[0], /"filled":true,"verified":true,"length":3,"ref":"e-/);
});

test('with the flag off a gui ref reaches the old tools unchanged', async (t) => {
  const { old, tabId, sent } = await setup(t, { env: {} });
  await old('chrome_ext_click', { tabId, ref: 'gui_unknown', confirm: true }, session);
  assert.equal(sent.at(-1)?.name, 'click');
});

test('a table that is loading or a stalled page never proves that a row is gone', async (t) => {
  for (const flag of ['tables_pending', 'rendering_stalled']) {
    const { data, page, overrides } = await setup(t);
    const row = page.h('button', {}, 'Invoice 1');
    page.body.append(row);
    const view = await data('read', { mode: 'wireframe', remember: true });
    let looks = 0;
    const read = (cmd) => ({ ok: true, data: structuredClone(page.ext.pageRead(cmd.args)) });
    // The row disappears only while the page is not ready, then it is back.
    page.save.click = () => {
      page.save.clicks += 1; row.remove();
      overrides.page_read = (cmd) => {
        const answer = read(cmd);
        if (looks++ === 0) { answer.data[flag] = true; page.body.append(row); }
        return answer;
      };
    };
    const done = validateResult(await data('click', { ref: find(view, 'Save').id, confirm: true, expect: { query: 'Invoice 1', state: 'disappear' }, timeout_ms: 2500 }));
    assert.deepEqual([done.status, done.effect.met], ['unknown', false], flag);
    assert.ok(looks > 1, 'looked again');
    looks = 0; row.remove();
    const again = await data('read', { mode: 'wireframe', since: view.baseline });
    assert.equal(again.fullRead, 'partial', flag); assert.equal(again.view.partial, true);
  }
});

test('click with expect is confirmed with changes, and a timeout does not click again', async (t) => {
  const { data, page, mutations } = await setup(t);
  const view = await data('read', { mode: 'wireframe' });
  page.save.click = () => { page.save.clicks += 1; page.body.append(page.h('button', {}, 'Undo')); };
  const done = validateResult(await data('click', { ref: find(view, 'Save').id, confirm: true, expect: { query: 'Undo' } }));
  assert.equal(done.status, 'confirmed');
  assert.deepEqual(done.effect.changes.added.map((element) => element.label), ['Undo']);
  assert.match(done.effect.changes.added[0].id, /^gui_/);
  assert.deepEqual(done.effect.changes.removed, []);

  const again = await data('read', { mode: 'wireframe' });
  const late = validateResult(await data('click', { ref: find(again, 'Save').id, confirm: true, expect: { query: 'Never' }, timeout_ms: 1000 }));
  assert.deepEqual([late.status, late.code, late.effect.met], ['unknown', 'timeout', false]);
  assert.equal(mutations().length, 2);
});

test('fill with expect never echoes the typed text; navigation gives a full view', async (t) => {
  const { data, page, overrides, mutations } = await setup(t);
  let view = await data('elems');
  page.body.append(page.h('h1', {}, 'Welcome typed-private'));
  const filled = await data('fill', { ref: find(view, 'Name').id, text: 'typed-private', confirm: true, expect: { query: 'Name' } });
  assert.equal(filled.status, 'confirmed', 'the extension read the value back');
  assert.equal(filled.effect.heldBefore, true);
  assert.ok(!JSON.stringify(filled).includes('typed-private') && !JSON.stringify(filled).includes(SECRET));

  view = await data('elems');
  let moved = false;
  overrides.click = () => {
    moved = true;
    page.navigate('https://shop.example.com/next');
    page.body.append(page.h('h1', {}, 'Next page'));
    return { ok: true, data: { clicked: true } };
  };
  const next = validateResult(await data('click', { ref: find(view, 'Save').id, confirm: true, expect: { query: 'Next page' } }));
  assert.ok(moved);
  assert.equal(next.status, 'confirmed');
  assert.equal(next.effect.fullRead, 'generation-changed');
  validateSnapshot(next.effect.view);
  assert.equal(mutations().length, 2);
});

test('a refused look after the click is unknown without page content or a second click', async (t) => {
  const { data, overrides, mutations } = await setup(t);
  const view = await data('elems');
  overrides.click = () => {
    overrides.page_read = () => ({ ok: false, error: { code: 'E_NO_TAB', message: 'x' } });
    return { ok: true, data: { clicked: true } };
  };
  const result = validateResult(await data('click', { ref: find(view, 'Save').id, confirm: true, expect: { query: 'Never' } }));
  assert.equal(result.status, 'unknown');
  assert.equal(result.effect.view, undefined);
  assert.equal(result.effect.changes, undefined);
  assert.equal(mutations().length, 1);
});

test('since returns changes and a full read after navigation, another chat or an access change', async (t) => {
  const { data, call, page, fx, sent } = await setup(t);
  const first = await data('elems', { remember: true });
  assert.ok(first.baseline);
  page.body.append(page.h('button', {}, 'Retry'));
  const changed = await data('elems', { since: first.baseline });
  assert.deepEqual(changed.changes.added.map((element) => element.label), ['Retry']);
  assert.ok(!JSON.stringify(changed).includes(SECRET));

  assert.equal((await data('elems', { since: changed.baseline }, { ...session, chatId: 'chat-2' })).fullRead, 'no-base');
  page.navigate('https://shop.example.com/other');
  const moved = await data('elems', { since: changed.baseline });
  assert.equal(moved.fullRead, 'generation-changed');
  assert.ok(moved.elements.length);

  fx.store.approveDomain(OWNER, 'other.example.com');
  assert.equal((await data('elems', { since: moved.baseline })).fullRead, 'access-changed');
  const before = sent.length;
  await assert.rejects(call('read', { since: moved.baseline }), { code: 'VALIDATION_ERROR' });
  assert.equal(sent.length, before);
});

test('access revoked and granted again gives a full read, not changes', async (t) => {
  const { data, fx, sent } = await setup(t);
  let baseline = (await data('elems', { remember: true })).baseline;
  const undone = [
    ['domain', () => { fx.store.removeDomain(OWNER, 'shop.example.com'); fx.store.approveDomain(OWNER, 'shop.example.com', { interact: true }); }],
    ['interact', () => { fx.store.setDomainInteract(OWNER, 'shop.example.com', false); fx.store.setDomainInteract(OWNER, 'shop.example.com', true); }],
    ['kill switch', () => { fx.store.setKilled(OWNER, true); fx.store.setKilled(OWNER, false); }],
    ['workspace consent', () => {
      for (const allow of [false, true]) setWorkspacePolicy(fx.root, folder, { allowCretliChromeExtension: allow });
    }],
  ];
  for (const [name, change] of undone) {
    change();
    const next = await data('elems', { since: baseline });
    assert.equal(next.fullRead, 'access-changed', name);
    assert.ok(next.elements.length, name);
    baseline = next.baseline;
  }
  assert.ok((await data('elems', { since: baseline })).changes, 'unchanged access keeps the base');
  assert.ok(sent.length);
});

test('a user stop and resume in the extension drops the base', async (t) => {
  const { data, fx } = await setup(t);
  const { baseline } = await data('elems', { remember: true });
  const before = accessRevision();
  const [socket] = fx.serverSockets();
  for (const message of [{ type: 'agent.state', stopped: true }, { type: 'agent.resumed' }]) socket.emit('message', Buffer.from(JSON.stringify(message)), false);
  assert.equal(accessRevision(), before + 2);
  assert.equal((await data('elems', { since: baseline })).fullRead, 'access-changed');
});

test('a verified fill stays confirmed when the expected effect does not come', async (t) => {
  const { data, mutations } = await setup(t);
  const view = await data('elems');
  const result = validateResult(await data('fill', { ref: find(view, 'Name').id, text: 'abc', confirm: true, expect: { query: 'Never' }, timeout_ms: 1000 }));
  assert.deepEqual([result.status, result.code, result.effect.met], ['confirmed', undefined, false]);
  assert.equal(mutations().length, 1);
});

test('an access change during the wait gives a full view instead of changes', async (t) => {
  const { data, fx, overrides } = await setup(t);
  const view = await data('elems');
  overrides.click = () => {
    fx.store.setDomainInteract(OWNER, 'shop.example.com', false);
    fx.store.setDomainInteract(OWNER, 'shop.example.com', true);
    return { ok: true, data: { clicked: true } };
  };
  const result = validateResult(await data('click', { ref: find(view, 'Save').id, confirm: true, expect: { query: 'Account' } }));
  assert.equal(result.effect.fullRead, 'access-changed');
  assert.equal(result.effect.changes, undefined);
});
