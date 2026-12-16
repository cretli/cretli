// Fake-DOM tests of the blob download capture: the MAIN-world hook (blob-hook.js)
// together with the ISOLATED-world relay and trusted-event taint (content-script.js).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { installBlobDownloadHook } from '../extensions/cretli-chrome/blob-hook.js';
import { BLOB_CHUNK_BYTES, createBlobReceiver } from '../extensions/cretli-chrome/click-download.js';
import { createBlobPage } from './helpers/chrome-ext-blob-page.js';

const hex = () => crypto.randomBytes(24).toString('hex');
const tick = () => new Promise((resolve) => setImmediate(resolve));
// Results come from another vm realm: compare them as plain data.
const plain = (value) => JSON.parse(JSON.stringify(value));

async function until(predicate, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** Arms both worlds like the worker does and records what the content script reports. */
function armPage(page, { expireMs = 10_000 } = {}) {
  const config = { token: hex(), handoffEvent: `cretli-handoff-${hex()}` };
  const reports = [];
  page.setSendMessage(async (message) => { reports.push(message); return { ok: true }; });
  page.loadContentScript();
  const isolated = page.runIsolated((opts) => globalThis.__cretliExt.armDownload(opts),
    { token: config.token, maxBytes: 20 * 1024 * 1024, chunkBytes: BLOB_CHUNK_BYTES, expireMs });
  assert.deepEqual(plain(isolated), { armed: true });
  const main = page.runMain(installBlobDownloadHook, { handoffEvent: config.handoffEvent, maxBlobs: 3, maxBytes: 20 * 1024 * 1024, expireMs });
  assert.equal(main.ok, true);
  const link = page.runIsolated((opts) => globalThis.__cretliExt.linkDownload(opts), config);
  assert.deepEqual(plain(link), { linked: true });
  return {
    ...config, reports, main,
    agentClick: (selector) => plain(page.runIsolated((opts) => globalThis.__cretliExt.downloadClick(opts), { token: config.token, selector })),
    disarm: () => {
      page.runIsolated((key) => globalThis.__cretliExt.disarmDownload(key), config.token);
    },
  };
}

function originals(page) {
  const current = page.runMain(() => [URL.createObjectURL, HTMLElement.prototype.click, EventTarget.prototype.dispatchEvent]);
  return [...current];
}

function sameFunctions(actual, expected) {
  assert.equal(actual.length, expected.length);
  return actual.every((fn, i) => fn === expected[i]);
}

/** Installs a page button whose click handler builds a Blob and starts the download in one of three ways. */
function installInvoiceButton(page, { mode = 'click', type = 'application/pdf', body = '%PDF-1.7 invoice 7', name = 'Invoice 7.pdf', id = 'inv', revoke = true, delayMs = -1 } = {}) {
  page.runMain((opts) => {
    const button = document.createElement('button');
    button.id = opts.id;
    document.body.append(button);
    button.addEventListener('click', () => {
      const run = () => {
        const blob = new Blob([opts.body], { type: opts.type });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = opts.name;
        if (opts.mode === 'click') {
          document.body.append(a);
          a.click();
          a.remove();
        } else if (opts.mode === 'prototype-call') {
          HTMLElement.prototype.click.call(a);
        } else {
          // FileSaver.js saveAs: detached anchor + synthetic MouseEvent.
          a.dispatchEvent(new MouseEvent('click'));
        }
        if (opts.revoke) URL.revokeObjectURL(url);
      };
      if (opts.delayMs >= 0) setTimeout(run, opts.delayMs); else run();
    });
  }, { mode, type, body, name, id, revoke, delayMs });
}

function assemble(reports) {
  const receiver = createBlobReceiver();
  let file = null;
  for (const message of reports) {
    let step;
    if (message.type === 'cretli.blob.begin') step = receiver.begin(message);
    else if (message.type === 'cretli.blob.chunk') step = receiver.chunk(message);
    else if (message.type === 'cretli.blob.end') step = receiver.end();
    else continue;
    assert.equal(step.ok, true, JSON.stringify({ type: message.type, step }));
    if (step.file) file = step.file;
  }
  return file;
}

for (const mode of ['click', 'prototype-call', 'dispatch-detached']) {
  test(`AC1: ${mode} of <a download href="blob:"> after the agent click is held back and relayed (revoked immediately)`, async () => {
    const page = createBlobPage();
    const before = originals(page);
    installInvoiceButton(page, { mode });
    const armed = armPage(page);
    assert.equal(armed.main.hadActivationBeforeArm, false);
    assert.deepEqual(armed.agentClick('#inv'), { clicked: true, selector: '#inv' });
    await until(() => armed.reports.some((m) => m.type === 'cretli.blob.end'), 'end');
    assert.deepEqual(page.browserDownloads, [], 'Chrome download must not start');
    assert.ok(armed.reports.every((m) => m.token === armed.token));
    assert.ok(!armed.reports.some((m) => m.type === 'cretli.blob.error'));
    const file = assemble(armed.reports);
    assert.equal(Buffer.from(file.bytes).toString(), '%PDF-1.7 invoice 7');
    assert.equal(file.mime, 'application/pdf');
    assert.equal(file.filename, 'Invoice 7.pdf');
    // One capture per command: a second blob download in the same window passes through.
    page.runMain(() => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob(['%PDF-2'], { type: 'application/pdf' }));
      a.download = 'again.pdf';
      a.click();
    });
    assert.equal(page.browserDownloads.length, 1);
    armed.disarm();
    assert.ok(sameFunctions(originals(page), before));
    assert.equal(page.listenerCount(page.window), 0, page.listenerTypes(page.window).join(','));
  });
}

