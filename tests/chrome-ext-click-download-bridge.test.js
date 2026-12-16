// Server side of `click` with expect_download (lib/browser/cretli-extension-bridge.js):
// argument validation, server timeout, file frames, result shape, audit and cleanup.
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createFixture, ctxFor, openShopTab, OWNER } from './helpers/chrome-ext-fixture.js';
import {
  DOWNLOAD_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, ERROR_CODES, SAFE_MESSAGES, sanitizeError,
} from '../lib/browser/cretli-extension-bridge.js';

const pdf = (n = 1000) => Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(n, 0x61)]);
const chatFiles = (fx) => {
  const dir = path.join(fx.downloadsDir, 'chat-1');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
};

async function setup({ interact = true } = {}) {
  const fx = await createFixture();
  const client = await fx.pairedClient();
  const tabId = await openShopTab(fx, client);
  if (interact) fx.store.approveDomain(OWNER, 'shop.example.com', { interact: true });
  return { fx, client, tabId };
}

/** Fake extension answering an expect_download click with the given files and result. */
function clickDelivers(client, { files = [], result = { ok: true, data: { clicked: true, selector: '#inv' } } } = {}) {
  client.respondWith((cmd) => {
    if (cmd.name !== 'click') return null;
    for (const file of files) client.sendFile(cmd.id, file);
    return result;
  });
}

test('ERROR_CODES and SAFE_MESSAGES carry E_DOWNLOAD_AMBIGUOUS; sanitizeError keeps only a boolean clicked', () => {
  assert.ok(ERROR_CODES.includes('E_DOWNLOAD_AMBIGUOUS'));
  assert.match(SAFE_MESSAGES.E_DOWNLOAD_AMBIGUOUS, /user interaction/i);
  assert.deepEqual(sanitizeError({ code: 'E_DOWNLOAD_AMBIGUOUS', message: 'cookie=secret', clicked: true }),
    { code: 'E_DOWNLOAD_AMBIGUOUS', message: SAFE_MESSAGES.E_DOWNLOAD_AMBIGUOUS, clicked: true });
  assert.deepEqual(sanitizeError({ code: 'E_TIMEOUT', clicked: 'yes', extra: 'x' }), { code: 'E_TIMEOUT', message: SAFE_MESSAGES.E_TIMEOUT });
});

test('validateArgs: expect_download/download_timeout_ms are checked and forwarded; server timeout >= DOWNLOAD_TIMEOUT_MS', async () => {
  const { fx, client, tabId } = await setup();
  try {
    const seen = [];
    client.respondWith((cmd) => { seen.push(cmd); return cmd.name === 'click' ? { ok: true, data: { clicked: true, selector: '#a' } } : null; });
    for (const bad of [
      { expect_download: 'yes' },
      { expect_download: true, download_timeout_ms: 999 },
      { expect_download: true, download_timeout_ms: 60_001 },
      { expect_download: true, download_timeout_ms: 1500.5 },
      { download_timeout_ms: 5000 },
    ]) {
      const out = await fx.bridge.execute(ctxFor(), 'click', { tabId, selector: '#a', ...bad });
      assert.equal(out.error.code, 'E_INVALID_ARGS', JSON.stringify(bad));
    }
    assert.equal(seen.length, 0, 'nothing reaches the extension on invalid arguments');
    // Plain click: unchanged arguments and default timeout.
    assert.equal((await fx.bridge.execute(ctxFor(), 'click', { tabId, selector: '#a' })).ok, true);
    assert.deepEqual(seen[0].args, { tabId, selector: '#a' });
    assert.equal(seen[0].timeoutMs, DEFAULT_TIMEOUT_MS);
    // expect_download without a file fails (see below) but shows the forwarded arguments.
    await fx.bridge.execute(ctxFor(), 'click', { tabId, ref: 'e12345678-1', expect_download: true });
    assert.deepEqual(seen[1].args, { tabId, ref: 'e12345678-1', expect_download: true, download_timeout_ms: 30_000 });
    assert.equal(seen[1].timeoutMs, DOWNLOAD_TIMEOUT_MS);
    await fx.bridge.execute(ctxFor(), 'click', { tabId, selector: '#a', expect_download: true, download_timeout_ms: 1000, timeoutMs: 2000 });
    assert.equal(seen[2].args.download_timeout_ms, 1000);
    assert.equal(seen[2].timeoutMs, DOWNLOAD_TIMEOUT_MS, 'a shorter requested server timeout is raised');
  } finally { await fx.close(); }
});

test('expect_download needs per-host interact', async () => {
  const { fx, tabId } = await setup({ interact: false });
  try {
    const out = await fx.bridge.execute(ctxFor(), 'click', { tabId, selector: '#a', expect_download: true });
    assert.equal(out.error.code, 'E_INTERACT_NOT_ALLOWED');
  } finally { await fx.close(); }
});

test('happy path: one file with the agent tab sourceHost is stored, returned with clicked/selector and audited ok', async () => {
  const { fx, client, tabId } = await setup();
  try {
    const bytes = pdf(600 * 1024);
    clickDelivers(client, { files: [{ name: 'Invoice 7.pdf', mime: 'application/pdf', bytes, sourceHost: 'shop.example.com' }] });
    const out = await fx.bridge.execute(ctxFor(), 'click', { tabId, selector: '#inv', expect_download: true });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.data.clicked, true);
    assert.equal(out.data.selector, '#inv');
    const [file] = out.data.files;
    assert.equal(file.name, 'Invoice_7.pdf');
    assert.equal(file.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
    assert.equal(file.sourceHost, 'shop.example.com');
    assert.deepEqual(fs.readFileSync(file.path), bytes);
    const [entry] = fx.store.readAudit(OWNER);
    assert.deepEqual([entry.domain, entry.file, entry.size, entry.result], ['shop.example.com', 'Invoice_7.pdf', bytes.length, 'ok']);
  } finally { await fx.close(); }
});

