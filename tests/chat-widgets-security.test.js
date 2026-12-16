/**
 * Widget security layer (lib/chat-widgets/security/): consent registry (grant, deny, hash
 * invalidation, revoke, one-time grants, pending cards), CSP equal to the declared `_meta.ui.csp`
 * with Cretli/loopback sources stripped, permissions, allowlist, limits, session tokens and the
 * audit log without confidential fields.
 */
import './helpers/isolated-data-dir.js';
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createWidgetConsentRegistry,
  normalizeWidgetConsentKey,
  widgetConsentHash,
  WIDGET_CONSENT_FILE,
} from '../lib/chat-widgets/security/consent.js';
import { createWidgetSecuritySettings, normalizeWidgetLimits, DEFAULT_WIDGET_LIMITS } from '../lib/chat-widgets/security/settings.js';
import { createRateLimiter } from '../lib/chat-widgets/security/limits.js';
import { createWidgetSessionRegistry } from '../lib/chat-widgets/security/sessions.js';
import { auditArguments, createWidgetAuditLog, normalizeFrontAuditEntry, redactConfidential, REDACTED } from '../lib/chat-widgets/security/audit.js';
import {
  buildSandboxPermissionsPolicy,
  buildSandboxProxyCsp,
  isForbiddenCspSource,
  normalizeDeclaredCsp,
  normalizeDeclaredPermissions,
  permissionsAllowAttribute,
  renderSandboxProxyHtml,
} from '../lib/chat-widgets/sandbox-proxy.js';

/** @type {string[]} */
const dirs = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-widget-security-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length) fs.rmSync(/** @type {string} */ (dirs.pop()), { recursive: true, force: true });
});

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const KEY = { kind: 'mcp-app', subject: 'srv ui://x/view.html', hash: HASH_A };