test('AC1: a multi-chunk Blob (> 1 MiB) is relayed in <= 1 MiB base64 messages', async () => {
  const page = createBlobPage();
  const size = Math.floor(2.5 * 1024 * 1024);
  const bytes = Buffer.alloc(size, 0x61);
  Buffer.from('%PDF-1.4\n').copy(bytes);
  installInvoiceButton(page, { body: bytes.toString('latin1') });
  const armed = armPage(page);
  armed.agentClick('#inv');
  await until(() => armed.reports.some((m) => m.type === 'cretli.blob.end'), 'end', 10_000);
  const chunks = armed.reports.filter((m) => m.type === 'cretli.blob.chunk');
  assert.equal(chunks.length, Math.ceil(size / BLOB_CHUNK_BYTES));
  for (const chunk of chunks) assert.ok(JSON.stringify(chunk).length < 1024 * 1024);
  const file = assemble(armed.reports);
  assert.equal(Buffer.compare(Buffer.from(file.bytes), bytes), 0);
  armed.disarm();
});

test('B1: page code reading globals or snooping messages finds no token and cannot get a forged relay accepted', async () => {
  const page = createBlobPage();
  // The page snoops every message and custom event it can observe from the start.
  page.runMain(() => {
    window.seen = [];
    window.addEventListener('message', (event) => window.seen.push(JSON.stringify(event.data)), true);
  });
  installInvoiceButton(page, { delayMs: 5 });
  const armed = armPage(page);
  const exposed = page.runMain(() => {
    const names = Object.getOwnPropertyNames(window).filter((name) => /cretli/i.test(name));
    // The private channel is a detached <span>; nothing is ever attached to the document.
    return JSON.stringify({ names, hook: typeof window.__cretliBlobHook, spans: document.querySelectorAll('span').length });
  });
  assert.deepEqual(JSON.parse(exposed), { names: [], hook: 'undefined', spans: 0 });
  assert.equal(page.runMain(() => window.seen.length), 0, 'arming posts no message the page could read');
  // Stronger than any real page: the forgery below even uses the worker's token.
  // Forged relays the page can attempt without the private channel: postMessage in the
  // old format with any token, and channel-style events on window and document.
  page.runMain((token) => {
    for (const candidate of [token, 'f'.repeat(48)]) {
      window.postMessage({ source: 'cretli-blob-hook', token: candidate, type: 'blob', buffer: new ArrayBuffer(8), mime: 'application/pdf', filename: 'x.pdf' }, '*');
    }
    const fake = document.createElement('span');
    fake.setAttribute('data-url', URL.createObjectURL(new Blob(['%PDF-forged'], { type: 'application/pdf' })));
    for (const target of [window, document, fake]) target.dispatchEvent(new Event('cretli-blob'));
  }, armed.token);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(armed.reports, [], 'no forged transfer reached the worker');
  // A forged relay is also rejected after the agent "go" when no a[download] activation happened.
  page.runMain(() => document.body.append(Object.assign(document.createElement('button'), { id: 'noop' })));
  armed.agentClick('#noop');
  page.runMain(() => window.dispatchEvent(new Event('cretli-blob')));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(armed.reports, []);
  // The genuine flow still works and nothing it carries is visible to the page.
  armed.agentClick('#inv');
  await until(() => armed.reports.some((m) => m.type === 'cretli.blob.end'), 'end');
  assert.equal(Buffer.from(assemble(armed.reports).bytes).toString(), '%PDF-1.7 invoice 7');
  const seen = page.runMain(() => JSON.stringify(window.seen));
  // Only the two messages the page forged itself: the real transfer posts nothing.
  assert.equal(JSON.parse(seen).length, 2);
  // Exactly one transfer per command: a second genuine-looking capture is not relayed.
  const count = armed.reports.length;
  page.runMain(() => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['%PDF-2'], { type: 'application/pdf' }));
    a.download = 'again.pdf';
    a.click();
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(armed.reports.length, count);
  armed.disarm();
});

