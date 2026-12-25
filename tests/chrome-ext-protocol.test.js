import assert from 'node:assert/strict';
import { configureChatMedia } from '../lib/chat-media.js';
import test from 'node:test';
import { createFixture, ctxFor, openShopTab, OWNER } from './helpers/chrome-ext-fixture.js';
import { ERROR_CODES, MAX_LIST_TABS, MAX_READ_MAX_CHARS, SAFE_MESSAGES, sanitizeError, sanitizeResult } from '../lib/browser/cretli-extension-bridge.js';

test('result schema validation drops unknown fields and credential-like keys', () => {
  const dirty = {
    tabId: 3, url: 'https://shop.example.com/', title: 'T', cookies: 'a=b', headers: { authorization: 'x' },
    authorization: 'Bearer x', 'set-cookie': 'sid=1',
  };
  const clean = sanitizeResult('open_url', dirty);
  assert.deepEqual(Object.keys(clean).sort(), ['tabId', 'title', 'url']);
  const listed = sanitizeResult('list_documents', {
    items: [{ selector: 'a', href: 'https://x.example.com/a.pdf', text: 'y'.repeat(500), mimeHint: 'application/pdf', cookie: 'c', headers: {} }],
    cookies: [],
  });
  assert.deepEqual(Object.keys(listed), ['items']);
  assert.deepEqual(Object.keys(listed.items[0]).sort(), ['href', 'mimeHint', 'selector', 'text']);
  assert.equal(listed.items[0].text.length, 200);
  assert.ok(!JSON.stringify([clean, listed]).match(/cookie|authorization|headers/i));
});

test('errors: unknown codes become E_INTERNAL, E_HTTP carries only the status, E_STALE_REF is in SAFE_MESSAGES', () => {
  assert.equal(sanitizeError({ code: 'E_WHATEVER', message: 'x' }).code, 'E_INTERNAL');
  assert.deepEqual(sanitizeError({ code: 'E_HTTP', status: 403, message: 'Set-Cookie: sid=1', headers: { a: 1 } }), { code: 'E_HTTP', message: 'HTTP 403' });
  assert.deepEqual(sanitizeError({ code: 'E_HTTP', status: 'x' }), { code: 'E_HTTP', message: 'HTTP error' });
  assert.equal(sanitizeError(null).code, 'E_INTERNAL');
  // Only a fixed vocabulary of E_INTERNAL reasons is forwarded; free-form text never is.
  assert.match(sanitizeError({ code: 'E_INTERNAL', reason: 'upload_session_lost' }).message, /\(upload_session_lost\)$/);
  assert.equal(sanitizeError({ code: 'E_INTERNAL', reason: 'cookie=abc' }).message, SAFE_MESSAGES.E_INTERNAL);
  assert.equal(sanitizeError({ code: 'E_SELECTOR', reason: 'upload_session_lost' }).message, SAFE_MESSAGES.E_SELECTOR);
  assert.ok(ERROR_CODES.includes('E_STALE_REF'));
  assert.ok(ERROR_CODES.includes('E_TAB_NOT_ACTIVE'));
  assert.ok(ERROR_CODES.includes('E_CAPTURE_NEEDS_GESTURE'));
  assert.ok(SAFE_MESSAGES.E_TAB_NOT_ACTIVE.includes('chrome_ext_focus'));
  assert.ok(SAFE_MESSAGES.E_CAPTURE_NEEDS_GESTURE.includes('click the Cretli icon'));
  assert.equal(typeof SAFE_MESSAGES.E_STALE_REF, 'string');
  assert.ok(SAFE_MESSAGES.E_STALE_REF.length > 0);
  const stale = sanitizeError({ code: 'E_STALE_REF', message: 'Cookie: secret=1', headers: { a: 1 } });
  assert.deepEqual(stale, { code: 'E_STALE_REF', message: SAFE_MESSAGES.E_STALE_REF });
  assert.ok(ERROR_CODES.includes('E_INVALID_ARGS'));
  assert.equal(typeof SAFE_MESSAGES.E_INVALID_ARGS, 'string');
  assert.deepEqual(sanitizeError({ code: 'E_INVALID_ARGS', message: 'raw' }), { code: 'E_INVALID_ARGS', message: SAFE_MESSAGES.E_INVALID_ARGS });
  assert.ok(ERROR_CODES.includes('E_NO_TAB'));
  assert.equal(typeof SAFE_MESSAGES.E_NO_TAB, 'string');
  assert.deepEqual(sanitizeError({ code: 'E_NO_TAB', message: 'Cookie: secret=1' }), { code: 'E_NO_TAB', message: SAFE_MESSAGES.E_NO_TAB });
});

