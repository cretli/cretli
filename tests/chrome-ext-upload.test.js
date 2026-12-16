import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import { createFixture, ctxFor, openShopTab, OWNER } from './helpers/chrome-ext-fixture.js';
import { SAFE_MESSAGES, UPLOAD_CHUNK_BYTES } from '../lib/browser/cretli-extension-bridge.js';

const contentScriptSource = fs.readFileSync(
  new URL('../extensions/cretli-chrome/content-script.js', import.meta.url),
  'utf8',
);

function makeFakeAab(size) {
  const buf = crypto.randomBytes(size);
  // ZIP local file header magic (PK\x03\x04) so .aab bypasses non-package consent card.
  buf[0] = 0x50;
  buf[1] = 0x4b;
  buf[2] = 0x03;
  buf[3] = 0x04;
  return buf;
}

test('large .aab upload streams in 4 MiB chunks over WebSocket and reassembles byte-for-byte', async () => {
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient();
    const tabId = await openShopTab(fx, client);
    fx.store.approveDomain(OWNER, 'shop.example.com', { interact: true });

    // 5 MiB .aab exceeds the 512 KiB inline threshold and splits into two chunks (4 MiB + 1 MiB).
    const payloadSize = UPLOAD_CHUNK_BYTES + 1024 * 1024;
    const original = makeFakeAab(payloadSize);
    const aabPath = path.join(fx.root, 'release-0.6.6.aab');
    fs.writeFileSync(aabPath, original);

    const seenCommands = [];
    const receivedChunks = [];
    client.respondWith((cmd) => {
      seenCommands.push(cmd.name);
      if (cmd.name === 'upload_begin') {
        assert.equal(cmd.args.selector, 'input[type=file]');
        assert.equal(cmd.args.dropSelector, '.play-dropzone');
        assert.equal(cmd.args.files.length, 1);
        assert.equal(cmd.args.files[0].name, 'release-0.6.6.aab');
        assert.equal(cmd.args.files[0].size, payloadSize);
        assert.equal(cmd.args.files[0].chunks, 2);
        return { ok: true, data: { uploadId: cmd.args.uploadId, ready: true } };
      }
      if (cmd.name === 'upload_chunk') {
        const raw = Buffer.from(cmd.args.base64, 'base64');
        assert.ok(raw.length <= UPLOAD_CHUNK_BYTES, 'chunk must not exceed 4 MiB');
        receivedChunks[cmd.args.chunkIndex] = raw;
        return { ok: true, data: { received: cmd.args.chunkIndex + 1 } };
      }
      if (cmd.name === 'upload_commit') {
        assert.equal(cmd.args.dropSelector, '.play-dropzone');
        assert.equal(cmd.args.verify, true);
        assert.equal(cmd.args.verify_timeout_ms, 2500);
        return {
          ok: true,
          data: {
            uploaded: 1,
            selector: cmd.args.selector,
            dropSelector: cmd.args.dropSelector,
            observed: true,
            observedBy: 'network',
            secretCookie: 'must-be-stripped',
          },
        };
      }
      return null;
    });

    const outcome = await fx.bridge.execute(ctxFor(), 'upload_files', {
      tabId,
      selector: 'input[type=file]',
      dropSelector: '.play-dropzone',
      files: [{ path: aabPath }],
      verify: true,
      verify_timeout_ms: 2500,
    });
    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.data, {
      uploaded: 1,
      selector: 'input[type=file]',
      dropSelector: '.play-dropzone',
      observed: true,
      observedBy: 'network',
    });
    assert.deepEqual(seenCommands, ['upload_begin', 'upload_chunk', 'upload_chunk', 'upload_commit']);
    assert.equal(Buffer.concat(receivedChunks).equals(original), true);
  } finally {
    await fx.close();
  }
});