test('B1: linking fails closed when the page answers the hand-off with its own node', () => {
  const page = createBlobPage();
  page.loadContentScript();
  const token = hex();
  const handoffEvent = `cretli-handoff-${hex()}`;
  page.setSendMessage(async () => ({ ok: true }));
  page.runIsolated((opts) => globalThis.__cretliExt.armDownload(opts), { token, expireMs: 50 });
  page.runMain(installBlobDownloadHook, { handoffEvent, expireMs: 50 });
  // A page that learned the name beats the content script to the one-shot listener.
  page.runMain((name) => window.dispatchEvent(new MouseEvent(name, { relatedTarget: document.createElement('span') })), handoffEvent);
  assert.deepEqual(plain(page.runIsolated((opts) => globalThis.__cretliExt.linkDownload(opts), { token, handoffEvent })), { error: 'E_INTERNAL' });
  page.runIsolated((key) => globalThis.__cretliExt.disarmDownload(key), token);
});

test('AC1: hooks and listeners are removed after an error, a stop (wrong token is a no-op) and the expiry timer', async () => {
  const page = createBlobPage();
  const before = originals(page);
  const baseline = page.listenerCount(page.window);
  // Error path: the page's Blob type is not PDF/CSV; the hook still relays, the worker rejects it.
  installInvoiceButton(page, { type: 'image/png', body: 'png' });
  const armed = armPage(page);
  armed.agentClick('#inv');
  await until(() => armed.reports.some((m) => m.type === 'cretli.blob.end'), 'end');
  assert.equal(page.runIsolated((key) => globalThis.__cretliExt.disarmDownload(key), 'f'.repeat(48)).disarmed, false);
  assert.ok(!sameFunctions(originals(page), before));
  armed.disarm();
  assert.ok(sameFunctions(originals(page), before));
  assert.equal(page.listenerCount(page.window), baseline);
  // Expiry: nobody disarms (worker restart); both worlds clean up on their own.
  const expiring = armPage(page, { expireMs: 30 });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.ok(sameFunctions(originals(page), before));
  assert.equal(page.listenerCount(page.window), baseline);
  assert.equal(page.pendingTimers(), 0);
  assert.equal(page.runMain(() => typeof window.__cretliBlobHook), 'undefined');
  void expiring;
});

test('AC1: a page that re-wraps click after arming keeps its wrapper when the hook is removed', () => {
  const page = createBlobPage();
  const armed = armPage(page);
  page.runMain(() => {
    const inner = HTMLElement.prototype.click;
    HTMLElement.prototype.click = function pageClick() { return inner.apply(this, arguments); };
  });
  armed.disarm();
  assert.equal(page.runMain(() => HTMLElement.prototype.click.name), 'pageClick');
});