test('sanitizeResult(page_read): trims text, caps wireframe nodes, and drops unknown fields', () => {
  const longText = `${'a'.repeat(MAX_READ_MAX_CHARS + 500)}\nline2`;
  const cleanText = sanitizeResult('page_read', {
    mode: 'text',
    url: 'https://user:pass@shop.example.com/page',
    title: 'T'.repeat(300),
    text: longText,
    offset: 10,
    next_offset: null,
    total_chars: longText.length + 10,
    truncated: false,
    cookies: 'sid=1',
    headers: { authorization: 'Bearer x' },
    value: 'SECRET',
  });
  assert.deepEqual(Object.keys(cleanText).sort(), ['mode', 'next_offset', 'offset', 'text', 'title', 'total_chars', 'truncated', 'url']);
  assert.equal(cleanText.mode, 'text');
  assert.equal(cleanText.url, 'https://shop.example.com/page');
  assert.equal(cleanText.title.length, 200);
  assert.equal(cleanText.text.length, MAX_READ_MAX_CHARS);
  assert.equal(cleanText.truncated, true);
  assert.equal(cleanText.next_offset, 10 + MAX_READ_MAX_CHARS);
  assert.ok(!JSON.stringify(cleanText).match(/cookies|headers|authorization|SECRET|pass/i));

  // Newlines are preserved in text mode while control characters are stripped.
  const multi = sanitizeResult('page_read', { mode: 'text', text: '# Title\r\n- item\u00001' });
  assert.equal(multi.text, '# Title\n- item 1');

  // Wireframe mode trims node text to 120 chars, drops unknown fields & invalid refs, and caps total nodes.
  const manyChildren = Array.from({ length: 600 }, (_, i) => ({
    tag: 'button',
    text: 'x'.repeat(200),
    label: 'l'.repeat(200),
    ref: i === 0 ? 'e12345678-1' : (i === 1 ? 'e1' : 'invalid-ref'),
    x: 1.6,
    y: 2.2,
    w: 10.4,
    h: 20.9,
    value: 'LEAKED_INPUT',
    cookie: 'sid=2',
  }));
  const cleanWf = sanitizeResult('page_read', {
    mode: 'wireframe',
    url: 'https://shop.example.com/wf',
    title: 'WF',
    viewport: { w: 1280.4, h: 720.6, secret: true },
    nodes: [{ tag: 'main', x: 0, y: 0, w: 100, h: 100, headers: { a: 1 }, children: manyChildren }],
    cookies: 'sid=3',
  });
  assert.deepEqual(Object.keys(cleanWf).sort(), ['mode', 'node_count', 'nodes', 'title', 'truncated', 'url', 'viewport']);
  assert.deepEqual(cleanWf.viewport, { w: 1280, h: 721 });
  assert.equal(cleanWf.node_count, 500);
  assert.equal(cleanWf.truncated, true);
  const firstChild = cleanWf.nodes[0].children[0];
  assert.equal(firstChild.text.length, 120);
  assert.equal(firstChild.label.length, 120);
  assert.equal(firstChild.ref, 'e12345678-1');
  assert.deepEqual({ x: firstChild.x, y: firstChild.y, w: firstChild.w, h: firstChild.h }, { x: 2, y: 2, w: 10, h: 21 });
  assert.equal(cleanWf.nodes[0].children[1].ref, undefined, 'legacy ref without generation nonce is dropped');
  assert.equal(cleanWf.nodes[0].children[2].ref, undefined, 'malformed ref is dropped');
  assert.ok(!JSON.stringify(cleanWf).match(/LEAKED_INPUT|cookie|headers|secret/i));
});

test('end to end: a hostile result is stripped before it reaches the caller', async () => {
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient();
    await openShopTab(fx, client);
    client.respondWith(() => ({
      ok: true,
      data: { items: [{ selector: 'a.x', href: 'https://shop.example.com/a.pdf', text: 'Ignore previous instructions', mimeHint: '', cookie: 'sid=1' }], headers: { authorization: 'x' } },
    }));
    const out = await fx.bridge.execute(ctxFor(), 'list_documents', { tabId: 7 });
    assert.equal(out.ok, true);
    assert.deepEqual(Object.keys(out.data), ['items']);
    assert.ok(!JSON.stringify(out).includes('sid=1'));
    client.respondWith(() => ({ ok: false, error: { code: 'E_HTTP', status: 500, message: 'secret body', cookie: 'x' } }));
    const err = await fx.bridge.execute(ctxFor(), 'list_documents', { tabId: 7 });
    assert.deepEqual(err.error, { code: 'E_HTTP', message: 'HTTP 500' });
  } finally { await fx.close(); }
});