describe('consent registry', () => {
  it('validates keys', () => {
    assert.deepEqual(normalizeWidgetConsentKey(KEY), KEY);
    assert.equal(normalizeWidgetConsentKey({ ...KEY, kind: 'other' }), null);
    assert.equal(normalizeWidgetConsentKey({ ...KEY, hash: 'short' }), null);
    assert.equal(normalizeWidgetConsentKey({ ...KEY, subject: '' }), null);
  });

  it('grant persists for the exact hash; a new hash invalidates it (stale)', () => {
    const dataDir = tempDir();
    const registry = createWidgetConsentRegistry({ dataDir });
    assert.equal(registry.check(KEY).status, 'none');
    registry.grant(KEY, { serverId: 'srv' });
    assert.equal(registry.check(KEY).status, 'granted');
    assert.ok(fs.existsSync(path.join(dataDir, WIDGET_CONSENT_FILE)), 'stored under the data dir');
    const reopened = createWidgetConsentRegistry({ dataDir });
    assert.equal(reopened.check(KEY).status, 'granted', 'survives a restart');
    const changed = reopened.check({ ...KEY, hash: HASH_B });
    assert.deepEqual([changed.status, changed.stale], ['none', true], 'a changed resource hash needs a new consent');
  });

  it('deny persists and is reported as denied', () => {
    const registry = createWidgetConsentRegistry({ dataDir: tempDir() });
    registry.deny(KEY);
    assert.equal(registry.check(KEY).status, 'denied');
  });

  it('revoke removes the record and one-time grants of the subject', () => {
    const registry = createWidgetConsentRegistry({ dataDir: tempDir() });
    const row = registry.grant(KEY);
    assert.equal(registry.list().length, 1);
    assert.equal(registry.revoke(row.id)?.id, row.id);
    assert.equal(registry.check(KEY).status, 'none');
    assert.equal(registry.revoke(row.id), null);

    const prompt = registry.request({ chatId: 'chat-1', key: KEY });
    assert.ok(prompt.ok);
    registry.answer(/** @type {any} */ (prompt).id, 'once', { chatId: 'chat-1' });
    assert.equal(registry.check(KEY, 'chat-1').status, 'granted');
    const other = registry.grant({ ...KEY, hash: HASH_B });
    registry.revoke(other.id);
    assert.equal(registry.check(KEY, 'chat-1').status, 'none', 'revoking the subject also drops once grants');
  });

  it('cards: one per (chat, key), observers see create and settle, owner-only answers', () => {
    const registry = createWidgetConsentRegistry({ dataDir: tempDir() });
    /** @type {any[]} */
    const events = [];
    registry.observe((event) => events.push(event));
    const first = /** @type {any} */ (registry.request({ chatId: 'chat-1', widgetId: 'w1', key: KEY, details: { serverId: 'srv', domains: { connectDomains: ['https://api.example.com'] }, permissions: ['camera'] } }));
    const again = /** @type {any} */ (registry.request({ chatId: 'chat-1', widgetId: 'w1', key: KEY }));
    assert.equal(first.created, true);
    assert.equal(again.created, false);
    assert.equal(again.id, first.id);
    assert.equal(events.filter((e) => e.type === 'create').length, 1);
    const entry = registry.get(first.id);
    assert.equal(entry.chatId, 'chat-1');
    assert.deepEqual(entry.domains, { connectDomains: ['https://api.example.com'] });
    assert.deepEqual(registry.answer(first.id, 'allow', { chatId: 'chat-2' }), { ok: false, code: 'forbidden-chat' });
    assert.deepEqual(registry.answer(first.id, 'maybe', { chatId: 'chat-1' }), { ok: false, code: 'invalid-decision' });
    assert.equal(registry.answer(first.id, 'allow', { chatId: 'chat-1' }).ok, true);
    assert.equal(registry.check(KEY).status, 'granted');
    assert.deepEqual(events.at(-1), { type: 'settle', id: first.id, chatId: 'chat-1', outcome: 'allow', entry: events.at(-1).entry });
    assert.equal(registry.get(first.id), null);
    assert.equal(registry.answer(first.id, 'allow', { chatId: 'chat-1' }).code, 'not-found');
  });

  it('an unanswered card times out', () => {
    /** @type {Array<() => void>} */
    const timers = [];
    const registry = createWidgetConsentRegistry({
      dataDir: tempDir(),
      setTimeoutFn: /** @type {any} */ ((fn) => { timers.push(fn); return { unref() {} }; }),
      clearTimeoutFn: /** @type {any} */ (() => {}),
    });
    /** @type {any[]} */
    const events = [];
    registry.observe((event) => events.push(event));
    const prompt = /** @type {any} */ (registry.request({ chatId: 'chat-1', key: KEY }));
    timers[0]();
    assert.equal(events.at(-1).outcome, 'timeout');
    assert.equal(registry.get(prompt.id), null);
  });

  it('the consent hash covers the resource and its capabilities', () => {
    const base = widgetConsentHash({ resourceHash: HASH_A, csp: { connectDomains: ['https://a.example'] }, permissions: [] });
    assert.equal(base, widgetConsentHash({ resourceHash: HASH_A, csp: { connectDomains: ['https://a.example'] }, permissions: [] }));
    assert.notEqual(base, widgetConsentHash({ resourceHash: HASH_B, csp: { connectDomains: ['https://a.example'] }, permissions: [] }));
    assert.notEqual(base, widgetConsentHash({ resourceHash: HASH_A, csp: { connectDomains: ['https://a.example', 'https://b.example'] }, permissions: [] }));
    assert.notEqual(base, widgetConsentHash({ resourceHash: HASH_A, csp: { connectDomains: ['https://a.example'] }, permissions: ['camera'] }));
  });
});