test('AC2a: browser activation (isActive) during the command: the click is not held back, E_DOWNLOAD_AMBIGUOUS', async () => {
  const page = createBlobPage({ hasBeenActive: true });
  installInvoiceButton(page);
  const armed = armPage(page);
  assert.equal(armed.main.hadActivationBeforeArm, true);
  page.activation.isActive = true; // a real user gesture within the last 5 s
  armed.agentClick('#inv');
  await until(() => armed.reports.length > 0, 'report');
  assert.deepEqual(armed.reports.map((m) => [m.type, m.code]), [['cretli.blob.error', 'E_DOWNLOAD_AMBIGUOUS']]);
  assert.equal(page.browserDownloads.length, 1);
  armed.disarm();
});

test('AC2a: hasBeenActive false -> true since arming (activation already consumed) is ambiguous; earlier activation alone is not', async () => {
  const fresh = createBlobPage({ hasBeenActive: false });
  installInvoiceButton(fresh);
  const armed = armPage(fresh);
  fresh.activation.hasBeenActive = true; // sticky activation appeared, isActive consumed (window.open)
  fresh.activation.isActive = false;
  armed.agentClick('#inv');
  await until(() => armed.reports.length > 0, 'report');
  assert.equal(armed.reports[0].code, 'E_DOWNLOAD_AMBIGUOUS');
  assert.equal(fresh.browserDownloads.length, 1);
  armed.disarm();

  // Control: the user interacted long before arming (hasBeenActive already true, isActive false).
  const earlier = createBlobPage({ hasBeenActive: true });
  installInvoiceButton(earlier);
  const control = armPage(earlier);
  control.agentClick('#inv');
  await until(() => control.reports.some((m) => m.type === 'cretli.blob.end'), 'end');
  assert.deepEqual(earlier.browserDownloads, []);
  control.disarm();
});

test('AC2a: page capture keydown listener with stopImmediatePropagation (registered before arming) cannot hide the user', async () => {
  const page = createBlobPage();
  page.runMain(() => {
    window.addEventListener('keydown', (event) => {
      event.stopImmediatePropagation();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob(['%PDF-1.4 user'], { type: 'application/pdf' }));
      a.download = 'user.pdf';
      a.click();
    }, true);
    document.body.append(Object.assign(document.createElement('button'), { id: 'noop' }));
  });
  const armed = armPage(page);
  armed.agentClick('#noop');
  page.userKey();
  await until(() => armed.reports.length > 0, 'report');
  // ISOLATED keydown listener never ran; the activation layer still caught it.
  assert.deepEqual(armed.reports.map((m) => m.code), ['E_DOWNLOAD_AMBIGUOUS']);
  assert.equal(page.browserDownloads.length, 1);
  assert.equal(page.browserDownloads[0].download, 'user.pdf');
  armed.disarm();
});

test('AC2b: a trusted user event taints the whole command window; a later a.click() is not held back', async () => {
  const page = createBlobPage({ hasBeenActive: true });
  installInvoiceButton(page, { delayMs: 20 });
  const armed = armPage(page);
  armed.agentClick('#inv');
  // A trusted pointer event without activation bookkeeping: only layer 2 can see it.
  page.trustedEvent(page.document.body, 'pointerdown');
  await until(() => armed.reports.length > 0, 'taint report');
  assert.deepEqual(armed.reports.map((m) => [m.type, m.code]), [['cretli.blob.error', 'E_DOWNLOAD_AMBIGUOUS']]);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(page.browserDownloads.length, 1, 'the delayed download went to Chrome');
  assert.ok(!armed.reports.some((m) => m.type === 'cretli.blob.begin'));
  armed.disarm();
});

test('AC2b/c: each trusted event type taints; the agent synthetic click does not', async () => {
  for (const type of ['pointerdown', 'mousedown', 'click', 'keydown', 'submit']) {
    const page = createBlobPage();
    const armed = armPage(page);
    page.trustedEvent(page.document.body, type);
    await until(() => armed.reports.length > 0, type);
    assert.equal(armed.reports[0].code, 'E_DOWNLOAD_AMBIGUOUS', type);
    armed.disarm();
  }
  const page = createBlobPage();
  page.runMain(() => document.body.append(Object.assign(document.createElement('button'), { id: 'plain' })));
  const armed = armPage(page);
  page.runMain(() => document.querySelectorAll('#plain')[0].dispatchEvent(new MouseEvent('click', { bubbles: true })));
  armed.agentClick('#plain');
  await tick(); await tick();
  assert.deepEqual(armed.reports, []);
  armed.disarm();
});