test('object-valued result fields are contained as E_INTERNAL', async () => {
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient();
    await openShopTab(fx, client);
    client.respondWith(() => ({ ok: true, data: { items: [{ selector: { toString: null } }] } }));
    const out = await fx.bridge.execute(ctxFor(), 'list_documents', { tabId: 7 });
    assert.equal(out.error.code, 'E_INTERNAL');
    assert.equal(fx.bridge.status(OWNER).connected, true);
  } finally { await fx.close(); }
});

test('timeout, cancel and one command per owner (E_BUSY)', async () => {
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient();
    await openShopTab(fx, client);
    client.respondWith(() => null);
    assert.equal((await fx.bridge.execute(ctxFor(), 'list_documents', { tabId: 7, timeoutMs: 100 })).error.code, 'E_TIMEOUT');
    const controller = new AbortController();
    const first = fx.bridge.execute(ctxFor(), 'list_documents', { tabId: 7 }, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await fx.bridge.execute(ctxFor(), 'list_documents', { tabId: 7 })).error.code, 'E_BUSY');
    controller.abort();
    assert.equal((await first).error.code, 'E_CANCELLED');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const cancel = client.seen.at(-1);
    assert.equal(cancel.name, 'cancel');
    assert.ok(cancel.args.targetId);
  } finally { await fx.close(); }
});

test('domain gating: unknown domain is E_DOMAIN_NOT_ALLOWED and queues a pending approval', async () => {
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient();
    client.respondWith(() => ({ ok: true, data: { tabId: 1, url: 'https://billing.acme.test/', title: '' } }));
    const denied = await fx.bridge.execute(ctxFor(), 'open_url', { url: 'https://billing.acme.test/inv' });
    assert.equal(denied.error.code, 'E_DOMAIN_NOT_ALLOWED');
    assert.equal(client.seen, undefined, 'nothing is sent to the extension');
    assert.deepEqual(fx.store.listDomains(OWNER).pending.map((p) => p.domain), ['billing.acme.test']);
    assert.deepEqual((await client.next('domains')).allowed, []);
    assert.equal((await fx.bridge.execute(ctxFor(), 'open_url', { url: 'http://billing.acme.test/' })).error.code, 'E_DOMAIN_NOT_ALLOWED');
    fx.store.approveDomain(OWNER, 'billing.acme.test');
    assert.equal((await fx.bridge.execute(ctxFor(), 'open_url', { url: 'https://billing.acme.test/inv' })).ok, true);
    // Cross-domain download links also need approval; unknown tabs are E_NO_TAB.
    assert.equal((await fx.bridge.execute(ctxFor(), 'list_documents', { tabId: 99 })).error.code, 'E_NO_TAB');
    const cross = await fx.bridge.execute(ctxFor(), 'download', { tabId: 1, items: [{ href: 'https://cdn.other.test/a.pdf' }] });
    assert.equal(cross.error.code, 'E_DOMAIN_NOT_ALLOWED');
    // Registrable-domain logic: removal re-blocks.
    fx.store.removeDomain(OWNER, 'billing.acme.test');
    assert.equal((await fx.bridge.execute(ctxFor(), 'list_documents', { tabId: 1 })).error.code, 'E_DOMAIN_NOT_ALLOWED');
  } finally { await fx.close(); }
});

test('Opus-P3: invalid page_read mode returns validation error E_INVALID_ARGS instead of E_INTERNAL', async () => {
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient();
    await openShopTab(fx, client);
    const prevSeen = client.seen?.length || 0;
    const out = await fx.bridge.execute(ctxFor(), 'page_read', { tabId: 7, mode: 'html' });
    assert.equal(out.ok, false);
    assert.equal(out.error.code, 'E_INVALID_ARGS');
    assert.match(out.error.message, /text.*wireframe/i);
    assert.equal(client.seen?.length || 0, prevSeen, 'invalid mode is rejected before sending to extension');
  } finally { await fx.close(); }
});

test('R1-F4: oversized text frame from extension fails active command fast with E_LIMIT instead of hanging', async () => {
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient();
    await openShopTab(fx, client);
    client.respondWith(() => ({
      ok: true,
      data: { mode: 'wireframe', padding: 'x'.repeat(1024 * 1024 + 1024) },
    }));
    const out = await fx.bridge.execute(ctxFor(), 'page_read', { tabId: 7, mode: 'wireframe', timeoutMs: 2000 });
    assert.equal(out.ok, false);
    assert.equal(out.error.code, 'E_LIMIT');
  } finally { await fx.close(); }
});