test('chunked upload retries after WebSocket disconnect, aborts stale uploadId, and succeeds', async () => {
  const fx = await createFixture({
    uploadChunkBytes: 1024,
    uploadInlineMaxBytes: 512,
    uploadMaxRetries: 2,
    uploadReconnectWaitMs: 3000,
  });
  try {
    const client1 = await fx.pairedClient();
    const tabId = await openShopTab(fx, client1);
    fx.store.approveDomain(OWNER, 'shop.example.com', { interact: true });

    const original = makeFakeAab(2500);
    const aabPath = path.join(fx.root, 'retry.aab');
    fs.writeFileSync(aabPath, original);

    let firstUploadId = '';
    const abortedIds = [];
    const reassembled = [];
    let busyDuringUpload = null;

    client1.respondWith(async (cmd) => {
      if (cmd.name === 'upload_begin') {
        firstUploadId = cmd.args.uploadId;
        return { ok: true, data: { uploadId: cmd.args.uploadId, ready: true } };
      }
      if (cmd.name === 'upload_chunk' && cmd.args.chunkIndex === 0) {
        return { ok: true, data: { received: 1 } };
      }
      if (cmd.name === 'upload_chunk' && cmd.args.chunkIndex === 1) {
        // Simulate MV3 service worker disconnecting mid-upload.
        await client1.close();
        // Check that another command cannot interleave while upload retry is waiting.
        busyDuringUpload = await fx.bridge.execute(ctxFor(), 'page_state', { tabId });
        // Reconnect the same paired installation.
        const client2 = fx.client();
        await client2.open();
        // The server can send upload_abort in the same frame batch as authed.
        client2.respondWith((cmd2) => {
          if (cmd2.name === 'upload_abort') {
            abortedIds.push(cmd2.args.uploadId);
            return { ok: true, data: { aborted: true } };
          }
          if (cmd2.name === 'upload_begin') {
            assert.notEqual(cmd2.args.uploadId, firstUploadId);
            return { ok: true, data: { uploadId: cmd2.args.uploadId, ready: true } };
          }
          if (cmd2.name === 'upload_chunk') {
            reassembled[cmd2.args.chunkIndex] = Buffer.from(cmd2.args.base64, 'base64');
            return { ok: true, data: { received: cmd2.args.chunkIndex + 1 } };
          }
          if (cmd2.name === 'upload_commit') {
            return { ok: true, data: { uploaded: 1, selector: cmd2.args.selector, observed: true, observedBy: 'dom' } };
          }
          return null;
        });
        client2.json({ type: 'auth', installId: client1.paired.installId, token: client1.paired.token });
        await client2.next('authed');
        return null;
      }
      return null;
    });

    const outcome = await fx.bridge.execute(ctxFor(), 'upload_files', {
      tabId,
      selector: 'input[type=file]',
      files: [{ path: aabPath }],
    });
    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.data, { uploaded: 1, selector: 'input[type=file]', observed: true, observedBy: 'dom' });
    assert.deepEqual(abortedIds, [firstUploadId]);
    assert.equal(Buffer.concat(reassembled).equals(original), true);
    // While disconnected, page_state fails with E_DISCONNECTED or E_BUSY (never executes).
    assert.equal(busyDuringUpload.ok, false);
    assert.ok(['E_DISCONNECTED', 'E_BUSY'].includes(busyDuringUpload.error.code));
  } finally {
    await fx.close();
  }
});

test('chunked upload aborts tab buffer on non-disconnect error and surfaces E_UPLOAD_NOT_OBSERVED', async () => {
  const fx = await createFixture({
    uploadChunkBytes: 1024,
    uploadInlineMaxBytes: 512,
    uploadMaxRetries: 1,
    uploadReconnectWaitMs: 500,
  });
  try {
    const client = await fx.pairedClient();
    const tabId = await openShopTab(fx, client);
    fx.store.approveDomain(OWNER, 'shop.example.com', { interact: true });

    const aabPath = path.join(fx.root, 'err.aab');
    fs.writeFileSync(aabPath, makeFakeAab(2500));

    // 1. Mid-chunk non-disconnect error triggers upload_abort and does not retry.
    const seen = [];
    client.respondWith((cmd) => {
      seen.push(cmd.name);
      if (cmd.name === 'upload_begin') return { ok: true, data: { uploadId: cmd.args.uploadId, ready: true } };
      if (cmd.name === 'upload_chunk' && cmd.args.chunkIndex === 0) return { ok: true, data: { received: 1 } };
      if (cmd.name === 'upload_chunk' && cmd.args.chunkIndex === 1) return { ok: false, error: { code: 'E_INTERNAL', message: 'boom' } };
      if (cmd.name === 'upload_abort') return { ok: true, data: { aborted: true } };
      return null;
    });
    const failed = await fx.bridge.execute(ctxFor(), 'upload_files', { tabId, selector: 'input[type=file]', files: [{ path: aabPath }] });
    assert.equal(failed.ok, false);
    assert.equal(failed.error.code, 'E_INTERNAL');
    assert.deepEqual(seen, ['upload_begin', 'upload_chunk', 'upload_chunk', 'upload_abort']);

    // 2. Commit returning E_UPLOAD_NOT_OBSERVED surfaces static safe message.
    client.respondWith((cmd) => {
      if (cmd.name === 'upload_begin') return { ok: true, data: { uploadId: cmd.args.uploadId, ready: true } };
      if (cmd.name === 'upload_chunk') return { ok: true, data: { received: cmd.args.chunkIndex + 1 } };
      if (cmd.name === 'upload_commit') return { ok: false, error: { code: 'E_UPLOAD_NOT_OBSERVED', message: 'raw page text' } };
      return null;
    });
    const unobserved = await fx.bridge.execute(ctxFor(), 'upload_files', { tabId, selector: 'input[type=file]', files: [{ path: aabPath }] });
    assert.equal(unobserved.ok, false);
    assert.deepEqual(unobserved.error, {
      code: 'E_UPLOAD_NOT_OBSERVED',
      message: SAFE_MESSAGES.E_UPLOAD_NOT_OBSERVED,
    });
    // 3. Exceeding uploadMaxRetries returns E_DISCONNECTED.
    client.respondWith(async (cmd) => {
      if (cmd.name === 'upload_begin') {
        await client.close();
        return null;
      }
      return null;
    });
    const disconnected = await fx.bridge.execute(ctxFor(), 'upload_files', { tabId, selector: 'input[type=file]', files: [{ path: aabPath }] });
    assert.equal(disconnected.ok, false);
    assert.equal(disconnected.error.code, 'E_DISCONNECTED');
  } finally {
    await fx.close();
  }
});