test('AC2d: http(s) anchors, blob URLs created before the agent click and the 4th Blob pass through untouched', async () => {
  const page = createBlobPage();
  // Created before arming / before the agent click.
  page.runMain(() => { window.earlyUrl = URL.createObjectURL(new Blob(['%PDF-early'], { type: 'application/pdf' })); });
  page.runMain(() => {
    const button = document.createElement('button');
    button.id = 'mixed';
    document.body.append(button);
    window.lateBeforeClick = null;
    button.addEventListener('click', () => {
      const https = document.createElement('a');
      https.href = 'https://shop.example.com/invoice.pdf';
      https.download = 'remote.pdf';
      https.click();
      const early = document.createElement('a');
      early.href = window.earlyUrl;
      early.download = 'early.pdf';
      early.click();
      const urls = [1, 2, 3, 4].map((n) => URL.createObjectURL(new Blob([`%PDF-${n}`], { type: 'application/pdf' })));
      const fourth = document.createElement('a');
      fourth.href = urls[3];
      fourth.download = 'fourth.pdf';
      fourth.click();
      const noDownloadAttr = document.createElement('a');
      noDownloadAttr.href = urls[0];
      noDownloadAttr.click();
    });
  });
  const armed = armPage(page);
  armed.agentClick('#mixed');
  await tick(); await tick();
  assert.deepEqual(page.browserDownloads.map((d) => d.download), ['remote.pdf', 'early.pdf', 'fourth.pdf']);
  assert.equal(page.navigations.length, 1);
  assert.deepEqual(armed.reports, [], 'nothing captured: the worker times out');
  armed.disarm();
});

test('AC2d: a page download between arming and the agent click is not captured', async () => {
  const page = createBlobPage();
  const armed = armPage(page);
  page.runMain(() => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['%PDF-self'], { type: 'application/pdf' }));
    a.download = 'self.pdf';
    a.click();
  });
  assert.equal(page.browserDownloads.length, 1);
  await tick(); await tick();
  assert.deepEqual(armed.reports, []);
  armed.disarm();
});

test('AC2e: the same blob URL downloaded in another tab is untouched while the agent tab is armed', async () => {
  const agent = createBlobPage();
  const other = createBlobPage();
  installInvoiceButton(agent);
  const armed = armPage(agent);
  // The other tab runs its own document: no hook was ever injected there.
  other.runMain(() => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['%PDF-other'], { type: 'application/pdf' }));
    a.download = 'other.pdf';
    a.click();
    a.dispatchEvent(new MouseEvent('click'));
  });
  assert.equal(other.browserDownloads.length, 2);
  armed.agentClick('#inv');
  await until(() => armed.reports.some((m) => m.type === 'cretli.blob.end'), 'end');
  assert.deepEqual(agent.browserDownloads, []);
  assert.equal(other.browserDownloads.length, 2);
  armed.disarm();
});

test('AC3: a Blob over 20 MiB is reported as E_LIMIT and left to Chrome', async () => {
  const page = createBlobPage();
  page.runMain(() => {
    const button = document.createElement('button');
    button.id = 'big';
    document.body.append(button);
    button.addEventListener('click', () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([new Uint8Array(20 * 1024 * 1024 + 1)], { type: 'application/pdf' }));
      a.download = 'big.pdf';
      a.click();
    });
  });
  const armed = armPage(page);
  armed.agentClick('#big');
  await until(() => armed.reports.length > 0, 'limit');
  assert.deepEqual(armed.reports.map((m) => m.code), ['E_LIMIT']);
  assert.equal(page.browserDownloads.length, 1);
  armed.disarm();
});