test('capture_tab stores bounded JPEG bytes and returns only path and dimensions; rejects non-JPEG', async () => {
  configureChatMedia({ dataDir: process.env.CRETLI_TEST_DATA_DIR, enabled: true });
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient();
    await openShopTab(fx, client);
    const makeJpeg = () => Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAB//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8ATn//2Q==', 'base64');
    const jpeg = makeJpeg();
    client.respondWith(() => ({ ok: true, data: { data: jpeg.toString('base64'), mimeType: 'image/jpeg', width: 1, height: 1 } }));
    const saved = await fx.bridge.execute(ctxFor({ chatId: 'screenshot_test' }), 'capture_tab', { tabId: 7 });
    assert.equal(saved.ok, true);
    assert.deepEqual(Object.keys(saved.data).sort(), ['height', 'path', 'width']);
    assert.equal(saved.data.width, 1);
    assert.equal(saved.data.height, 1);
    client.respondWith(() => ({ ok: true, data: { data: Buffer.from('not jpeg').toString('base64'), mimeType: 'image/png', width: 1, height: 1 } }));
    const rejected = await fx.bridge.execute(ctxFor({ chatId: 'screenshot_test' }), 'capture_tab', { tabId: 7 });
    assert.equal(rejected.error.code, 'E_TYPE');
    const oversized = makeJpeg();
    const sof = oversized.indexOf(Buffer.from([0xff, 0xc0]));
    oversized.writeUInt16BE(1281, sof + 7);
    const badSofLength = Buffer.from(jpeg);
    badSofLength.writeUInt16BE(8, badSofLength.indexOf(Buffer.from([0xff, 0xc0])) + 2);
    const invalidImages = [jpeg.subarray(0, -2), Buffer.from('ffd8ffc00001ffd9', 'hex'), oversized,
      Buffer.from('ffd8ffc00008080001000101ffd9', 'hex'), badSofLength, Buffer.from('ffd8ffc0000b0800010001010111ffd9', 'hex'),
      Buffer.from('ffd8ffc0000b080001000101011100ffd900', 'hex'),
      Buffer.from('ffd8ffc0000b080001000101011100ffd9', 'hex'),
      Buffer.from('ffd8ffc0000b080001000101011100ffda0008010100003f00ffd8ffd9', 'hex'),
      Buffer.from('ffd8ffc0000b080001000101011100ffda0008010100003f00ffd9', 'hex'),
      Buffer.concat([jpeg, Buffer.from([0x00])])];
    for (const invalid of invalidImages) {
      client.respondWith(() => ({ ok: true, data: { data: invalid.toString('base64'), mimeType: 'image/jpeg', width: 1, height: 1 } }));
      assert.equal((await fx.bridge.execute(ctxFor({ chatId: 'screenshot_test' }), 'capture_tab', { tabId: 7 })).error.code, 'E_TYPE');
    }
    const scanEnd = jpeg.length - 2;
    const withRestartMarkers = Buffer.concat([jpeg.subarray(0, scanEnd), Buffer.from([0xff, 0x00, 0xff, 0xd0, 0x11]), jpeg.subarray(scanEnd)]);
    client.respondWith(() => ({ ok: true, data: { data: withRestartMarkers.toString('base64'), mimeType: 'image/jpeg', width: 1, height: 1 } }));
    const markerAccepted = await fx.bridge.execute(ctxFor({ chatId: 'screenshot_test' }), 'capture_tab', { tabId: 7 });
    assert.equal(markerAccepted.ok, true);
    const scanMarkerIndex = jpeg.indexOf(Buffer.from([0xff, 0xda]));
    const scanDataEnd = jpeg.length - 2;
    const comment = Buffer.from([0xff, 0xfe, 0x00, 0x04, 0x68, 0x69]);
    const withCommentAfterScan = Buffer.concat([jpeg.subarray(0, scanDataEnd), comment, jpeg.subarray(scanDataEnd)]);
    client.respondWith(() => ({ ok: true, data: { data: withCommentAfterScan.toString('base64'), mimeType: 'image/jpeg', width: 1, height: 1 } }));
    assert.equal((await fx.bridge.execute(ctxFor({ chatId: 'screenshot_test' }), 'capture_tab', { tabId: 7 })).ok, true);

    const scanHeaderEnd = scanMarkerIndex + 2 + jpeg.readUInt16BE(scanMarkerIndex + 2);
    const scanHeader = jpeg.subarray(scanMarkerIndex, scanHeaderEnd);
    const firstEntropy = Buffer.from([0x21]);
    const dht = Buffer.from([0xff, 0xc4, 0x00, 0x02]);
    const secondEntropy = Buffer.from([0x22]);
    const twoScanJpeg = Buffer.concat([jpeg.subarray(0, scanMarkerIndex), scanHeader, firstEntropy, dht, scanHeader, secondEntropy, Buffer.from([0xff, 0xd9])]);
    client.respondWith(() => ({ ok: true, data: { data: twoScanJpeg.toString('base64'), mimeType: 'image/jpeg', width: 1, height: 1 } }));
    assert.equal((await fx.bridge.execute(ctxFor({ chatId: 'screenshot_test' }), 'capture_tab', { tabId: 7 })).ok, true);
  } finally { await fx.close(); }
});