test('download frames are accepted only for expect_download clicks; a plain click ignores them', async () => {
  const { fx, client, tabId } = await setup();
  try {
    clickDelivers(client, { files: [{ name: 'x.pdf', mime: 'application/pdf', bytes: pdf() }] });
    const out = await fx.bridge.execute(ctxFor(), 'click', { tabId, selector: '#inv' });
    assert.equal(out.ok, true);
    assert.equal(out.data.files, undefined);
    assert.deepEqual(chatFiles(fx), []);
    assert.deepEqual(fx.store.readAudit(OWNER), []);
  } finally { await fx.close(); }
});

test('sourceHost other than the agent tab host, a second file, no file or an unfinished file all fail and leave nothing', async () => {
  const { fx, client, tabId } = await setup();
  try {
    fx.store.approveDomain(OWNER, 'cdn.example.org');
    clickDelivers(client, { files: [{ name: 'a.pdf', mime: 'application/pdf', bytes: pdf(), sourceHost: 'cdn.example.org' }] });
    const foreign = await fx.bridge.execute(ctxFor(), 'click', { tabId, selector: '#inv', expect_download: true });
    assert.equal(foreign.error.code, 'E_DOMAIN_NOT_ALLOWED');

    const two = { name: 'b.pdf', mime: 'application/pdf', bytes: pdf() };
    clickDelivers(client, { files: [two, two] });
    const second = await fx.bridge.execute(ctxFor(), 'click', { tabId, selector: '#inv', expect_download: true });
    assert.equal(second.error.code, 'E_LIMIT');

    clickDelivers(client, { files: [] });
    const none = await fx.bridge.execute(ctxFor(), 'click', { tabId, selector: '#inv', expect_download: true });
    assert.equal(none.error.code, 'E_INTERNAL');

    client.respondWith((cmd) => {
      if (cmd.name !== 'click') return null;
      client.json({ type: 'download.begin', requestId: cmd.id, mime: 'application/pdf', name: 'p.pdf', sourceHost: 'shop.example.com' });
      client.frame(cmd.id, pdf(10));
      return { ok: true, data: { clicked: true, selector: '#inv' } };
    });
    const unfinished = await fx.bridge.execute(ctxFor(), 'click', { tabId, selector: '#inv', expect_download: true });
    assert.equal(unfinished.error.code, 'E_INTERNAL');

    clickDelivers(client, { files: [{ name: 'bad.pdf', mime: 'application/pdf', bytes: 'not a pdf' }] });
    assert.equal((await fx.bridge.execute(ctxFor(), 'click', { tabId, selector: '#inv', expect_download: true })).error.code, 'E_TYPE');
    clickDelivers(client, { files: [{ name: 'bad.txt', mime: 'text/plain', bytes: 'x' }] });
    assert.equal((await fx.bridge.execute(ctxFor(), 'click', { tabId, selector: '#inv', expect_download: true })).error.code, 'E_TYPE');

    assert.deepEqual(chatFiles(fx), []);
    const results = fx.store.readAudit(OWNER).map((entry) => entry.result);
    for (const code of ['E_DOMAIN_NOT_ALLOWED', 'E_LIMIT', 'E_INTERNAL', 'E_TYPE']) assert.ok(results.includes(code), code);
    assert.ok(!results.includes('ok'));
  } finally { await fx.close(); }
});

test('a completed file is removed and audited with the error code when the extension then fails or the command is cancelled', async () => {
  const { fx, client, tabId } = await setup();
  try {
    clickDelivers(client, {
      files: [{ name: 'c.pdf', mime: 'application/pdf', bytes: pdf() }],
      result: { ok: false, error: { code: 'E_DOWNLOAD_AMBIGUOUS', message: 'raw', clicked: true } },
    });
    const ambiguous = await fx.bridge.execute(ctxFor(), 'click', { tabId, selector: '#inv', expect_download: true });
    assert.deepEqual(ambiguous.error, { code: 'E_DOWNLOAD_AMBIGUOUS', message: SAFE_MESSAGES.E_DOWNLOAD_AMBIGUOUS, clicked: true });
    assert.deepEqual(chatFiles(fx), []);
    assert.equal(fx.store.readAudit(OWNER)[0].result, 'E_DOWNLOAD_AMBIGUOUS');

    client.respondWith((cmd) => {
      if (cmd.name === 'click') client.sendFile(cmd.id, { name: 'd.pdf', mime: 'application/pdf', bytes: pdf() });
      return cmd.name === 'cancel' ? { ok: true, data: {} } : null;
    });
    const controller = new AbortController();
    const pending = fx.bridge.execute(ctxFor(), 'click', { tabId, selector: '#inv', expect_download: true }, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(chatFiles(fx).length, 1, 'file stored before the result');
    controller.abort();
    assert.equal((await pending).error.code, 'E_CANCELLED');
    assert.deepEqual(chatFiles(fx), []);
    assert.equal(fx.store.readAudit(OWNER)[0].result, 'E_CANCELLED');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(client.seen.at(-1).name, 'cancel');

    clickDelivers(client, { result: { ok: false, error: { code: 'E_TIMEOUT', clicked: true } } });
    const timeout = await fx.bridge.execute(ctxFor(), 'click', { tabId, selector: '#inv', expect_download: true, download_timeout_ms: 1000 });
    assert.deepEqual(timeout.error, { code: 'E_TIMEOUT', message: SAFE_MESSAGES.E_TIMEOUT, clicked: true });
  } finally { await fx.close(); }
});
