import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeError, sanitizeResult } from '../lib/browser/cretli-extension-bridge.js';
import { createFixture, OWNER } from './helpers/chrome-ext-fixture.js';

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(16, 1),
]);

test('interact capability: read-only host rejects fill/click/elements/upload, interact host allows them', async () => {
  const fx = await createFixture();
  try {
    const ext = await fx.pairedClient();
    const { uploadConsent } = fx;
    const ctx = { ownerSessionId: OWNER, chatId: 'chat-interact-1', authorize: async () => {} };

    // 1. Bank/invoice host: allowed (read-only), NOT interact
    fx.store.approveDomain(OWNER, 'bank.example.com');
    const openBank = fx.bridge.execute(ctx, 'open_url', { url: 'https://bank.example.com/invoices' });
    const cmdOpen1 = await ext.next('cmd');
    ext.json({ type: 'result', id: cmdOpen1.id, ok: true, data: { tabId: 10, url: 'https://bank.example.com/invoices', title: 'Bank' } });
    assert.equal((await openBank).ok, true);

    // page_state and page_read are allowed on read-only hosts (no interact required)
    const stateResP = fx.bridge.execute(ctx, 'page_state', { tabId: 10 });
    const cmdState = await ext.next('cmd');
    ext.json({ type: 'result', id: cmdState.id, ok: true, data: { tabId: 10, url: 'https://bank.example.com/invoices', title: 'Bank' } });
    assert.deepEqual((await stateResP).data, { tabId: 10, url: 'https://bank.example.com/invoices', title: 'Bank' });

    const readResP = fx.bridge.execute(ctx, 'page_read', { tabId: 10, mode: 'wireframe', viewport_only: true });
    const cmdRead = await ext.next('cmd');
    assert.equal(cmdRead.name, 'page_read');
    assert.equal(cmdRead.args.mode, 'wireframe');
    assert.equal(cmdRead.args.viewport_only, true);
    ext.json({
      type: 'result',
      id: cmdRead.id,
      ok: true,
      data: { mode: 'wireframe', url: 'https://bank.example.com/invoices', title: 'Bank', viewport: { w: 1200, h: 800 }, nodes: [{ tag: 'main', x: 0, y: 0, w: 1200, h: 800 }], node_count: 1, truncated: false },
    });
    const readRes = await readResP;
    assert.equal(readRes.ok, true);
    assert.equal(readRes.data.mode, 'wireframe');

    // All interactive commands (including ref-based actions) must fail with E_INTERACT_NOT_ALLOWED
    for (const [cmd, args] of [
      ['list_elements', { tabId: 10 }],
      ['list_elements', { tabId: 10, ref: 'e12345678-1' }],
      ['fill', { tabId: 10, selector: '#title', value: 'x' }],
      ['fill', { tabId: 10, ref: 'e12345678-1', value: 'x' }],
      ['click', { tabId: 10, selector: '#btn' }],
      ['click', { tabId: 10, ref: 'e12345678-1' }],
      ['upload_files', { tabId: 10, selector: 'input[type=file]', files: [{ path: '/tmp/a.png' }] }],
    ]) {
      const denied = await fx.bridge.execute(ctx, cmd, args);
      assert.equal(denied.ok, false, `${cmd} should be blocked on read-only host`);
      assert.equal(denied.error.code, 'E_INTERACT_NOT_ALLOWED');
    }

    // 2. Vinted host: explicitly approved with interact: true
    fx.store.approveDomain(OWNER, 'www.vinted.pl', { interact: true });
    assert.equal(fx.store.isInteractAllowed(OWNER, 'www.vinted.pl'), true);
    assert.deepEqual(fx.bridge.status(OWNER).interactDomains, ['www.vinted.pl']);

    const openVinted = fx.bridge.execute(ctx, 'open_url', { url: 'https://www.vinted.pl/items/new' });
    const cmdOpen2 = await ext.next('cmd');
    ext.json({ type: 'result', id: cmdOpen2.id, ok: true, data: { tabId: 20, url: 'https://www.vinted.pl/items/new', title: 'Vinted' } });
    assert.equal((await openVinted).ok, true);

    // list_elements strips unknown fields like input values / cookies
    const elP = fx.bridge.execute(ctx, 'list_elements', { tabId: 20 });
    const cmdEl = await ext.next('cmd');
    ext.json({
      type: 'result',
      id: cmdEl.id,
      ok: true,
      data: {
        elements: [
          { selector: '#title', tag: 'input', type: 'text', name: 'title', label: 'Tytuł', value: 'SECRET', cookie: 'BAD' },
        ],
      },
    });
    const elRes = await elP;
    assert.equal(elRes.ok, true);
    assert.equal(elRes.data.elements[0].selector, '#title');
    assert.equal('value' in elRes.data.elements[0], false);
    assert.equal('cookie' in elRes.data.elements[0], false);

    // fill & click succeed with selector or ref; ref+selector together is rejected; E_STALE_REF propagates
    const fillP = fx.bridge.execute(ctx, 'fill', { tabId: 20, selector: '#title', value: 'Diuna - Frank Herbert' });
    const cmdFill = await ext.next('cmd');
    assert.equal(cmdFill.args.value, 'Diuna - Frank Herbert');
    ext.json({ type: 'result', id: cmdFill.id, ok: true, data: { filled: true, selector: '#title' } });
    assert.deepEqual((await fillP).data, { filled: true, selector: '#title' });

    const clickRefP = fx.bridge.execute(ctx, 'click', { tabId: 20, ref: 'e12345678-3' });
    const cmdClickRef = await ext.next('cmd');
    assert.deepEqual(cmdClickRef.args, { tabId: 20, ref: 'e12345678-3' });
    ext.json({ type: 'result', id: cmdClickRef.id, ok: true, data: { clicked: true, input: 'synthetic', effect: 'none', ref: 'e12345678-3', cookie: 'BAD' } });
    assert.deepEqual((await clickRefP).data, { clicked: true, input: 'synthetic', effect: 'none', ref: 'e12345678-3' });

    const staleP = fx.bridge.execute(ctx, 'fill', { tabId: 20, ref: 'e12345678-99', value: 'x' });
    const cmdStale = await ext.next('cmd');
    ext.json({ type: 'result', id: cmdStale.id, ok: false, error: { code: 'E_STALE_REF', message: 'secret detail' } });
    const staleRes = await staleP;
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.error.code, 'E_STALE_REF');
    assert.ok(!staleRes.error.message.includes('secret detail'));

    for (const [cmd, args] of [
      ['fill', { tabId: 20, selector: '#a', ref: 'e12345678-1', value: 'x' }],
      ['click', { tabId: 20, selector: '#a', ref: 'e12345678-1' }],
      ['list_elements', { tabId: 20, selector: '#a', ref: 'e12345678-1' }],
      ['fill', { tabId: 20, value: 'x' }],
      ['click', { tabId: 20 }],
    ]) {
      const bad = await fx.bridge.execute(ctx, cmd, args);
      assert.equal(bad.ok, false, `${cmd} invalid target should fail`);
      assert.equal(bad.error.code, 'E_SELECTOR');
    }

    // Anything but an image or Android package needs the user's card, bound to the content
    const badPath = path.join(fx.root, 'clip.mp4');
    fs.writeFileSync(badPath, 'hello world');
    const videoArgs = { tabId: 20, selector: 'input[type=file]', files: [{ path: badPath }] };
    const blocked = await fx.bridge.execute(ctx, 'upload_files', videoArgs);
    assert.equal(blocked.error.code, 'E_UPLOAD_NOT_APPROVED');
    const [card] = uploadConsent.list(ctx.chatId);
    assert.equal(card.files[0].path, fs.realpathSync(badPath));
    assert.equal(uploadConsent.resolve(card.id, 'once', { chatId: 'other' }).status, 403);
    assert.equal(uploadConsent.resolve(card.id, 'once', { chatId: ctx.chatId }).ok, true);
    const videoP = fx.bridge.execute(ctx, 'upload_files', videoArgs);
    const cmdVideo = await ext.next('cmd');
    assert.equal(cmdVideo.args.files[0].mime, 'video/mp4');
    assert.equal(cmdVideo.args.files[0].name, 'clip.mp4');
    ext.json({ type: 'result', id: cmdVideo.id, ok: true, data: { uploaded: 1, selector: 'input[type=file]' } });
    assert.equal((await videoP).ok, true);
    fs.writeFileSync(badPath, 'changed content');
    assert.equal((await fx.bridge.execute(ctx, 'upload_files', videoArgs)).error.code, 'E_UPLOAD_NOT_APPROVED');
    uploadConsent.clearChat(ctx.chatId);

    const pngPath = path.join(fx.root, 'book.png');
    fs.writeFileSync(pngPath, PNG_BYTES);
    const upP = fx.bridge.execute(ctx, 'upload_files', {
      tabId: 20,
      selector: 'input[type=file]',
      files: [{ path: pngPath, name: 'okladka.png' }],
    });
    const cmdUp = await ext.next('cmd');
    assert.equal(cmdUp.args.files.length, 1);
    assert.equal(cmdUp.args.files[0].mime, 'image/png');
    assert.equal(cmdUp.args.files[0].name, 'okladka.png');
    ext.json({ type: 'result', id: cmdUp.id, ok: true, data: { uploaded: 1, selector: 'input[type=file]' } });
    assert.deepEqual((await upP).data, { uploaded: 1, selector: 'input[type=file]' });

    // .aab packages: ZIP signature required, a fake .aab is rejected, a real one goes through
    const fakeAab = path.join(fx.root, 'fake.aab');
    fs.writeFileSync(fakeAab, 'not a zip');
    const badAab = await fx.bridge.execute(ctx, 'upload_files', { tabId: 20, selector: 'input[type=file]', files: [{ path: fakeAab }] });
    assert.equal(badAab.error.code, 'E_UPLOAD_NOT_APPROVED');
    const goodAab = path.join(fx.root, 'app.aab');
    fs.writeFileSync(goodAab, Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(64)]));
    const aabP = fx.bridge.execute(ctx, 'upload_files', { tabId: 20, selector: 'input[type=file]', files: [{ path: goodAab }] });
    const cmdAab = await ext.next('cmd');
    assert.equal(cmdAab.args.files[0].mime, 'application/octet-stream');
    assert.equal(cmdAab.args.files[0].name, 'app.aab');
    ext.json({ type: 'result', id: cmdAab.id, ok: true, data: { uploaded: 1, selector: 'input[type=file]' } });
    assert.equal((await aabP).ok, true);

    // removeDomain clears interact too
    fx.store.removeDomain(OWNER, 'www.vinted.pl');
    assert.equal(fx.store.isInteractAllowed(OWNER, 'www.vinted.pl'), false);
  } finally {
    await fx.close();
  }
});