describe('CSP and permissions', () => {
  it('default CSP blocks every connection', () => {
    const csp = buildSandboxProxyCsp({ hostOrigin: 'http://127.0.0.1:3311' });
    assert.match(csp, /connect-src 'none'/);
    assert.match(csp, /default-src 'none'/);
  });

  it('CSP equals the declared lists exactly', () => {
    const declared = { connectDomains: ['https://api.example.com'], resourceDomains: ['https://cdn.example'], frameDomains: ['https://frame.example'], baseUriDomains: ['https://base.example'] };
    const csp = buildSandboxProxyCsp({ hostOrigin: 'https://cretli.lan:3011', csp: declared });
    assert.ok(csp.includes('connect-src https://api.example.com;'), csp);
    assert.ok(csp.includes("script-src 'unsafe-inline' https://cdn.example;"), csp);
    assert.ok(csp.includes('frame-src about: https://frame.example;'), csp);
    assert.ok(csp.includes('base-uri https://base.example;'), csp);
    assert.ok(!csp.includes('cretli.lan'.concat(' ')) && !/connect-src[^;]*cretli/.test(csp));
  });

  it('strips Cretli itself, localhost and loopback/private addresses (F7)', () => {
    const normalized = normalizeDeclaredCsp({
      connectDomains: [
        'https://cretli.lan:3011', 'https://cretli.lan:9999', 'https://*.lan', 'http://localhost:3000', 'http://app.localhost',
        'http://127.0.0.1:8080', 'http://10.0.0.5', 'http://192.168.1.10', 'http://172.20.0.1', 'https://api.example.com',
      ],
      resourceDomains: ['https://cretli.lan', 'https://cdn.example'],
    }, { hostOrigin: 'https://cretli.lan:3011' });
    assert.deepEqual(normalized.connectDomains, ['https://api.example.com']);
    assert.deepEqual(normalized.resourceDomains, ['https://cdn.example']);
    assert.equal(isForbiddenCspSource('https://*.example.com', 'cretli.example.com'), true, 'a wildcard covering Cretli is refused');
    assert.equal(isForbiddenCspSource('https://*.example.com', 'cretli.lan'), false);
    assert.equal(isForbiddenCspSource('https://172.32.0.1', ''), false, '172.32/16 is public');
  });

  it('permissions: only known names; allow attribute and Permissions-Policy follow the grant', () => {
    assert.deepEqual(normalizeDeclaredPermissions({ camera: {}, clipboardWrite: {}, usb: {} }), ['camera', 'clipboardWrite']);
    assert.deepEqual(normalizeDeclaredPermissions(['microphone', 'x']), ['microphone']);
    assert.deepEqual(normalizeDeclaredPermissions(null), []);
    assert.equal(permissionsAllowAttribute(['camera', 'clipboardWrite']), 'camera; clipboard-write');
    assert.equal(buildSandboxPermissionsPolicy([]), 'camera=(), microphone=(), geolocation=(), clipboard-write=()');
    assert.equal(buildSandboxPermissionsPolicy(['geolocation']), 'camera=(), microphone=(), geolocation=*, clipboard-write=()');
    assert.ok(renderSandboxProxyHtml('http://h:1', { permissions: ['camera'] }).includes('var ALLOW = "camera"'));
    assert.ok(renderSandboxProxyHtml('http://h:1').includes('var ALLOW = ""'));
  });
});

describe('settings: allowlist and limits', () => {
  it('allowlist is empty by default and persisted', () => {
    const dataDir = tempDir();
    const settings = createWidgetSecuritySettings({ dataDir });
    assert.deepEqual(settings.getAllowlist(), []);
    assert.equal(settings.isServerAllowed('srv'), false);
    assert.deepEqual(settings.setAllowlist(['srv', 'srv', '', 7, 'other']), ['srv', 'other']);
    assert.equal(createWidgetSecuritySettings({ dataDir }).isServerAllowed('srv'), true);
  });

  it('limits are clamped', () => {
    assert.deepEqual(normalizeWidgetLimits(null), { ...DEFAULT_WIDGET_LIMITS });
    assert.deepEqual(normalizeWidgetLimits({ maxHtmlBytes: 10, maxActivePerChat: 1000, toolCallsPerMinute: 'x' }), {
      maxHtmlBytes: 1024, maxActivePerChat: 32, toolCallsPerMinute: DEFAULT_WIDGET_LIMITS.toolCallsPerMinute,
    });
  });
});

describe('rate limiter and sessions', () => {
  it('rate limiter refuses over the window budget and recovers', () => {
    let at = 0;
    const limiter = createRateLimiter({ limit: 2, windowMs: 1000, now: () => at });
    assert.equal(limiter.hit('k').ok, true);
    assert.equal(limiter.hit('k').ok, true);
    const refused = /** @type {any} */ (limiter.hit('k'));
    assert.equal(refused.ok, false);
    assert.equal(refused.retryAfterMs, 1000);
    assert.equal(limiter.hit('other').ok, true, 'keys are independent');
    at = 1000;
    assert.equal(limiter.hit('k').ok, true);
  });

  it('tokens are bound to (chat, widget), rotate on reopen and count towards the chat limit', () => {
    let at = 0;
    const sessions = createWidgetSessionRegistry({ maxActivePerChat: 2, now: () => at, idleMs: 1000 });
    const a = /** @type {any} */ (sessions.open({ chatId: 'c1', widgetId: 'w1' }));
    assert.ok(a.ok);
    assert.ok(sessions.verify(a.token, { chatId: 'c1', widgetId: 'w1' }));
    assert.equal(sessions.verify(a.token, { chatId: 'c1', widgetId: 'w2' }), null, 'another widget');
    assert.equal(sessions.verify(a.token, { chatId: 'c2', widgetId: 'w1' }), null, 'another chat');
    assert.equal(sessions.verify('x'.repeat(43), { chatId: 'c1', widgetId: 'w1' }), null);
    const rotated = /** @type {any} */ (sessions.open({ chatId: 'c1', widgetId: 'w1' }));
    assert.equal(sessions.verify(a.token, { chatId: 'c1', widgetId: 'w1' }), null, 'the old token dies on reopen');
    assert.ok(sessions.verify(rotated.token, { chatId: 'c1', widgetId: 'w1' }));
    assert.ok(sessions.open({ chatId: 'c1', widgetId: 'w2' }).ok);
    const third = /** @type {any} */ (sessions.open({ chatId: 'c1', widgetId: 'w3' }));
    assert.deepEqual([third.ok, third.code, third.limit], [false, 'too_many_active_widgets', 2]);
    assert.ok(sessions.open({ chatId: 'c2', widgetId: 'w9' }).ok, 'other chats are not affected');
    assert.equal(sessions.close(rotated.token, { chatId: 'c1', widgetId: 'w1' }), true);
    assert.ok(sessions.open({ chatId: 'c1', widgetId: 'w3' }).ok, 'closing frees a slot');
    at = 5000;
    assert.equal(sessions.countActive('c1'), 0, 'idle sessions expire');
  });

  it('sessions die with a revoked consent subject or a removed server', () => {
    const sessions = createWidgetSessionRegistry({ maxActivePerChat: 5 });
    const a = /** @type {any} */ (sessions.open({ chatId: 'c1', widgetId: 'w1', consentKey: { kind: 'mcp-app', subject: 's' }, data: { serverId: 'srv', kind: 'mcp-app' } }));
    const b = /** @type {any} */ (sessions.open({ chatId: 'c1', widgetId: 'w2', data: { serverId: 'other', kind: 'mcp-app' } }));
    assert.equal(sessions.revokeSubject({ kind: 'mcp-app', subject: 's' }), 1);
    assert.equal(sessions.verify(a.token, { chatId: 'c1', widgetId: 'w1' }), null);
    assert.equal(sessions.revokeWhere((data) => data.serverId === 'other'), 1);
    assert.equal(sessions.verify(b.token, { chatId: 'c1', widgetId: 'w2' }), null);
  });
});

