/**
 * Front enforcement helpers of the sandbox host (app_front/features/chat/widgets/sandbox/
 * mcpAppSecurity.js) and the Settings allowlist model: View message validation, metadata-only
 * audit entries, sandbox-session answers mapped to a text fallback or a readable error, and the
 * fullscreen rule (live widget + user gesture or explicit confirmation).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_VIEW_MESSAGE_CHARS,
  auditEntryFor,
  createAuditBuffer,
  fullscreenDecision,
  interpretSessionResponse,
  permissionsAllowAttribute,
  resourceHashFromMediaUrl,
  sandboxSessionBody,
  validateViewMessage,
} from '../app_front/features/chat/widgets/sandbox/mcpAppSecurity.js';
import { buildSandboxProxyUrl } from '../app_front/features/chat/widgets/sandbox/mcpAppModel.js';

const SHA = 'f'.repeat(64);

describe('View message validation', () => {
  it('accepts JSON-RPC requests, notifications and responses', () => {
    assert.deepEqual(validateViewMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x' } }).kind, 'request');
    assert.deepEqual(validateViewMessage({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: {} }).kind, 'notification');
    assert.deepEqual(validateViewMessage({ jsonrpc: '2.0', id: 3, result: {} }).kind, 'response');
  });

  it('refuses malformed and oversized messages, keeping the id so the request can be answered', () => {
    assert.equal(validateViewMessage(null).ok, false);
    assert.equal(/** @type {any} */ (validateViewMessage({ jsonrpc: '2.0', id: 2, method: 'bad method' })).code, 'invalid_method');
    assert.equal(/** @type {any} */ (validateViewMessage({ jsonrpc: '2.0', id: 2, method: 'x', params: 'str' })).code, 'invalid_params');
    assert.equal(/** @type {any} */ (validateViewMessage({ jsonrpc: '2.0', id: {}, method: 'x' })).code, 'invalid_id');
    const huge = /** @type {any} */ (validateViewMessage({ jsonrpc: '2.0', id: 9, method: 'ui/message', params: { text: 'x'.repeat(MAX_VIEW_MESSAGE_CHARS) } }));
    assert.deepEqual([huge.ok, huge.code, huge.id], [false, 'message_too_large', 9]);
    const cyclic = /** @type {any} */ ({ jsonrpc: '2.0' });
    cyclic.self = cyclic;
    assert.equal(/** @type {any} */ (validateViewMessage(cyclic)).code, 'unserializable');
  });
});

describe('audit entries', () => {
  it('carry metadata only, never params or results', () => {
    const entry = auditEntryFor('view->host', { jsonrpc: '2.0', id: 1, method: 'ui/message', params: { content: [{ type: 'text', text: 'private words' }] } });
    assert.deepEqual(Object.keys(entry).sort(), ['bytes', 'dir', 'kind', 'method', 'outcome']);
    assert.ok(!JSON.stringify(entry).includes('private words'));
    const reply = auditEntryFor('host->view', { jsonrpc: '2.0', id: 1, error: { code: -32001, message: 'no' } });
    assert.deepEqual([reply.kind, reply.outcome, reply.code], ['response', 'error', -32001]);
  });

  it('buffer flushes by size and by timer', () => {
    /** @type {any[][]} */
    const batches = [];
    /** @type {Array<() => void>} */
    const timers = [];
    const buffer = createAuditBuffer({ flush: (entries) => batches.push(entries), max: 2, setTimer: (fn) => { timers.push(fn); return 1; }, clearTimer: () => {} });
    buffer.push({ a: 1 });
    buffer.push({ a: 2 });
    assert.equal(batches.length, 1);
    buffer.push({ a: 3 });
    timers.at(-1)?.();
    assert.deepEqual(batches.map((batch) => batch.length), [2, 1]);
  });
});