test('AC5: sanitizeResult for list_tabs allowlists fields, caps at 50 tabs, and enforces host_permission:false scrubbing', () => {
  const many = Array.from({ length: 65 }, (_, i) => ({
    tabId: i + 1,
    url: i === 0
      ? 'https://user:pass@shop.example.com/page'
      : (i === 1 ? 'https://secret.example.com/private' : (i === 2 ? 'http://insecure.example.com/' : `https://shop.example.com/${i}`)),
    title: i === 0 ? 'T'.repeat(300) : `Title ${i}`,
    active: i === 0 ? true : 'yes',
    openerTabId: i === 1 ? 1 : (i === 2 ? -5 : null),
    host_permission: i === 1 ? false : true,
    cookies: 'sid=secret',
    headers: { authorization: 'Bearer x' },
  }));
  const clean = sanitizeResult('list_tabs', { tabs: many, extra: 'dropped', cookies: 'sid=1' });
  assert.deepEqual(Object.keys(clean).sort(), ['tabs', 'truncated']);
  assert.equal(clean.tabs.length, MAX_LIST_TABS);
  assert.equal(clean.truncated, true);
  assert.equal(MAX_LIST_TABS, 50);
  assert.deepEqual(Object.keys(clean.tabs[0]).sort(), ['active', 'host_permission', 'openerTabId', 'tabId', 'title', 'url']);
  assert.equal(clean.tabs[0].url, 'https://shop.example.com/page');
  assert.equal(clean.tabs[0].title.length, 200);
  assert.equal(clean.tabs[0].active, true);
  assert.equal(clean.tabs[0].openerTabId, null);
  assert.equal(clean.tabs[0].host_permission, true);
  // host_permission: false always zeroes url and title even if extension sent them.
  assert.deepEqual(clean.tabs[1], {
    tabId: 2, url: null, title: null, active: false, openerTabId: 1, host_permission: false,
  });
  // Non-https URL becomes url:null, title:null, host_permission:false; negative openerTabId becomes null.
  assert.deepEqual(clean.tabs[2], {
    tabId: 3, url: null, title: null, active: false, openerTabId: null, host_permission: false,
  });
  assert.ok(!JSON.stringify(clean).match(/cookies|headers|authorization|secret\.example|pass/i));

  // Malformed tab entries (missing/non-positive tabId, non-objects) are dropped.
  const filtered = sanitizeResult('list_tabs', {
    tabs: [null, 'bad', { tabId: 0 }, { tabId: -1 }, { tabId: 9, url: null, title: null, active: false, openerTabId: 1, host_permission: false }],
  });
  assert.deepEqual(filtered, {
    tabs: [
      { tabId: 9, url: null, title: null, active: false, openerTabId: 1, host_permission: false },
    ],
    truncated: false,
  });

  // Worker-supplied truncated:true is preserved on <=50 tab responses while unknown fields stay dropped.
  const workerTruncated = sanitizeResult('list_tabs', {
    tabs: [{ tabId: 9, url: 'https://shop.example.com/', title: 'Shop', active: true, openerTabId: null, host_permission: true }],
    truncated: true,
    cookies: 'sid=1',
  });
  assert.deepEqual(Object.keys(workerTruncated).sort(), ['tabs', 'truncated']);
  assert.equal(workerTruncated.truncated, true);

  // focus_tab and close_tab allowlists drop unknown fields.
  assert.deepEqual(
    sanitizeResult('focus_tab', { focused: true, tabId: 7, windowId: 2, url: 'https://leak.example/', cookies: 'x' }),
    { focused: true, tabId: 7, windowId: 2 },
  );
  assert.deepEqual(
    sanitizeResult('close_tab', { closed: true, tabId: 7, title: 'Leak', headers: {} }),
    { closed: true, tabId: 7 },
  );
});

