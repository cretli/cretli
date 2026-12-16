import test from 'node:test';
import assert from 'node:assert/strict';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';

let importIndex = 0;

function createPage(storage) {
  const elements = new Map();
  const documentListeners = new Map();
  const events = [];
  const element = (id) => {
    if (!elements.has(id)) {
      const listeners = new Map();
      elements.set(id, {
        hidden: id === 'restart-server-loading-modal',
        style: {}, textContent: '',
        addEventListener(type, fn) { listeners.set(type, fn); },
        fire(type) { listeners.get(type)?.(); },
        querySelector(selector) { return selector === '.chat-settings-backdrop' ? element('backdrop') : element('spinner'); },
      });
    }
    return elements.get(id);
  };
  return {
    elements,
    document: {
      hidden: false,
      createTreeWalker() { return {}; },
      getElementById: element,
      addEventListener(type, fn) { documentListeners.set(type, fn); },
      fire(type, event) { documentListeners.get(type)?.(event); },
    },
    window: {
      addEventListener() {},
      dispatchEvent(event) { events.push(event); },
    },
    sessionStorage: {
      getItem(key) { return storage.get(key) ?? null; },
      setItem(key, value) { storage.set(key, value); },
      removeItem(key) { storage.delete(key); },
    },
    events,
  };
}

async function withPage(storage, run) {
  const previous = {
    document: globalThis.document, window: globalThis.window,
    sessionStorage: globalThis.sessionStorage,
    setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval,
    fetch: globalThis.fetch,
  };
  const page = createPage(storage);
  globalThis.document = page.document;
  globalThis.window = page.window;
  globalThis.sessionStorage = page.sessionStorage;
  const timers = new Map();
  let nextTimer = 0;
  try {
    const coordinator = await import(`../app_front/app/serverRestartCoordinator.js?modal-test-${++importIndex}`);
    globalThis.setTimeout = (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms, kind: 'timeout' }); return id; };
    globalThis.clearTimeout = (id) => timers.delete(id);
    globalThis.setInterval = (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms, kind: 'interval' }); return id; };
    globalThis.clearInterval = (id) => timers.delete(id);
    await run({ page, coordinator, timers });
  } finally {
    Object.assign(globalThis, previous);
  }
}

async function runTimeout(timers, ms) {
  const entry = [...timers.entries()].find(([, timer]) => timer.kind === 'timeout' && timer.ms === ms);
  assert.ok(entry, `timer ${ms} ms exists`);
  timers.delete(entry[0]);
  entry[1].fn();
  for (let i = 0; i < 10; i += 1) await new Promise(setImmediate);
}

function assertFinalModal(page, title) {
  assert.equal(page.document.getElementById('restart-server-loading-modal').hidden, false);
  assert.ok([
    en.serverRestart[title],
    pl.serverRestart[title],
  ].includes(page.document.getElementById('restart-server-loading-text').textContent));
  assert.equal(page.document.getElementById('restart-server-loading-close').style.display, 'inline-block');
}

for (const action of ['button', 'backdrop', 'Escape']) {
  test(`restart modal ${action} hides it while polling remains scheduled`, async () => {
    const storage = new Map();
    await withPage(storage, async ({ page, coordinator, timers }) => {
      coordinator.initServerRestartCoordinator();
      assert.equal(coordinator.observeServerRestart({ serverInstanceToken: 'old-instance' }), true);
      assert.equal(page.document.getElementById('restart-server-loading-modal').hidden, false);
      assert.match(page.document.getElementById('restart-server-loading-elapsed').textContent, /0/);
      if (action === 'button') page.document.getElementById('restart-server-loading-close').fire('click');
      if (action === 'backdrop') page.document.getElementById('backdrop').fire('click');
      if (action === 'Escape') page.document.fire('keydown', { key: 'Escape', preventDefault() {} });
      assert.equal(page.document.getElementById('restart-server-loading-modal').hidden, true);
      assert.equal(coordinator.isServerRestartActive(), true);
      assert.ok(timers.size >= 2, 'elapsed updates and recovery polling continue');
      assert.equal(JSON.parse(storage.get('cretli-server-restart')).modalHidden, true);
      assert.equal(page.events.at(-1).detail.active, true);
    });
  });
}

test('a hidden restart stays hidden after page reload while polling resumes', async () => {
  const storage = new Map();
  await withPage(storage, async ({ page, coordinator }) => {
    coordinator.initServerRestartCoordinator();
    coordinator.observeServerRestart({ serverInstanceToken: 'old-instance' });
    page.document.getElementById('restart-server-loading-close').fire('click');
  });
  await withPage(storage, async ({ page, coordinator, timers }) => {
    coordinator.initServerRestartCoordinator();
    assert.equal(page.document.getElementById('restart-server-loading-modal').hidden, true);
    assert.equal(coordinator.isServerRestartActive(), true);
    assert.ok(timers.size >= 2);
    assert.equal(page.events.at(-1).detail.active, true);
  });
});

