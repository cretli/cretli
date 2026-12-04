import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createFixture, OWNER } from './helpers/chrome-ext-fixture.js';

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(16, 1),
]);

test('interact capability: read-only host rejects fill/click/elements/upload, interact host allows them', async () => {
  const fx = await createFixture();
  try {
    const ext = await fx.pairedClient();
    const ctx = { ownerSessionId: OWNER, chatId: 'chat-interact-1', authorize: async () => {} };

    // 1. Bank/invoice host: allowed (read-only), NOT interact
    fx.store.approveDomain(OWNER, 'bank.example.com');
    const openBank = fx.bridge.execute(ctx, 'open_url', { url: 'https://bank.example.com/invoices' });
    const cmdOpen1 = await ext.next('cmd');
    ext.json({ type: 'result', id: cmdOpen1.id, ok: true, data: { tabId: 10, url: 'https://bank.example.com/invoices', title: 'Bank' } });
    assert.equal((await openBank).ok, true);

    // page_state is allowed on read-only hosts
    const stateResP = fx.bridge.execute(ctx, 'page_state', { tabId: 10 });
    const cmdState = await ext.next('cmd');
    ext.json({ type: 'result', id: cmdState.id, ok: true, data: { tabId: 10, url: 'https://bank.example.com/invoices', title: 'Bank' } });
    assert.deepEqual((await stateResP).data, { tabId: 10, url: 'https://bank.example.com/invoices', title: 'Bank' });

    // All interactive commands must fail with E_INTERACT_NOT_ALLOWED
    for (const [cmd, args] of [
      ['list_elements', { tabId: 10 }],
      ['fill', { tabId: 10, selector: '#title', value: 'x' }],
      ['click', { tabId: 10, selector: '#btn' }],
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

    // fill & click succeed
    const fillP = fx.bridge.execute(ctx, 'fill', { tabId: 20, selector: '#title', value: 'Diuna - Frank Herbert' });
    const cmdFill = await ext.next('cmd');
    assert.equal(cmdFill.args.value, 'Diuna - Frank Herbert');
    ext.json({ type: 'result', id: cmdFill.id, ok: true, data: { filled: true, selector: '#title' } });
    assert.deepEqual((await fillP).data, { filled: true, selector: '#title' });

    // upload_files sniffs magic bytes: rejects non-image, accepts PNG
    const badPath = path.join(fx.root, 'not-image.txt');
    fs.writeFileSync(badPath, 'hello world');
    const badUpload = await fx.bridge.execute(ctx, 'upload_files', {
      tabId: 20,
      selector: 'input[type=file]',
      files: [{ path: badPath }],
    });
    assert.equal(badUpload.ok, false);
    assert.equal(badUpload.error.code, 'E_TYPE');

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

    // removeDomain clears interact too
    fx.store.removeDomain(OWNER, 'www.vinted.pl');
    assert.equal(fx.store.isInteractAllowed(OWNER, 'www.vinted.pl'), false);
  } finally {
    await fx.close();
  }
});