test('choice states and click errors accept only typed fields and known diagnostics', () => {
  const raw = { checked: 'secret', 'aria-checked': 'mixed', 'aria-disabled': 'invalid', 'aria-expanded': 'false',
    selection_changed: false, value: 'secret', clicked: true, selector: '#choice' };
  const click = sanitizeResult('click', raw);
  assert.deepEqual(click, { clicked: true, selector: '#choice', 'aria-checked': 'mixed', 'aria-expanded': 'false', selection_changed: false });
  const list = sanitizeResult('list_elements', { elements: [raw] });
  assert.doesNotMatch(JSON.stringify(list), /secret|invalid/);
  const error = sanitizeError({ code: 'E_NOT_CLICKABLE', reason: 'covered', hit_tag: 'secret', message: 'secret' });
  assert.equal(error.reason, 'covered');
  assert.doesNotMatch(JSON.stringify(error), /secret/);
  assert.equal(sanitizeError({ code: 'E_NOT_CLICKABLE', reason: 'secret' }).reason, undefined);
});

test('stalled rendering is reported on reads and blocked clicks', () => {
  for (const mode of ['text', 'wireframe']) {
    assert.equal(sanitizeResult('page_read', { mode, rendering_stalled: true }).rendering_stalled, true);
    assert.equal(sanitizeResult('page_read', { mode, rendering_stalled: 'true' }).rendering_stalled, undefined);
  }
  assert.equal(sanitizeError({ code: 'E_NOT_CLICKABLE', reason: 'rendering_stalled' }).reason, 'rendering_stalled');
});