test('B2: MAIN getters replaced with ()=>false plus an earlier stopImmediatePropagation keydown listener cannot capture a user download', async () => {
  const page = createBlobPage({ hasBeenActive: false });
  page.runMain(() => {
    // Page code that ran before arming: blinds the MAIN-world activation flags ...
    Object.defineProperty(UserActivation.prototype, 'isActive', { get: () => false, configurable: true });
    Object.defineProperty(UserActivation.prototype, 'hasBeenActive', { get: () => false, configurable: true });
    // ... and hides the user's key from later capture listeners on window.
    window.addEventListener('keydown', (event) => {
      event.stopImmediatePropagation();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob(['%PDF-1.4 user'], { type: 'application/pdf' }));
      a.download = 'user.pdf';
      a.click();
    }, true);
    document.body.append(Object.assign(document.createElement('button'), { id: 'noop' }));
  });
  const armed = armPage(page);
  armed.agentClick('#noop');
  page.userKey(page.document.body);
  await until(() => armed.reports.length > 0, 'report');
  assert.deepEqual(armed.reports.map((m) => [m.type, m.code]), [['cretli.blob.error', 'E_DOWNLOAD_AMBIGUOUS']]);
  assert.equal(page.browserDownloads.length, 1, 'the native user download was not suppressed');
  assert.equal(page.browserDownloads[0].download, 'user.pdf');
  armed.disarm();
});

test('B2: the ISOLATED activation check also covers a consumed activation (hasBeenActive false -> true) with patched MAIN getters', async () => {
  const page = createBlobPage({ hasBeenActive: false });
  page.runMain(() => {
    Object.defineProperty(UserActivation.prototype, 'isActive', { get: () => false, configurable: true });
    Object.defineProperty(UserActivation.prototype, 'hasBeenActive', { get: () => false, configurable: true });
  });
  installInvoiceButton(page);
  const armed = armPage(page);
  page.activation.hasBeenActive = true; // sticky activation appeared; isActive already consumed
  armed.agentClick('#inv');
  await until(() => armed.reports.length > 0, 'report');
  assert.equal(armed.reports[0].code, 'E_DOWNLOAD_AMBIGUOUS');
  assert.equal(page.browserDownloads.length, 1);
  armed.disarm();
});

test('B2: MAIN-world activation filter fails closed when the getters are missing or throw', async () => {
  for (const patch of [
    () => { delete UserActivation.prototype.isActive; },
    () => Object.defineProperty(UserActivation.prototype, 'isActive', { get() { throw new Error('x'); }, configurable: true }),
  ]) {
    const page = createBlobPage();
    page.runMain(patch);
    installInvoiceButton(page);
    const armed = armPage(page);
    armed.agentClick('#inv');
    await until(() => armed.reports.length > 0, 'report');
    assert.equal(armed.reports[0].code, 'E_DOWNLOAD_AMBIGUOUS');
    assert.equal(page.browserDownloads.length, 1, 'download proceeds natively');
    armed.disarm();
  }
});

test('B2: trusted-event taint listeners sit on document and window in capture phase', () => {
  const page = createBlobPage();
  const armed = armPage(page);
  for (const type of ['pointerdown', 'mousedown', 'click', 'keydown', 'submit']) {
    assert.ok(page.listenerTypes(page.window).includes(type), `window ${type}`);
    assert.ok(page.listenerTypes(page.document).includes(type), `document ${type}`);
  }
  armed.disarm();
  assert.equal(page.listenerCount(page.document), 0);
});

/** Page code that ran before arming: blinds MAIN activation flags and hides the user's key. */
function blindPage(page, extraPatch = null) {
  page.runMain(() => {
    Object.defineProperty(UserActivation.prototype, 'isActive', { get: () => false, configurable: true });
    Object.defineProperty(UserActivation.prototype, 'hasBeenActive', { get: () => false, configurable: true });
    window.addEventListener('keydown', (event) => {
      event.stopImmediatePropagation();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob(['%PDF-1.4 user'], { type: 'application/pdf' }));
      a.download = 'user.pdf';
      a.click();
    }, true);
    document.body.append(Object.assign(document.createElement('button'), { id: 'noop' }));
  });
  if (extraPatch) page.runMain(extraPatch);
}

test('B2 round 3: a patched Element.prototype.getAttribute cannot fake the ISOLATED "clear"; the user download proceeds', async () => {
  const page = createBlobPage({ hasBeenActive: false });
  blindPage(page, () => {
    const inner = Element.prototype.getAttribute;
    Element.prototype.getAttribute = function getAttribute(name) {
      return /verdict|check/.test(name) ? 'clear' : inner.call(this, name);
    };
  });
  const armed = armPage(page);
  armed.agentClick('#noop');
  page.userKey(page.document.body);
  await until(() => armed.reports.length > 0, 'report');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(armed.reports.map((m) => [m.type, m.code]), [['cretli.blob.error', 'E_DOWNLOAD_AMBIGUOUS']]);
  assert.equal(page.browserDownloads.length, 1, 'native user download not suppressed');
  assert.deepEqual(page.fetched, [], 'no bytes read by the ISOLATED world');
  armed.disarm();
});

