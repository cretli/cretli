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