test('login fill requires human handoff and a matching interactive HTTPS tab', async () => {
  const { handoffAction, releaseChromeOwner } = await import('../lib/browser/handoff.js');
  const fx = await createFixture();
  const chatId = 'login-chat';
  const ctx = { ownerSessionId: OWNER, chatId };
  const origin = 'https://example.com';
  const tabId = 42;
  try {
    const ext = await fx.pairedClient();
    fx.store.approveDomain(OWNER, 'example.com', { interact: true });
    assert.equal((await fx.bridge.execute(ctx, 'human_login', { tabId })).ok, false);
    for (const name of ['open_url', 'focus_tab']) {
      const result = fx.bridge.execute(ctx, name, name === 'open_url' ? { url: origin } : { tabId });
      const cmd = await ext.next('cmd');
      ext.json({ type: 'result', id: cmd.id, ok: true, data: { tabId, url: origin, focused: true } });
      assert.equal((await result).ok, true);
    }
    const item = { id: 'login', type: 'browser_handoff', state: 'live', chatId, props: { tabId } };
    const act = body => handoffAction({ owner: OWNER, item, body,
      chromeTarget: (...args) => fx.bridge.handoffOrigin(OWNER, ...args),
      chromeLogin: (...args) => fx.bridge.fillHandoff(OWNER, ...args) });
    const input = { action: 'login', origin, event: { username: 'test', password: 'fixture' } };
    await assert.rejects(act(input));
    assert.deepEqual(await act({ action: 'start' }), { origin });
    await assert.rejects(act({ ...input, origin: 'https://other.example.com' }));
    const result = act(input);
    const cmd = await ext.next('cmd');
    assert.equal(cmd.name, 'human_login');
    assert.deepEqual(cmd.args, { tabId, origin, ...input.event });
    await assert.rejects(act({ action: 'finish' }), /busy/);
    ext.json({ type: 'result', id: cmd.id, ok: true, data: { filled: true, value: 'discard' } });
    assert.deepEqual(await result, { filled: true });
  } finally {
    releaseChromeOwner(OWNER);
    await fx.close();
  }
});