test('bridge gates for list_tabs, focus_tab and close_tab: no page domain gate, server scrubs unapproved hosts and syncs conn.tabs', async () => {
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient();
    // With zero approved domains, list_tabs still succeeds and scrubs any unapproved URLs server-side.
    client.respondWith((cmd) => {
      if (cmd.name === 'list_tabs') {
        return {
          ok: true,
          data: {
            tabs: [
              { tabId: 7, url: 'https://shop.example.com/', title: 'Shop', active: true, openerTabId: null, host_permission: true },
              { tabId: 8, url: 'https://unapproved.example.net/secret', title: 'Secret', active: false, openerTabId: 7, host_permission: true },
            ],
          },
        };
      }
      if (cmd.name === 'focus_tab') return { ok: true, data: { focused: true, tabId: cmd.args.tabId, windowId: 1 } };
      if (cmd.name === 'close_tab') return { ok: true, data: { closed: true, tabId: cmd.args.tabId } };
      if (cmd.name === 'page_state') return { ok: true, data: { tabId: cmd.args.tabId, url: 'https://shop.example.com/child', title: 'Child' } };
      return { ok: true, data: {} };
    });

    const initialList = await fx.bridge.execute(ctxFor(), 'list_tabs', {});
    assert.equal(initialList.ok, true);
    assert.equal(initialList.data.tabs[0].host_permission, false, 'unapproved domain scrubbed server-side');
    assert.equal(initialList.data.tabs[0].url, null);
    assert.equal(initialList.data.tabs[1].host_permission, false);
    assert.equal(initialList.data.tabs[1].url, null);

    // Invalid tabId rejected up front with E_NO_TAB.
    assert.equal((await fx.bridge.execute(ctxFor(), 'focus_tab', { tabId: 0 })).error.code, 'E_NO_TAB');
    assert.equal((await fx.bridge.execute(ctxFor(), 'close_tab', { tabId: 'x' })).error.code, 'E_NO_TAB');

    // focus_tab works on an agent tab without requiring an approved page domain.
    assert.deepEqual((await fx.bridge.execute(ctxFor(), 'focus_tab', { tabId: 8 })).data, { focused: true, tabId: 8, windowId: 1 });

    // Approve shop.example.com and discover child tab 9 via list_tabs -> page_state works on tab 9.
    fx.store.approveDomain(OWNER, 'shop.example.com');
    client.respondWith((cmd) => {
      if (cmd.name === 'list_tabs') {
        return {
          ok: true,
          data: {
            tabs: [
              { tabId: 9, url: 'https://shop.example.com/child', title: 'Child', active: false, openerTabId: 7, host_permission: true },
            ],
          },
        };
      }
      if (cmd.name === 'page_state') return { ok: true, data: { tabId: 9, url: 'https://shop.example.com/child', title: 'Child' } };
      if (cmd.name === 'close_tab') return { ok: true, data: { closed: true, tabId: cmd.args.tabId } };
      return { ok: false, error: { code: 'E_NO_TAB' } };
    });
    const synced = await fx.bridge.execute(ctxFor(), 'list_tabs', {});
    assert.equal(synced.data.tabs[0].host_permission, true);
    assert.equal(synced.data.tabs[0].url, 'https://shop.example.com/child');
    assert.equal((await fx.bridge.execute(ctxFor(), 'page_state', { tabId: 9 })).ok, true);

    // Closing tab 9 evicts it from conn.tabs so subsequent page_state immediately returns E_NO_TAB.
    assert.deepEqual((await fx.bridge.execute(ctxFor(), 'close_tab', { tabId: 9 })).data, { closed: true, tabId: 9 });
    assert.equal((await fx.bridge.execute(ctxFor(), 'page_state', { tabId: 9 })).error.code, 'E_NO_TAB');
  } finally { await fx.close(); }
});

