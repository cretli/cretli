/** Agent cursor painter and the glow badge "Stop agent" button (self-contained like chrome-ext-glow.test.js). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  AGENT_CURSOR_LABELS, AGENT_CURSOR_MAX_MOVE_MS, AGENT_CURSOR_MOVE_MS, paintAgentCursor,
} from '../extensions/cretli-chrome/agent-cursor.js';
import { GLOW_COLOR, paintGlow } from '../extensions/cretli-chrome/glow.js';

/** Minimal DOM: enough for the painters, records shadow roots and listeners. */
function fakeDom({ reducedMotion = false } = {}) {
  const shadowRoots = [];
  const attached = [];
  function element(tag) {
    const el = {
      tagName: tag.toUpperCase(), className: '', textContent: '', type: '', id: '', children: [], listeners: {},
      attributes: {}, isConnected: false,
      style: { cssText: '' },
      setAttribute(name, value) { this.attributes[name] = String(value); },
      append(...nodes) { this.children.push(...nodes); },
      appendChild(node) { this.children.push(node); node.isConnected = true; attached.push(node); return node; },
      remove() { this.isConnected = false; const at = attached.indexOf(this); if (at >= 0) attached.splice(at, 1); },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
      getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; },
      attachShadow(init) {
        const root = { mode: init.mode, children: [], append(...nodes) { this.children.push(...nodes); } };
        shadowRoots.push(root);
        this.shadow = root;
        return root;
      },
    };
    return el;
  }
  const documentElement = element('html');
  const document = {
    documentElement,
    createElement: element,
    getElementById: (id) => attached.find((node) => node.id === id) || null,
  };
  return {
    document, shadowRoots, attached,
    matchMedia: (query) => ({ matches: reducedMotion && query.includes('prefers-reduced-motion: reduce') }),
  };
}

async function withDom(dom, fn) {
  const saved = {};
  for (const key of ['document', 'matchMedia', 'innerWidth', 'innerHeight', '__cretliAgentCursorState']) saved[key] = globalThis[key];
  globalThis.document = dom.document;
  globalThis.matchMedia = dom.matchMedia;
  globalThis.innerWidth = 1000;
  globalThis.innerHeight = 800;
  globalThis.__cretliAgentCursorState = null;
  try { return await fn(); } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  }
}

const parts = (dom) => {
  const host = dom.attached[0];
  const [style, cursor, box, label] = host.shadow.children;
  return { host, style, cursor, box, label };
};

test('AC1: cursor overlay lives in a closed shadow root, ignores pointer events and outlines the target in the glow colour', async () => {
  const dom = fakeDom();
  await withDom(dom, async () => {
    const result = await paintAgentCursor({ action: 'show', rect: { x: 100, y: 200, w: 80, h: 30 }, label: AGENT_CURSOR_LABELS.click, rgb: GLOW_COLOR, moveMs: AGENT_CURSOR_MOVE_MS });
    assert.equal(result.shown, true);
    assert.ok(result.moveMs > 0 && result.moveMs <= AGENT_CURSOR_MAX_MOVE_MS, 'animated move before the action');
    assert.equal(dom.shadowRoots.length, 1);
    assert.equal(dom.shadowRoots[0].mode, 'closed');
    const { host, style, cursor, box, label } = parts(dom);
    assert.match(host.style.cssText, /pointer-events:none/);
    assert.equal(host.attributes['aria-hidden'], 'true');
    // Every overlay part ignores pointer events, so the click target never changes.
    assert.match(style.textContent, /\.cursor, \.box, \.label \{[^}]*pointer-events: none/);
    assert.doesNotMatch(style.textContent, /pointer-events:\s*auto/);
    assert.match(style.textContent, new RegExp(`rgba\\(${GLOW_COLOR}, \\.95\\)`));
    assert.equal(label.textContent, 'Klik');
    assert.equal(cursor.style.transitionDuration, `${result.moveMs}ms`);
    assert.equal(cursor.style.transform, 'translate(140px, 215px)');
    assert.equal(box.className, 'box');
    assert.equal(box.style.width, '82px');
  });
});