/** Creates a minimal DOM sandbox for running content-script.js upload methods directly. */
function createUploadDomSandbox() {
  const listeners = new Map();
  const makeEl = (tag, extra = {}) => {
    const evListeners = new Map();
    const dispatched = [];
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id: extra.id || '',
      type: extra.type || '',
      parentElement: extra.parentElement || null,
      files: null,
      dispatched,
      getAttribute: (attr) => (attr === 'type' ? extra.type || '' : null),
      closest: (q) => (extra.closest ? extra.closest(q) : null),
      addEventListener: (type, fn) => {
        if (!evListeners.has(type)) evListeners.set(type, []);
        evListeners.get(type).push(fn);
      },
      dispatchEvent: (ev) => {
        dispatched.push(ev);
        for (const fn of evListeners.get(ev.type) || []) fn(ev);
        return true;
      },
    };
    return el;
  };

  const dropzone = makeEl('div', { id: 'dropzone' });
  const input = makeEl('input', {
    type: 'file',
    parentElement: dropzone,
    closest: (q) => (q.includes('dropzone') ? dropzone : null),
  });
  const docRoot = makeEl('html');

  const mutationCallbacks = [];
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; this.active = false; }
    observe() { this.active = true; mutationCallbacks.push(this); }
    disconnect() { this.active = false; }
  }
  const emitMutation = (records) => {
    for (const obs of mutationCallbacks) {
      if (obs.active) obs.cb(records);
    }
  };

  const perfEntries = [];
  let fakeNow = 1000;
  class FakeDataTransfer {
    constructor() {
      const files = [];
      this.files = files;
      this.items = { add: (file) => { files.push(file); } };
    }
  }
  class FakeEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      this.composed = Boolean(init.composed);
      if (init.dataTransfer) this.dataTransfer = init.dataTransfer;
    }
  }

  const sandbox = {
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
    btoa: (bin) => Buffer.from(bin, 'binary').toString('base64'),
    Uint8Array,
    Uint32Array,
    Blob,
    File,
    DataTransfer: FakeDataTransfer,
    Event: FakeEvent,
    DragEvent: FakeEvent,
    MutationObserver: FakeMutationObserver,
    setTimeout: (fn, ms) => {
      const t = setTimeout(fn, ms);
      if (ms >= 30_000) t.unref?.();
      return t;
    },
    clearTimeout,
    setInterval,
    clearInterval,
    performance: {
      now: () => fakeNow,
      getEntriesByType: (type) => (type === 'resource' ? perfEntries : []),
    },
    location: { href: 'https://play.google.com/console/u/0/developers', origin: 'https://play.google.com' },
    document: {
      URL: 'https://play.google.com/console/u/0/developers',
      documentElement: docRoot,
      body: docRoot,
      querySelectorAll: (sel) => {
        if (sel === 'input[type=file]') return [input];
        if (sel === '#dropzone') return [dropzone];
        return [];
      },
    },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(contentScriptSource, sandbox);

  return {
    ext: sandbox.__cretliExt,
    input,
    dropzone,
    emitMutation,
    addPerfEntry: (name) => { fakeNow += 10; perfEntries.push({ name, startTime: fakeNow }); },
    firePageHide: () => { for (const fn of listeners.get('pagehide') || []) fn(); },
  };
}

