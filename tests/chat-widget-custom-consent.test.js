/**
 * Consent registry semantics of custom widget packages: one decision per approved version for the
 * `custom` kind (an older approved version stays valid, revoking one version ends only it) while
 * `mcp-app` keeps one record per subject; a global package's consent is bound to the workspace it
 * is shown in.
 */
import './helpers/isolated-data-dir.js';
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWidgetConsentRegistry, MAX_HASHES_PER_SUBJECT } from '../lib/chat-widgets/security/consent.js';
import { createWidgetSecurity } from '../lib/chat-widgets/security/index.js';
import { createCustomWidgetService } from '../lib/chat-widgets/custom/index.js';
import { lookupBuiltinWidgetTool } from '../lib/chat-widgets/custom/tool-runner.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-custom-consent-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const h = (/** @type {string} */ c) => c.repeat(64);

describe('consent registry: multi-hash only for custom', () => {
  it('custom keeps every approved version; revoking one leaves the others', () => {
    const dataDir = fs.mkdtempSync(path.join(root, 'reg-'));
    const reg = createWidgetConsentRegistry({ dataDir });
    const v1 = { kind: 'custom', subject: 'workspace /w pkg', hash: h('a') };
    const v2 = { kind: 'custom', subject: 'workspace /w pkg', hash: h('b') };
    reg.grant(v1);
    reg.grant(v2);
    assert.equal(reg.check(v1).status, 'granted');
    assert.equal(reg.check(v2).status, 'granted');
    assert.equal(reg.check({ ...v1, hash: h('c') }).status, 'none');
    assert.equal(reg.check({ ...v1, hash: h('c') }).stale, true, 'a new hash is stale, not granted');
    const id1 = reg.list().find((row) => row.hash === v1.hash).id;
    reg.revoke(id1);
    assert.equal(reg.check(v1).status, 'none');
    assert.equal(reg.check(v2).status, 'granted');
    reg.deny(v1);
    assert.equal(reg.check(v1).status, 'denied');
    assert.equal(reg.check(v2).status, 'granted');
    reg.dispose();
  });

  it('custom versions per subject are capped (oldest dropped)', () => {
    const dataDir = fs.mkdtempSync(path.join(root, 'cap-'));
    const reg = createWidgetConsentRegistry({ dataDir });
    for (let i = 0; i < MAX_HASHES_PER_SUBJECT + 2; i += 1) reg.grant({ kind: 'custom', subject: 'global p workspace /w', hash: i.toString(16).padStart(64, '0') });
    assert.equal(reg.list().length, MAX_HASHES_PER_SUBJECT);
    assert.equal(reg.check({ kind: 'custom', subject: 'global p workspace /w', hash: (0).toString(16).padStart(64, '0') }).status, 'none');
    reg.dispose();
  });

  it('mcp-app and app keep a single record per subject (leaf 7 semantics)', () => {
    const dataDir = fs.mkdtempSync(path.join(root, 'single-'));
    const reg = createWidgetConsentRegistry({ dataDir });
    for (const kind of ['mcp-app', 'app']) {
      reg.grant({ kind, subject: 's', hash: h('a') });
      reg.grant({ kind, subject: 's', hash: h('b') });
      assert.equal(reg.check({ kind, subject: 's', hash: h('a') }).status, 'none', `${kind}: the new hash replaced the old one`);
      assert.equal(reg.check({ kind, subject: 's', hash: h('b') }).status, 'granted');
    }
    reg.dispose();
  });
});

describe('global package consent is bound to the workspace it is shown in', () => {
  it('a grant in workspace A does not apply in workspace B for the same hash', async () => {
    const dataDir = fs.mkdtempSync(path.join(root, 'data-'));
    const wsA = fs.mkdtempSync(path.join(root, 'wsA-'));
    const wsB = fs.mkdtempSync(path.join(root, 'wsB-'));
    const pkg = path.join(dataDir, 'widgets', 'shared');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'widget.json'), JSON.stringify({ id: 'shared', title: 'Shared', entry: 'index.html', permissions: { tools: ['todo_list'] } }));
    fs.writeFileSync(path.join(pkg, 'index.html'), '<!doctype html><p>x</p>');
    const folders = { 'chat-a': wsA, 'chat-b': wsB };
    const service = createCustomWidgetService({
      dataDir, lookupTool: lookupBuiltinWidgetTool,
      getChat: async (id) => (folders[id] ? { id, workspaceFolder: folders[id] } : null),
      isRegisteredFolder: (folder) => Object.values(folders).includes(folder),
    });
    const reg = createWidgetConsentRegistry({ dataDir });
    /** @param {string} chatId */
    const trustFor = async (chatId) => {
      const context = await service.prepareTrust({ type: 'custom:shared', chatId });
      const resolved = /** @type {any} */ (service.resolveTrust({ type: 'custom:shared', chatId }, { context }));
      assert.equal(resolved.ok, true, JSON.stringify(resolved));
      return resolved.subject;
    };
    const a = await trustFor('chat-a');
    const b = await trustFor('chat-b');
    assert.equal(a.resourceHash, b.resourceHash, 'same package bytes');
    assert.notEqual(a.subject, b.subject, 'the consent subject names the workspace');
    assert.ok(a.subject.includes(fs.realpathSync(wsA)) && b.subject.includes(fs.realpathSync(wsB)));
    assert.equal(a.sessionData.enableSubject, 'global shared', 'the enable toggle stays one per package');
    const hashOf = (/** @type {any} */ subject) => subject.resourceHash; // consent hash differs, subject decides isolation
    reg.grant({ kind: 'custom', subject: a.subject, hash: hashOf(a) });
    assert.equal(reg.check({ kind: 'custom', subject: a.subject, hash: hashOf(a) }).status, 'granted');
    assert.equal(reg.check({ kind: 'custom', subject: b.subject, hash: hashOf(b) }).status, 'none', 'workspace B must ask again');
    reg.dispose();
  });
});

describe('revoking one custom version closes only that version\'s sessions', () => {
  it('security.revokeConsent keeps the session of the other approved version', () => {
    const dataDir = fs.mkdtempSync(path.join(root, 'rev-'));
    const security = createWidgetSecurity({ dataDir, store: /** @type {any} */ ({ get: () => ({ state: 'live' }) }) });
    const subject = 'workspace /w pkg';
    const v1 = { kind: 'custom', subject, hash: h('a') };
    const v2 = { kind: 'custom', subject, hash: h('b') };
    const row1 = security.consents.grant(v1);
    security.consents.grant(v2);
    /** @param {string} widgetId @param {typeof v1} key */
    const open = (widgetId, key) => {
      const opened = /** @type {any} */ (security.sessions.open({ chatId: 'chat-rev', widgetId, consentKey: key, data: { kind: 'custom', subject: key.subject, consentHash: key.hash } }));
      assert.equal(opened.ok, true);
      return opened.token;
    };
    const token1 = open('w1', v1);
    const token2 = open('w2', v2);
    const alive = (/** @type {string} */ widgetId, /** @type {string} */ token) => Boolean(security.sessions.verify(token, { chatId: 'chat-rev', widgetId }));
    assert.ok(alive('w1', token1) && alive('w2', token2));
    security.revokeConsent(row1.id);
    assert.equal(alive('w1', token1), false, 'the revoked version loses its session');
    assert.equal(alive('w2', token2), true, 'the other approved version keeps its session');
    security.consents.dispose();
  });
});