test('AC1: move time is capped at 1000 ms and labels name each action', async () => {
  assert.deepEqual({ ...AGENT_CURSOR_LABELS }, { click: 'Klik', fill: 'Wpisuję', type: 'Wpisuję', upload: 'Wysyłam plik' });
  assert.ok(AGENT_CURSOR_MOVE_MS <= AGENT_CURSOR_MAX_MOVE_MS);
  const dom = fakeDom();
  await withDom(dom, async () => {
    const result = await paintAgentCursor({ action: 'show', rect: { x: 1, y: 1, w: 5, h: 5 }, label: 'Klik', moveMs: 5000, lingerMs: 0 });
    assert.ok(result.moveMs <= AGENT_CURSOR_MAX_MOVE_MS);
  });
});

test('AC1: reduced motion paints without any animation and resolves immediately', async () => {
  const dom = fakeDom({ reducedMotion: true });
  await withDom(dom, async () => {
    const result = await paintAgentCursor({ action: 'show', rect: { x: 10, y: 10, w: 40, h: 20 }, label: 'Wpisuję', rgb: GLOW_COLOR });
    assert.equal(result.moveMs, 0);
    const { style, cursor } = parts(dom);
    assert.equal(cursor.style.transitionDuration, '0ms');
    assert.match(style.textContent, /@media \(prefers-reduced-motion: reduce\) \{\s*\.cursor, \.box, \.label \{ transition: none !important; animation: none !important; \}/);
    assert.doesNotMatch(style.textContent, /@keyframes/);
  });
});

test('hide removes the cursor and label; an invisible target shows the label only; labels are text, never HTML', async () => {
  const dom = fakeDom();
  await withDom(dom, async () => {
    await paintAgentCursor({ action: 'show', rect: { x: 0, y: 0, w: 0, h: 0 }, label: 'Wysyłam plik<img>', lingerMs: 50 });
    const { cursor, box, label } = parts(dom);
    assert.equal(cursor.className, 'cursor hidden');
    assert.equal(box.className, 'box hidden');
    assert.equal(label.textContent, 'Wysyłam plik<img>');
    const hidden = await paintAgentCursor({ action: 'hide' });
    assert.deepEqual(hidden, { shown: false, moveMs: 0 });
    assert.equal(dom.attached.length, 0);
    assert.equal(globalThis.__cretliAgentCursorState, null);
  });
});

test('the cursor painter is self-contained and wired into the worker and packaging', () => {
  const source = paintAgentCursor.toString();
  assert.doesNotMatch(source, /\bimport\b|chrome\.|AGENT_CURSOR_|GLOW_COLOR/);
  assert.match(source, /mode: 'closed'/);
  const worker = readFileSync(new URL('../extensions/cretli-chrome/service-worker.js', import.meta.url), 'utf8');
  assert.match(worker, /func: paintAgentCursor/);
  for (const file of ['../scripts/package-chrome-extension.py', '../lib/browser/chrome-ext-local-install.js']) {
    assert.match(readFileSync(new URL(file, import.meta.url), 'utf8'), /'agent-cursor\.js'/);
  }
});

test('glow badge "Zatrzymaj agenta" stops only on a trusted click and never resumes', async () => {
  const dom = fakeDom();
  const sent = [];
  const savedChrome = globalThis.chrome;
  globalThis.chrome = { runtime: { sendMessage: async (message) => { sent.push(message); } } };
  try {
    await withDom(dom, async () => {
      paintGlow(true, GLOW_COLOR);
      const host = dom.attached[0];
      assert.equal(host.shadow.mode, 'closed');
      assert.match(host.style.cssText, /pointer-events:none/);
      const badge = host.shadow.children.find((node) => node.className === 'badge');
      const button = badge.children.find((node) => node.tagName === 'BUTTON');
      assert.equal(button.textContent, 'Zatrzymaj agenta');
      const click = button.listeners.click[0];
      let stopped = 0;
      const event = (isTrusted) => ({ isTrusted, preventDefault() {}, stopPropagation() { stopped += 1; } });
      click(event(false));
      assert.deepEqual(sent, [], 'a synthetic click must not stop the agent');
      click(event(true));
      assert.deepEqual(sent, [{ type: 'cretli-worker-command', command: 'stop-agent', source: 'badge' }]);
      assert.equal(stopped, 1);
    });
  } finally {
    if (savedChrome === undefined) delete globalThis.chrome; else globalThis.chrome = savedChrome;
  }
  const source = paintGlow.toString();
  assert.doesNotMatch(source, /resume/);
  // The only extension API the glow painter touches is the stop message.
  assert.deepEqual(source.match(/chrome\?\.[a-zA-Z?.]+/g), ['chrome?.runtime?.sendMessage?.']);
});