test('B2 round 3: a page that patches every MAIN primitive can only suppress its own download: E_DOWNLOAD_AMBIGUOUS, no bytes', async () => {
  const page = createBlobPage({ hasBeenActive: false });
  blindPage(page, () => {
    const inner = EventTarget.prototype.dispatchEvent;
    EventTarget.prototype.dispatchEvent = function dispatchEvent(event) {
      const result = inner.call(this, event);
      if (event.type !== 'cretli-check') return result;
      event.defaultPrevented = true; // fake "clear" after the ISOLATED world said no
      return false;
    };
  });
  const armed = armPage(page);
  armed.agentClick('#noop');
  page.userKey(page.document.body);
  await until(() => armed.reports.length > 0, 'report');
  await new Promise((resolve) => setTimeout(resolve, 20));
  // Documented outcome (docs section 5): the page blocked its own download, nothing is captured.
  assert.deepEqual(armed.reports.map((m) => [m.type, m.code]), [['cretli.blob.error', 'E_DOWNLOAD_AMBIGUOUS']]);
  assert.equal(page.browserDownloads.length, 0);
  assert.deepEqual(page.fetched, []);
  assert.ok(!armed.reports.some((m) => m.type === 'cretli.blob.begin'));
  armed.disarm();
});

test('F1: only a blob: URL of the document origin is fetched; foreign and opaque origins end with E_TYPE', async () => {
  const foreign = createBlobPage();
  // Pre-arm patch that rewrites every new blob URL to another origin.
  foreign.runMain(() => {
    const inner = URL.createObjectURL;
    URL.createObjectURL = function createObjectURL(blob) { return inner.call(this, blob).replace('shop.example.com', 'evil.example.net'); };
  });
  installInvoiceButton(foreign);
  const armed = armPage(foreign);
  armed.agentClick('#inv');
  await until(() => armed.reports.length > 0, 'report');
  assert.deepEqual(armed.reports.map((m) => m.code), ['E_TYPE']);
  assert.deepEqual(foreign.fetched, []);
  armed.disarm();

  const opaque = createBlobPage({ origin: 'null' });
  installInvoiceButton(opaque);
  const sandboxed = armPage(opaque);
  sandboxed.agentClick('#inv');
  await until(() => sandboxed.reports.length > 0, 'report');
  assert.deepEqual(sandboxed.reports.map((m) => m.code), ['E_TYPE']);
  assert.deepEqual(opaque.fetched, []);
  sandboxed.disarm();

  // Control: the document's own origin is fetched exactly once.
  const own = createBlobPage();
  installInvoiceButton(own);
  const ok = armPage(own);
  ok.agentClick('#inv');
  await until(() => ok.reports.some((m) => m.type === 'cretli.blob.end'), 'end');
  assert.equal(own.fetched.length, 1);
  assert.ok(own.fetched[0].startsWith('blob:https://shop.example.com/'));
  ok.disarm();
});

test('content script rejects malformed arm requests and unknown tokens', () => {
  const page = createBlobPage();
  page.loadContentScript();
  assert.deepEqual(plain(page.runIsolated((opts) => globalThis.__cretliExt.armDownload(opts), { token: 'nope' })), { error: 'E_INTERNAL' });
  assert.deepEqual(plain(page.runIsolated((opts) => globalThis.__cretliExt.linkDownload(opts), { token: 'a'.repeat(48), handoffEvent: 'x' })), { error: 'E_INTERNAL' });
  assert.deepEqual(plain(page.runIsolated((opts) => globalThis.__cretliExt.downloadClick(opts), { token: 'a'.repeat(48), selector: '#x' })), { error: 'E_INTERNAL' });
  assert.equal(page.runMain(installBlobDownloadHook, { handoffEvent: 'bad' }).ok, false);
  assert.equal(page.listenerCount(page.window), 0);
});