test('content-script: drop events, chunked assembly, overlay filtering, and verification outcomes', async () => {
  // 1. Chunked assembly + drop events + DOM reaction observed
  {
    const dom = createUploadDomSandbox();
    const original = makeFakeAab(3000);
    const part0 = original.subarray(0, 1500).toString('base64');
    const part1 = original.subarray(1500).toString('base64');

    // Simulate Play Console reacting to `drop` by mutating the DOM.
    dom.dropzone.addEventListener('drop', () => {
      setTimeout(() => {
        dom.emitMutation([{ type: 'childList', target: dom.dropzone, addedNodes: [{ nodeType: 1, id: 'progress-bar' }], removedNodes: [] }]);
      }, 10);
    });

    assert.deepEqual(
      { ...dom.ext.uploadBegin({
        uploadId: 'u-1',
        selector: 'input[type=file]',
        dropSelector: '#dropzone',
        files: [{ name: 'app.aab', mime: 'application/octet-stream', size: original.length, chunks: 2 }],
      }) },
      { uploadId: 'u-1', ready: true },
    );
    assert.deepEqual({ ...dom.ext.uploadChunk({ uploadId: 'u-1', fileIndex: 0, chunkIndex: 0, base64: part0 }) }, { received: 1 });
    assert.deepEqual({ ...dom.ext.uploadChunk({ uploadId: 'u-1', fileIndex: 0, chunkIndex: 1, base64: part1 }) }, { received: 2 });

    const commit = await dom.ext.uploadCommit({
      uploadId: 'u-1',
      selector: 'input[type=file]',
      dropSelector: '#dropzone',
      verify: true,
      verify_timeout_ms: 500,
    });
    assert.equal(commit.uploaded, 1);
    assert.equal(commit.dropSelector, '#dropzone');
    assert.equal(commit.domChanged, true);
    assert.deepEqual([...dom.input.dispatched].map((e) => e.type), ['input', 'change']);
    assert.deepEqual([...dom.dropzone.dispatched].map((e) => e.type), ['dragenter', 'dragover', 'drop']);
    assert.equal(dom.dropzone.dispatched[2].dataTransfer.files.length, 1);
    const assembledBytes = Buffer.from(await dom.input.files[0].arrayBuffer());
    assert.equal(assembledBytes.equals(original), true);
    // Session buffer must be cleaned up after commit.
    assert.deepEqual({ ...dom.ext.uploadAbort({ uploadId: 'u-1' }) }, { aborted: false });
  }

  // 2. Silent page (with only Cretli overlay mutation) -> domChanged: false, networkSeen: false
  {
    const dom = createUploadDomSandbox();
    dom.dropzone.addEventListener('drop', () => {
      dom.emitMutation([{
        type: 'childList',
        target: dom.dropzone,
        addedNodes: [{ nodeType: 1, id: '__cretli_agent_cursor__' }],
        removedNodes: [],
      }]);
    });
    const res = await dom.ext.uploadFiles({
      selector: 'input[type=file]',
      files: [{ name: 'silent.aab', mime: 'application/octet-stream', base64: makeFakeAab(32).toString('base64') }],
      verify: true,
      verify_timeout_ms: 200,
    });
    assert.equal(res.uploaded, 1);
    assert.equal(res.domChanged, false);
    assert.equal(res.networkSeen, false);
  }

  // 3. Network reaction observed via PerformanceResourceTiming
  {
    const dom = createUploadDomSandbox();
    dom.dropzone.addEventListener('drop', () => {
      setTimeout(() => dom.addPerfEntry('https://play.google.com/upload/aab'), 15);
    });
    const res = await dom.ext.uploadFiles({
      selector: 'input[type=file]',
      files: [{ name: 'net.aab', mime: 'application/octet-stream', base64: makeFakeAab(32).toString('base64') }],
      verify: true,
      verify_timeout_ms: 500,
    });
    assert.equal(res.uploaded, 1);
    assert.equal(res.networkSeen, true);
  }

  // 4. verify: false returns immediately without waiting; invalid dropSelector -> E_SELECTOR; pagehide drops session
  {
    const dom = createUploadDomSandbox();
    const noVerify = dom.ext.uploadFiles({
      selector: 'input[type=file]',
      files: [{ name: 'static.png', mime: 'image/png', base64: Buffer.from('abc').toString('base64') }],
      verify: false,
    });
    assert.deepEqual({ ...noVerify }, { uploaded: 1, selector: 'input[type=file]', observed: false });

    const badDrop = dom.ext.uploadFiles({
      selector: 'input[type=file]',
      dropSelector: '#does-not-exist',
      files: [{ name: 'x.png', mime: 'image/png', base64: Buffer.from('abc').toString('base64') }],
      verify: false,
    });
    assert.deepEqual({ ...badDrop }, { error: 'E_SELECTOR' });

    dom.ext.uploadBegin({
      uploadId: 'u-pagehide',
      selector: 'input[type=file]',
      files: [{ name: 'a.aab', mime: 'application/octet-stream', size: 10, chunks: 1 }],
    });
    dom.firePageHide();
    assert.deepEqual({ ...dom.ext.uploadAbort({ uploadId: 'u-pagehide' }) }, { aborted: false });
  }
});