describe('sandbox session', () => {
  it('sends the resource hash and the declared CSP and permissions', () => {
    assert.equal(resourceHashFromMediaUrl(`/api/chats/c/mcp-apps/${SHA}.html`), SHA);
    assert.equal(resourceHashFromMediaUrl('/api/other'), '');
    assert.deepEqual(sandboxSessionBody({ chatId: 'c', source: { mediaUrl: `/api/chats/c/mcp-apps/${SHA}.html`, csp: { connectDomains: ['https://a.example'] }, permissions: { camera: {} } } }), {
      chatId: 'c', resourceHash: SHA, csp: { connectDomains: ['https://a.example'] }, permissions: { camera: {} },
    });
  });

  it('maps every refusal to a text fallback or a readable error', () => {
    const allowed = interpretSessionResponse(200, { ok: true, status: 'allowed', token: 't', csp: { connectDomains: [] }, permissions: ['camera'], limits: { maxHtmlBytes: 10 } });
    assert.equal(allowed.phase, 'allowed');
    const cases = [
      [200, { ok: false, status: 'not_allowlisted', serverId: 'srv' }, 'chatWidgets.mcpApp.notAllowlisted', false],
      [200, { ok: false, status: 'consent_required' }, 'chatWidgets.mcpApp.consentRequired', true],
      [200, { ok: false, status: 'consent_required', stale: true }, 'chatWidgets.mcpApp.consentChanged', true],
      [200, { ok: false, status: 'denied' }, 'chatWidgets.mcpApp.consentDenied', false],
      [200, { ok: false, status: 'unsupported' }, 'chatWidgets.mcpApp.unsupported', false],
      [413, { ok: false, status: 'html_too_large', maxBytes: 2048 }, 'chatWidgets.mcpApp.htmlTooLarge', false],
      [429, { ok: false, status: 'too_many_active_widgets', limit: 8 }, 'chatWidgets.mcpApp.tooManyActive', true],
      [0, null, 'chatWidgets.mcpApp.sessionError', false],
    ];
    for (const [status, body, key, retry] of cases) {
      const verdict = /** @type {any} */ (interpretSessionResponse(/** @type {number} */ (status), /** @type {any} */ (body)));
      assert.equal(verdict.phase, 'blocked');
      assert.equal(verdict.messageKey, key);
      assert.equal(verdict.retryOnChange, retry);
    }
    assert.deepEqual(/** @type {any} */ (interpretSessionResponse(413, { status: 'html_too_large', maxBytes: 2048 })).params, { max: 2 });
  });

  it('builds the proxy URL from the gate answer only', () => {
    const url = buildSandboxProxyUrl({ hostOrigin: 'http://h:1', csp: { connectDomains: ['https://a.example'] }, permissions: ['camera', 'clipboardWrite'] });
    const params = new URLSearchParams(url.split('?')[1]);
    assert.equal(params.get('perm'), 'camera,clipboardWrite');
    assert.deepEqual(JSON.parse(String(params.get('csp'))), { connectDomains: ['https://a.example'] });
    assert.equal(new URLSearchParams(buildSandboxProxyUrl({ hostOrigin: 'http://h:1' }).split('?')[1]).get('perm'), null);
    assert.equal(permissionsAllowAttribute(['camera', 'usb', 'geolocation']), 'camera; geolocation');
  });
});

describe('fullscreen (F2)', () => {
  it('needs a live widget, then a gesture or the user\'s confirmation', () => {
    assert.equal(fullscreenDecision({ live: false, userActive: true }), 'refuse');
    assert.equal(fullscreenDecision({ live: true, userActive: true }), 'grant');
    assert.equal(fullscreenDecision({ live: true, userActive: false }), 'ask');
  });
});

describe('settings allowlist model', () => {
  it('lists configured servers and stale allowlist ids', async () => {
    const { allowlistRows, toggleAllowlist } = await import('../app_front/features/settings/chatWidgetSecurityModel.js');
    assert.equal(typeof allowlistRows, 'function', 'model module exports allowlistRows');
    assert.equal(typeof toggleAllowlist, 'function', 'model module exports toggleAllowlist');
    assert.deepEqual(allowlistRows([{ id: 'a', name: 'Alpha' }, { id: 'b' }], ['b', 'gone']), [
      { id: 'a', name: 'Alpha', allowed: false, missing: false },
      { id: 'b', name: 'b', allowed: true, missing: false },
      { id: 'gone', name: 'gone', allowed: true, missing: true },
    ]);
    assert.deepEqual(toggleAllowlist(['a'], 'b', true), ['a', 'b']);
    assert.deepEqual(toggleAllowlist(['a', 'b'], 'a', false), ['b']);
  });
});