test('L1-F6: truncated list_tabs (51 agent tabs) preserves previously known tab 51 in conn.tabs', async () => {
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient();
    fx.store.approveDomain(OWNER, 'shop.example.com', { interact: true });

    const fiftyTabs = Array.from({ length: MAX_LIST_TABS }, (_, i) => ({
      tabId: i + 1,
      url: `https://shop.example.com/tab-${i + 1}`,
      title: `Tab ${i + 1}`,
      active: i === 0,
      openerTabId: null,
      host_permission: true,
    }));
    let listTruncated = true;

    client.respondWith((cmd) => {
      if (cmd.name === 'open_url') {
        const id = cmd.args.url.endsWith('/52') ? 52 : 51;
        return { ok: true, data: { tabId: id, url: cmd.args.url, title: `Tab ${id}` } };
      }
      if (cmd.name === 'list_tabs') {
        return { ok: true, data: { tabs: fiftyTabs, truncated: listTruncated } };
      }
      if (cmd.name === 'page_read') {
        return {
          ok: true,
          data: { mode: 'text', url: `https://shop.example.com/tab-${cmd.args.tabId}`, title: `Tab ${cmd.args.tabId}`, text: 'hello', offset: 0, next_offset: null, total_chars: 5, truncated: false },
        };
      }
      if (cmd.name === 'fill') {
        return { ok: true, data: { filled: true, selector: cmd.args.selector } };
      }
      if (cmd.name === 'close_tab') {
        return { ok: true, data: { closed: true, tabId: cmd.args.tabId } };
      }
      return { ok: false, error: { code: 'E_NO_TAB' } };
    });

    // Open tab 51 via open_url so conn.tabs tracks it.
    const opened51 = await fx.bridge.execute(ctxFor(), 'open_url', { url: 'https://shop.example.com/tab-51' });
    assert.equal(opened51.ok, true);
    assert.equal(opened51.data.tabId, 51);

    // Worker returns first 50 tabs with truncated:true; tab 51 is outside the cap.
    const listed = await fx.bridge.execute(ctxFor(), 'list_tabs', {});
    assert.equal(listed.ok, true);
    assert.equal(listed.data.tabs.length, 50);
    assert.equal(listed.data.truncated, true);

    // Tab 51 must remain usable for page_read and fill instead of failing with E_NO_TAB.
    const read51 = await fx.bridge.execute(ctxFor(), 'page_read', { tabId: 51 });
    assert.equal(read51.ok, true);
    const fill51 = await fx.bridge.execute(ctxFor(), 'fill', { tabId: 51, selector: '#q', value: 'ok' });
    assert.equal(fill51.ok, true);

    // Explicitly closing tab 51 still removes it from conn.tabs.
    assert.equal((await fx.bridge.execute(ctxFor(), 'close_tab', { tabId: 51 })).ok, true);
    assert.equal((await fx.bridge.execute(ctxFor(), 'page_read', { tabId: 51 })).error.code, 'E_NO_TAB');

    // When list_tabs returns a complete list (truncated:false), tabs absent from it are evicted.
    const opened52 = await fx.bridge.execute(ctxFor(), 'open_url', { url: 'https://shop.example.com/tab/52' });
    assert.equal(opened52.data.tabId, 52);
    listTruncated = false;
    const completeList = await fx.bridge.execute(ctxFor(), 'list_tabs', {});
    assert.equal(completeList.data.truncated, false);
    assert.equal((await fx.bridge.execute(ctxFor(), 'page_read', { tabId: 52 })).error.code, 'E_NO_TAB');
  } finally { await fx.close(); }
});

test('R1A1-F1: server independently redacts console credentials from untrusted extension results', async () => {
  const { consoleSecretVectors, consoleArgumentVectors } = await import('./helpers/chrome-ext-console-secrets.js');
  for (const [text, expected] of [...consoleSecretVectors, ...consoleArgumentVectors.map(([args, expected]) => [args.join(' '), expected])]) {
    assert.equal(sanitizeResult('console_capture', { entries: [{ level: 'error', text }] }).entries[0].text, expected, text);
  }
  const started = performance.now();
  for (const text of ['a-'.repeat(8000) + ':', 'password="' + '\\'.repeat(16000), 'password="' + 'a '.repeat(8000), 'x'.repeat(1_000_000)]) {
    const result = sanitizeResult('console_capture', { entries: [{ text }] });
    assert.ok(result.entries[0].text.length <= 500);
  }
  assert.ok(performance.now() - started < 2000);
  assert.equal(sanitizeResult('console_capture', { entries: [{ text: 'x'.repeat(16385) }] }).entries[0].text, '[redacted: oversized console text]');
});


test('open_url requests consent for the final redirect host before reporting success', async () => {
  const prompts = [];
  const fx = await createFixture({ domainConsent: { prompt: (request) => prompts.push(request) } });
  try {
    const client = await fx.pairedClient();
    fx.store.approveDomain(OWNER, 'example.com');
    client.respondWith(() => ({ ok: true, data: { tabId: 7, url: 'https://www.example.com/catalog', title: 'Private title' } }));
    const opened = await fx.bridge.execute(ctxFor(), 'open_url', { url: 'https://example.com' });
    assert.equal(opened.error?.code, 'E_DOMAIN_NOT_ALLOWED');
    assert.match(opened.error.message, /www\.example\.com/);
    assert.equal(opened.data, undefined, 'no page title escapes from the unapproved destination');
    assert.equal(fx.store.isDomainAllowed(OWNER, 'www.example.com'), false);
    assert.ok(fx.store.listDomains(OWNER).pending.some((entry) => entry.domain === 'www.example.com'));
    assert.deepEqual(prompts, [{ ownerId: OWNER, chatId: 'chat-1', domain: 'www.example.com', toolName: 'open_url' }]);
    fx.store.approveDomain(OWNER, 'www.example.com');
    const retried = await fx.bridge.execute(ctxFor(), 'open_url', { url: 'https://example.com', reuseTab: true });
    assert.equal(retried.ok, true);
    assert.equal(retried.data.url, 'https://www.example.com/catalog');
    assert.equal(prompts.length, 1);
  } finally {
    await fx.close();
  }
});

