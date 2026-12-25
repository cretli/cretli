import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createFixture, OWNER } from './helpers/chrome-ext-fixture.js';

import {
  domainOfUrl, isSelfScope, normalizeSelfOrigin, originsFor, setSelfOrigin,
} from '../extensions/cretli-chrome/domains.js';

const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('the Cretli scope is one exact https origin, off until set', () => {
  assert.equal(domainOfUrl('https://localhost:3011/'), '');
  setSelfOrigin('https://localhost:3011/some/path');
  try {
    assert.equal(domainOfUrl('https://localhost:3011/?panel=todo'), 'https://localhost:3011');
    assert.equal(isSelfScope(domainOfUrl('https://localhost:3011/')), true);
    // Other ports, schemes and userinfo on the same host stay outside.
    assert.equal(domainOfUrl('https://localhost:3012/'), '');
    assert.equal(domainOfUrl('http://localhost:3011/'), '');
    assert.equal(domainOfUrl('https://user@localhost:3011/'), '');
    assert.equal(domainOfUrl('https://example.com/'), 'example.com');
    assert.deepEqual(originsFor('https://localhost:3011'), ['https://localhost/*']);
  } finally {
    setSelfOrigin('');
  }
  assert.equal(isSelfScope('https://localhost:3011'), false);
  assert.equal(normalizeSelfOrigin('http://localhost:3011'), '');
});

test('the worker restricts the Cretli page and only the popup can persist access', () => {
  const worker = read('extensions/cretli-chrome/service-worker.js');
  assert.match(worker, /if \(!isPopupSender\(sender\)\) return null;\s+await selfOriginReady;/);
  assert.match(worker, /\['fill', 'typeText', 'uploadFiles'\]\.includes\(method\)\) return fail\('E_SELF_RESTRICTED'/);
  assert.match(worker, /\{ \.\.\.payload, navOnly \}/);
  assert.match(read('extensions/cretli-chrome/content-script.js'),
    /navOnly && !el\.hasAttribute\?\.\('data-agent-nav'\)\) return \{ error: 'E_SELF_RESTRICTED' \}/);
});

test('approval and mutation controls are not marked as navigation', () => {
  const menu = read('app_front/features/todo/views/todoRowMenu.js');
  assert.match(menu, /action\.id === 'openChat' \|\| action\.id === 'openMainChat'\) button\.dataset\.agentNav/);
  for (const file of [
    'app_front/features/decisions/decisionCardHost.js',
    'app_front/features/decisions/cr-decision-deck.js',
    'app_front/features/chat/widgets/todo/todoWidgetView.js',
  ]) assert.doesNotMatch(read(file), /data-agent-nav|agentNav/);
});

test('bridge: the reported Cretli origin gets navigation-only access', async () => {
  const fx = await createFixture();
  try {
    const ext = await fx.pairedClient();
    const ctx = { ownerSessionId: OWNER, chatId: 'chat-self-1', authorize: async () => {} };
    const url = 'https://localhost:3011/?panel=todo';

    const before = await fx.bridge.execute(ctx, 'open_url', { url });
    assert.equal(before.error.code, 'E_DOMAIN_NOT_ALLOWED');

    ext.json({ type: 'extension.status', selfOrigin: 'https://localhost:3011' });
    ext.json({ type: 'ping' });
    await ext.next('pong');

    const open = fx.bridge.execute(ctx, 'open_url', { url });
    const openCmd = await ext.next('cmd');
    ext.json({ type: 'result', id: openCmd.id, ok: true, data: { tabId: 5, url, title: 'Cretli' } });
    assert.equal((await open).ok, true);

    const click = fx.bridge.execute(ctx, 'click', { tabId: 5, selector: '#header-menu-btn' });
    const clickCmd = await ext.next('cmd');
    // navOnly is decided by the worker; the server never forwards it.
    assert.deepEqual(clickCmd.args, { tabId: 5, selector: '#header-menu-btn' });
    ext.json({ type: 'result', id: clickCmd.id, ok: false, error: { code: 'E_SELF_RESTRICTED', message: 'x' } });
    assert.equal((await click).error.code, 'E_SELF_RESTRICTED');

    for (const [name, args] of [
      ['fill', { tabId: 5, selector: '#a', value: 'x' }],
      ['type_text', { tabId: 5, selector: '#a', text: 'x' }],
      ['upload_files', { tabId: 5, selector: '#a', files: [{ path: '/tmp/a.png' }] }],
      ['list_documents', { tabId: 5 }],
      ['download', { tabId: 5, items: [{ selector: 'a' }] }],
      ['click', { tabId: 5, selector: '#a', expect_download: true }],
    ]) {
      assert.equal((await fx.bridge.execute(ctx, name, args)).error.code, 'E_SELF_RESTRICTED', name);
    }

    // Another port on the same host is not Cretli.
    const other = await fx.bridge.execute(ctx, 'open_url', { url: 'https://localhost:4000/' });
    assert.equal(other.error.code, 'E_DOMAIN_NOT_ALLOWED');

    // Turning it off in the popup closes access to the already open tab.
    ext.json({ type: 'extension.status', selfOrigin: '' });
    ext.json({ type: 'ping' });
    await ext.next('pong');
    assert.equal((await fx.bridge.execute(ctx, 'click', { tabId: 5, selector: '#a' })).error.code, 'E_DOMAIN_NOT_ALLOWED');
  } finally {
    await fx.close?.();
  }
});
