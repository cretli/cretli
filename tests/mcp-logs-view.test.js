import test from 'node:test';
import assert from 'node:assert/strict';

/** Just enough of an element for the logs panel: tree, attributes, events. */
class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.dataset = {};
    this.attrs = {};
    this.listeners = {};
    this.hidden = false;
    this.textContent = '';
    this.className = '';
    this.scrollTop = 0;
    this.clientHeight = 0;
    this.scrollHeight = 0;
    this.parent = null;
    this.connected = undefined;
  }

  get isConnected() { return this.connected ?? Boolean(this.parent?.isConnected); }
  get childElementCount() { return this.children.length; }
  get firstElementChild() { return this.children[0] || null; }
  append(...nodes) { for (const child of nodes) { child.parent = this; this.children.push(child); } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  getAttribute(key) { return this.attrs[key] ?? null; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  async fire(type) { for (const fn of this.listeners[type] || []) await fn({ target: this }); }
  /** Only the selector the panel uses ('p.cr-hint'). */
  querySelector(selector) {
    for (const child of this.children) {
      if (selector === 'p.cr-hint' && child.tagName === 'P' && child.className.includes('cr-hint')) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
  /** @returns {FakeElement[]} */
  all() { return this.children.flatMap((child) => [child, ...child.all()]); }
}

/** @type {{ fn: () => unknown }[]} */
const timers = [];
globalThis.document = { createElement: (tag) => new FakeElement(tag) };
globalThis.window = {
  setTimeout: (fn) => { timers.push({ fn }); return 900000 + timers.length; },
};

const { toggleLogsPanel } = await import('../app_front/features/settings/mcpLogsView.js');

/** Server side: a growing list of lines; each read returns lines after `afterSeq`. */
function makeApi() {
  const lines = [
    { seq: 1, at: new Date().toISOString(), level: 'info', source: 'stderr', message: 'one' },
    { seq: 2, at: new Date().toISOString(), level: 'info', source: 'stderr', message: 'two' },
  ];
  const api = {
    calls: 0,
    lines,
    /** Each logs read waits one macrotask, so two loads can overlap. */
    async fetch(path) {
      api.calls += 1;
      const after = Number(new URL(`http://x${path}`).searchParams.get('afterSeq')) || 0;
      await new Promise((resolve) => setTimeout(resolve, 5));
      const entries = lines.filter((row) => row.seq > after);
      return { status: 200, json: { ok: true, entries, lastSeq: lines.at(-1).seq, state: {}, diagnosis: { code: 'ok' } } };
    },
  };
  return api;
}

const countLines = (box) => box.all().filter((el) => el.className === 'mcp-logs-line').length;

test('reopening the panel leaves exactly one live poll loop', async () => {
  const api = makeApi();
  const box = new FakeElement('div');
  box.connected = true;
  box.hidden = true;
  const deps = { api: (path) => api.fetch(path), onTest: () => {}, onRefresh: () => {} };
  await toggleLogsPanel(box, 's1', deps); // open
  await toggleLogsPanel(box, 's1', deps); // close
  await toggleLogsPanel(box, 's1', deps); // reopen within the poll interval
  assert.equal(api.calls, 2, 'one initial load per open');
  assert.equal(timers.length, 2, 'each open scheduled a tick');
  const [stale, current] = timers.splice(0);
  await stale.fn();
  assert.equal(api.calls, 2, 'the timer of the closed session does nothing');
  await current.fn();
  assert.equal(api.calls, 3, 'the live session polls');
  assert.equal(timers.length, 1, 'and schedules exactly one next tick');
  timers.splice(0);
  await toggleLogsPanel(box, 's1', deps); // close for good
});

test('a Test click and a poll tick at once do not append the same lines twice', async () => {
  const api = makeApi();
  const box = new FakeElement('div');
  box.connected = true;
  box.hidden = true;
  const deps = { api: (path) => api.fetch(path), onTest: async () => {}, onRefresh: async () => {} };
  await toggleLogsPanel(box, 's2', deps);
  assert.equal(countLines(box), 2);
  api.lines.push({ seq: 3, at: new Date().toISOString(), level: 'info', source: 'stderr', message: 'three' });
  // Controls are [level, search, live, Test, Refresh]: the first button is Test.
  const testButton = box.all().find((el) => el.tagName === 'CR-BAR-BUTTON');
  assert.ok(testButton);
  const tick = timers.splice(0)[0];
  await Promise.all([testButton.fire('click'), tick.fn()]);
  assert.equal(countLines(box), 3, 'line 3 appended once');
  timers.splice(0);
  await toggleLogsPanel(box, 's2', deps);
});