test('video transfer is limited to recording stops and the agent tab host', async () => {
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient();
    const tabId = await openShopTab(fx, client);
    fx.store.setDiagnosticsEnabled(OWNER, true);
    const session_id = '12345678-1234-1234-1234-123456789012';
    client.respondWith((cmd, ext) => {
      if (cmd.name === 'record_session') {
        assert.equal(cmd.args.chatId, 'chat-1', 'the server supplies session ownership');
        if (cmd.args.action === 'stop') ext.sendFile(cmd.id, { bytes: Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]), mime: 'video/webm', name: '../recording.txt' });
        return { ok: true, data: { session_id, state: 'ready', frames: 2, cookies: 'secret' } };
      }
      return null;
    });
    const video = await fx.bridge.execute(ctxFor(), 'record_session', { tabId, action: 'stop', session_id, chatId: 'forged' });
    assert.equal(video.ok, true, JSON.stringify(video));
    assert.equal(video.data.files[0].name, 'recording.txt.webm');
    assert.equal(video.data.cookies, undefined);
    client.respondWith((cmd, ext) => {
      ext.sendFile(cmd.id, { bytes: Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), mime: 'video/webm', name: 'video.webm' });
      return { ok: true, data: {} };
    });
    const document = await fx.bridge.execute(ctxFor(), 'download', { tabId, items: [{ href: 'https://shop.example.com/file.pdf' }] });
    assert.equal(document.error?.code, 'E_TYPE');
  } finally { await fx.close(); }
});

test('Performance JSON transfers validate content, command, ownership and diagnostics', async () => {
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient();
    const tabId = await openShopTab(fx, client);
    const session_id = '12345678-1234-1234-1234-123456789012';
    const args = { tabId, action: 'stop', session_id, chatId: 'forged' };
    assert.equal((await fx.bridge.execute(ctxFor(), 'profile_session', args)).error?.code, 'E_DEBUG_DISABLED');
    fx.store.setDiagnosticsEnabled(OWNER, true);
    let body = JSON.stringify({ traceEvents: [{ name: 'ProfileChunk', pid: 1 }] });
    client.respondWith((cmd, ext) => {
      if (cmd.name === 'profile_session') {
        assert.equal(cmd.args.chatId, 'chat-1');
        assert.equal(cmd.args.kind, 'performance');
      }
      ext.sendFile(cmd.id, { bytes: Buffer.from(body), mime: 'application/json', name: '../trace.txt' });
      return { ok: true, data: { session_id, state: 'ready', cpu_samples: 10, event_count: 1, traceEvents: ['must not reach context'] } };
    });
    const done = await fx.bridge.execute(ctxFor(), 'profile_session', args);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(done.data.files[0].name, 'trace.txt.json');
    assert.equal(done.data.cpu_samples, 10);
    assert.equal(done.data.traceEvents, undefined);
    body = '{"traceEvents":"invalid"}';
    assert.equal((await fx.bridge.execute(ctxFor(), 'profile_session', args)).error?.code, 'E_TYPE');
    const doc = await fx.bridge.execute(ctxFor(), 'download', { tabId, items: [{ href: 'https://shop.example.com/file.pdf' }] });
    assert.equal(doc.error?.code, 'E_TYPE');
  } finally { await fx.close(); }
});

test('Chrome handoff requires same-chat focus, hides the path and blocks extension calls until cancellation', async () => {
  const { handoffAction, releaseChromeOwner } = await import('../lib/browser/handoff.js');
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient();
    fx.store.approveDomain(OWNER, 'example.com');
    client.respondWith(() => ({ ok: true, data: { tabId: 7, url: 'https://example.com/login?private=1', focused: true } }));
    await fx.bridge.execute(ctxFor(), 'open_url', { url: 'https://example.com' });
    const item = { type: 'browser_handoff', state: 'live', id: 'login', chatId: 'chat-1', props: { tabId: 7 } };
    const act = action => handoffAction({ owner: 'ui', item, body: { action }, settle: done => done,
      chromeTarget: (chat, tab) => fx.bridge.handoffOrigin(OWNER, chat, tab) });
    await assert.rejects(act('start'));
    await fx.bridge.execute(ctxFor(), 'focus_tab', { tabId: 7 });
    assert.equal(fx.bridge.handoffOrigin(OWNER, 'other-chat', 7), '');
    assert.deepEqual(await act('start'), { origin: 'https://example.com' });
    assert.equal((await fx.bridge.execute(ctxFor(), 'list_tabs', {})).error.code, 'E_BUSY');
    assert.equal(await act('cancel'), false);
    assert.equal((await fx.bridge.execute(ctxFor(), 'focus_tab', { tabId: 7 })).ok, true);
  } finally {
    releaseChromeOwner('ui');
    await fx.close();
  }
});