test('hiding the modal keeps the recovery event and completion flow', async () => {
  await withPage(new Map(), async ({ page, coordinator, timers }) => {
    globalThis.fetch = async () => new Response(JSON.stringify({
      ok: true,
      serverInstanceToken: 'new-instance',
      lifecycle: { state: 'ready' },
    }), { status: 200 });
    coordinator.initServerRestartCoordinator();
    coordinator.observeServerRestart({ serverInstanceToken: 'old-instance' });
    page.document.getElementById('restart-server-loading-close').fire('click');
    await runTimeout(timers, 1000);
    await runTimeout(timers, 750);
    assert.ok(page.events.some((event) => event.type === 'cretli-server-restart-ready'));
    assert.equal(page.document.getElementById('restart-server-loading-modal').hidden, true);
    coordinator.notifyServerRestartRecoveryComplete();
    assert.equal(coordinator.isServerRestartActive(), false);
    assertFinalModal(page, 'restoredTitle');
    assert.ok([...timers.values()].some((timer) => timer.kind === 'timeout' && timer.ms === 1800));
  });
});

for (const reload of [false, true]) {
  test(`hidden restart shows a final failure ${reload ? 'after reload' : 'without reload'}`, async () => {
    const storage = new Map();
    const start = async ({ page, coordinator, timers }) => {
      coordinator.initServerRestartCoordinator();
      if (!reload) coordinator.observeServerRestart({ serverInstanceToken: 'old-instance' });
      assert.equal(page.document.getElementById('restart-server-loading-modal').hidden, true);
      const originalNow = Date.now;
      Date.now = () => originalNow() + 150001;
      try {
        await runTimeout(timers, reload ? 100 : 1000);
      } finally {
        Date.now = originalNow;
      }
      assert.equal(coordinator.isServerRestartActive(), false);
      assertFinalModal(page, 'failedTitle');
      assert.equal(storage.has('cretli-server-restart'), false);
      assert.equal(coordinator.observeServerRestart({ serverInstanceToken: 'later-instance' }), true);
      assert.equal(page.document.getElementById('restart-server-loading-modal').hidden, false);
    };
    if (reload) {
      await withPage(storage, async ({ page, coordinator }) => {
        coordinator.initServerRestartCoordinator();
        coordinator.observeServerRestart({ serverInstanceToken: 'old-instance' });
        page.document.getElementById('restart-server-loading-close').fire('click');
      });
      await withPage(storage, start);
    } else {
      await withPage(storage, async (context) => {
        context.coordinator.initServerRestartCoordinator();
        context.coordinator.observeServerRestart({ serverInstanceToken: 'old-instance' });
        context.page.document.getElementById('restart-server-loading-close').fire('click');
        await start(context);
      });
    }
  });
}

test('hidden restart shows a final success after reload', async () => {
  const storage = new Map();
  await withPage(storage, async ({ page, coordinator }) => {
    coordinator.initServerRestartCoordinator();
    coordinator.observeServerRestart({ serverInstanceToken: 'old-instance' });
    page.document.getElementById('restart-server-loading-close').fire('click');
  });
  await withPage(storage, async ({ page, coordinator, timers }) => {
    globalThis.fetch = async () => new Response(JSON.stringify({
      ok: true,
      serverInstanceToken: 'new-instance',
      lifecycle: { state: 'ready' },
    }), { status: 200 });
    coordinator.initServerRestartCoordinator();
    assert.equal(page.document.getElementById('restart-server-loading-modal').hidden, true);
    await runTimeout(timers, 100);
    await runTimeout(timers, 750);
    assert.ok(page.events.some((event) => event.type === 'cretli-server-restart-ready'));
    assert.equal(page.document.getElementById('restart-server-loading-modal').hidden, true);
    coordinator.notifyServerRestartRecoveryComplete();
    assertFinalModal(page, 'restoredTitle');
    assert.equal(coordinator.isServerRestartActive(), false);
    assert.equal(storage.has('cretli-server-restart'), false);
    assert.equal(coordinator.observeServerRestart({ serverInstanceToken: 'later-instance' }), true);
    assert.equal(page.document.getElementById('restart-server-loading-modal').hidden, false);
  });
});

test('reload during hidden recovering phase shows the final success', async () => {
  const storage = new Map([['cretli-server-restart', JSON.stringify({
    phase: 'recovering',
    source: 'server',
    previousToken: 'old-instance',
    startedAt: Date.now(),
    recoveringSince: Date.now(),
    modalHidden: true,
  })]]);
  await withPage(storage, async ({ page, coordinator, timers }) => {
    coordinator.initServerRestartCoordinator();
    assertFinalModal(page, 'restoredTitle');
    assert.equal(coordinator.isServerRestartActive(), false);
    assert.equal(storage.has('cretli-server-restart'), false);
    assert.ok([...timers.values()].some((timer) => timer.kind === 'timeout' && timer.ms === 1800));
  });
});
