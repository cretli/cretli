/**
 * Chrome extension domain consent widget (`chrome_ext_domain`):
 * verifies prompt creation, allow/interact/deny resolution, chat isolation,
 * Settings synchronization and consent widget bridge presentation.
 */
import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChromeExtStore, INSTANCE_OWNER_ID } from '../lib/browser/chrome-ext-store.js';
import {
  CHROME_EXT_DOMAIN_CONSENT_KIND,
  createChromeExtDomainConsent,
} from '../lib/browser/chrome-ext-domain-consent.js';
import { validateChatWidget } from '../lib/chat-widgets/registry.js';
import {
  consentWidgetPresentation,
  consentWidgetSummary,
} from '../lib/chat-widgets/types/consent.js';

function makeStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-chrome-ext-consent-'));
  return { dir, store: createChromeExtStore({ dir }), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('prompt creates a pending consent card, allow approves the host and pushes domains', () => {
  const { store, cleanup } = makeStore();
  try {
    const pushed = [];
    const events = [];
    const registry = createChromeExtDomainConsent({
      store,
      pushDomains: (ownerId) => pushed.push(ownerId),
    });
    registry.observe((event) => events.push(event));

    store.requestDomain(INSTANCE_OWNER_ID, 'invoices.example.com', 'chat-1');
    const id = registry.prompt({
      chatId: 'chat-1',
      ownerId: INSTANCE_OWNER_ID,
      domain: 'invoices.example.com',
      toolName: 'open_url',
    });
    assert.ok(id);
    assert.equal(registry.prompt({ chatId: 'chat-1', ownerId: INSTANCE_OWNER_ID, domain: 'invoices.example.com' }), id, 'reuses live card for the same chat and domain');
    assert.equal(validateChatWidget('consent', { kind: CHROME_EXT_DOMAIN_CONSENT_KIND, consent_id: id }).ok, true);

    const entry = registry.get(id);
    assert.deepEqual(
      { domain: consentWidgetPresentation(CHROME_EXT_DOMAIN_CONSENT_KIND, entry).domain, toolName: consentWidgetPresentation(CHROME_EXT_DOMAIN_CONSENT_KIND, entry).toolName },
      { domain: 'invoices.example.com', toolName: 'open_url' },
    );
    assert.equal(consentWidgetSummary(CHROME_EXT_DOMAIN_CONSENT_KIND, entry, 'allow'), 'invoices.example.com');

    assert.deepEqual(registry.resolve(id, 'allow', { chatId: 'other-chat' }), { ok: false, status: 403, error: 'forbidden-chat' });
    assert.deepEqual(registry.resolve(id, 'once', { chatId: 'chat-1' }), { ok: false, status: 400, error: 'invalid-decision' });

    const res = registry.resolve(id, 'allow', { chatId: 'chat-1' });
    assert.equal(res.ok, true);
    assert.equal(store.isDomainAllowed(INSTANCE_OWNER_ID, 'invoices.example.com'), true);
    assert.equal(store.isInteractAllowed(INSTANCE_OWNER_ID, 'invoices.example.com'), false);
    assert.deepEqual(pushed, [INSTANCE_OWNER_ID]);
    assert.equal(registry.get(id), null);
    assert.deepEqual(events.map((e) => e.type), ['create', 'settle']);
    assert.equal(events[1].outcome, 'allow');
  } finally {
    cleanup();
  }
});

test('interact approves both host and form interaction; deny removes pending request', () => {
  const { store, cleanup } = makeStore();
  try {
    const registry = createChromeExtDomainConsent({ store });
    store.requestDomain(INSTANCE_OWNER_ID, 'forms.example.com', 'chat-2');
    const id1 = registry.prompt({ chatId: 'chat-2', ownerId: INSTANCE_OWNER_ID, domain: 'forms.example.com', toolName: 'open_url' });
    assert.equal(registry.resolve(id1, 'interact', { chatId: 'chat-2' }).ok, true);
    assert.equal(store.isDomainAllowed(INSTANCE_OWNER_ID, 'forms.example.com'), true);
    assert.equal(store.isInteractAllowed(INSTANCE_OWNER_ID, 'forms.example.com'), true);

    store.requestDomain(INSTANCE_OWNER_ID, 'blocked.example.com', 'chat-2');
    const id2 = registry.prompt({ chatId: 'chat-2', ownerId: INSTANCE_OWNER_ID, domain: 'blocked.example.com' });
    assert.equal(registry.resolve(id2, 'deny', { chatId: 'chat-2' }).ok, true);
    assert.equal(store.isDomainAllowed(INSTANCE_OWNER_ID, 'blocked.example.com'), false);
    assert.equal(store.listDomains(INSTANCE_OWNER_ID).pending.length, 0);
  } finally {
    cleanup();
  }
});

test('settleByDomain settles matching live cards when human acts in Settings', () => {
  const { store, cleanup } = makeStore();
  try {
    const outcomes = [];
    const registry = createChromeExtDomainConsent({ store });
    registry.observe((e) => { if (e.type === 'settle') outcomes.push(e.outcome); });
    const id = registry.prompt({ chatId: 'chat-3', ownerId: INSTANCE_OWNER_ID, domain: 'portal.example.com' });
    assert.equal(registry.settleByDomain(INSTANCE_OWNER_ID, 'portal.example.com', 'allow'), 1);
    assert.equal(registry.get(id), null);
    assert.deepEqual(outcomes, ['allow']);
  } finally {
    cleanup();
  }
});

test('local handoff creates a page-link card without granting Chrome access', async () => {
  const { chromeExtLocalHandoffUrl } = await import('../lib/browser/chrome-ext-domain-consent.js');
  const { consentWidgetView } = await import('../app_front/features/chat/widgets/consent/consentWidgetModel.js');
  const { createFixture, OWNER } = await import('./helpers/chrome-ext-fixture.js');
  const { store, cleanup } = makeStore();
  const registry = createChromeExtDomainConsent({ store });
  const fx = await createFixture({ domainConsent: registry });
  try {
    const ext = await fx.pairedClient();
    const ctx = { ownerSessionId: OWNER, chatId: 'local-card', authorize: async () => {} };
    const url = 'https://localhost:3011/settings/connection-companion';
    assert.equal(chromeExtLocalHandoffUrl(`${url}?token=private#secret`), url);
    for (const invalid of ['http://localhost:3011/', 'https://user:pass@localhost/', 'javascript:alert(1)', 'https://example.com/']) {
      assert.equal(chromeExtLocalHandoffUrl(invalid), '');
    }
    assert.equal((await fx.bridge.execute(ctx, 'open_url', { url: 'http://localhost/' })).error.code, 'E_DOMAIN_NOT_ALLOWED');
    assert.equal(registry.list(ctx.chatId).length, 0);
    const denied = await fx.bridge.execute(ctx, 'open_url', { url });
    assert.equal(denied.error.code, 'E_DOMAIN_NOT_ALLOWED');
    assert.match(denied.error.message, /chat card/);
    const [entry] = registry.list(ctx.chatId);
    assert.equal(entry.selfUrl, url);
    assert.equal(entry.domain, 'https://localhost:3011');
    const presentation = consentWidgetPresentation(CHROME_EXT_DOMAIN_CONSENT_KIND, entry);
    assert.equal(presentation.selfUrl, url);
    assert.deepEqual(consentWidgetView({ props: { kind: CHROME_EXT_DOMAIN_CONSENT_KIND }, consent: presentation }).decisions, ['allow', 'deny']);
    assert.equal(registry.resolve(entry.id, 'allow', { chatId: 'foreign' }).status, 403);
    assert.equal(registry.resolve(entry.id, 'interact', { chatId: ctx.chatId }).status, 400);
    const retry = () => registry.resolve(entry.id, 'allow', { chatId: ctx.chatId, selfAccess: fx.bridge.selfAccess });
    assert.equal(retry().status, 409);
    assert.ok(registry.get(entry.id));
    ext.json({ type: 'extension.status', selfOrigin: 'https://localhost:4000' });
    ext.json({ type: 'ping' });
    await ext.next('pong');
    assert.equal(fx.bridge.selfAccess(OWNER, entry.domain), 'mismatch');
    assert.equal(retry().status, 409);
    assert.deepEqual(store.listDomains(INSTANCE_OWNER_ID), { allowed: [], interact: [], pending: [] });
    ext.json({ type: 'extension.status', selfOrigin: 'https://localhost:3011' });
    ext.json({ type: 'ping' });
    await ext.next('pong');
    assert.equal(retry().ok, true);
    assert.equal(registry.get(entry.id), null);
    const opened = fx.bridge.execute(ctx, 'open_url', { url });
    const cmd = await ext.next('cmd');
    ext.json({ type: 'result', id: cmd.id, ok: true, data: { tabId: 5, url, title: 'Cretli' } });
    assert.equal((await opened).ok, true);
    assert.equal((await fx.bridge.execute(ctx, 'fill', { tabId: 5, selector: '#a', value: 'x' })).error.code, 'E_SELF_RESTRICTED');
    assert.equal((await fx.bridge.execute(ctx, 'open_url', { url: 'https://localhost:4000/' })).error.code, 'E_DOMAIN_NOT_ALLOWED', 'another port still needs its own setup');
    registry.clearChat(ctx.chatId);
  } finally { await fx.close(); cleanup(); }
});