describe('audit log', () => {
  const schema = {
    type: 'object',
    properties: {
      query: { type: 'string' },
      pin_code: { type: 'string', writeOnly: true },
      note: { type: 'string', 'x-confidential': true },
      nested: { type: 'object', properties: { secretValue: { type: 'string' }, label: { type: 'string' } } },
      items: { type: 'array', items: { type: 'object', properties: { pw: { type: 'string', format: 'password' } } } },
    },
  };

  it('redacts fields marked confidential by schema or by name', () => {
    const redacted = /** @type {any} */ (redactConfidential({
      query: 'weather', pin_code: '1234', note: 'private', apiKey: 'k-1', nested: { secretValue: 's', label: 'ok' }, items: [{ pw: 'p' }], Authorization: 'Bearer x',
    }, schema));
    assert.deepEqual(redacted, {
      query: 'weather', pin_code: REDACTED, note: REDACTED, apiKey: REDACTED, nested: { secretValue: REDACTED, label: 'ok' }, items: [{ pw: REDACTED }], Authorization: REDACTED,
    });
    assert.deepEqual(auditArguments({ blob: 'x'.repeat(5000) }, null), { truncated: true, bytes: 5011 });
  });

  it('writes JSON lines without confidential contents and rotates by size', () => {
    const dataDir = tempDir();
    const log = createWidgetAuditLog({ dataDir, maxBytes: 600 });
    for (let i = 0; i < 6; i += 1) {
      log.append({ chatId: 'c1', widgetId: 'w1', dir: 'host->server', method: 'tools/call', outcome: 'ok', tool: 't', args: auditArguments({ token: 'tok-secret', q: i }, null) });
    }
    const text = fs.readFileSync(log.file, 'utf8') + (fs.existsSync(`${log.file}.1`) ? fs.readFileSync(`${log.file}.1`, 'utf8') : '');
    assert.ok(!text.includes('tok-secret'), 'a confidential value never reaches the file');
    assert.ok(fs.existsSync(`${log.file}.1`), 'rotated');
    assert.equal(log.read({ limit: 1 })[0].args.token, REDACTED);
  });

  it('front entries keep metadata only', () => {
    assert.deepEqual(normalizeFrontAuditEntry({ dir: 'view->host', method: 'ui/message', kind: 'request', outcome: 'received', bytes: 42, params: { content: 'secret text' } }), {
      dir: 'view->host', method: 'ui/message', kind: 'request', outcome: 'received', bytes: 42,
    });
    assert.equal(normalizeFrontAuditEntry({ dir: 'host->server' }), null, 'the host page cannot forge server-side entries');
    assert.equal(normalizeFrontAuditEntry(null), null);
    assert.equal(normalizeFrontAuditEntry({ dir: 'view->host', method: 'bad method!' }).method, undefined);
  });
});
