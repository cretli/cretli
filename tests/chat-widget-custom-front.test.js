/**
 * Front helpers of custom widgets and app embeds (DOM-free): the `tools/call` request with the
 * widget session token, the mapping of server refusals to JSON-RPC errors for the frame (consent
 * required, rate limit, not allowed) and the Settings row model.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { WIDGET_TOOL_CONSENT_REQUIRED, callWidgetTool, widgetToolRefusal } from '../app_front/features/chat/widgets/custom/widgetToolCall.js';
import { MCP_APP_ERRORS } from '../app_front/features/chat/widgets/sandbox/mcpAppBridge.js';
import { MCP_APP_SECURITY_ERRORS } from '../app_front/features/chat/widgets/sandbox/mcpAppSecurity.js';
import { customWidgetRowView } from '../app_front/features/settings/customChatWidgetsModel.js';

/** @param {number} status @param {unknown} body */
const reply = (status, body) => async () => ({ ok: status >= 200 && status < 300, status, json: async () => body });

describe('widget tools/call from the host', () => {
  it('sends the token and the arguments, returns the tool result', async () => {
    /** @type {any[]} */
    const sent = [];
    const result = await callWidgetTool({
      fetchFn: async (url, init) => { sent.push({ url, init }); return reply(200, { ok: true, result: { content: [{ type: 'text', text: 'ok' }] } })(); },
      widgetId: 'w/1', chatId: 'chat-1', token: 'tok', name: 'todo_list', args: { status: 'ready' },
    });
    assert.deepEqual(result, { content: [{ type: 'text', text: 'ok' }] });
    assert.equal(sent[0].url, '/api/chat-widgets/w%2F1/tools-call');
    assert.equal(sent[0].init.headers['X-Cretli-Widget-Token'], 'tok');
    assert.deepEqual(JSON.parse(sent[0].init.body), { chatId: 'chat-1', name: 'todo_list', arguments: { status: 'ready' } });
  });

  it('maps refusals: consent required, rate limit, not permitted, server error', async () => {
    assert.equal(widgetToolRefusal(403, { code: 'consent_required' }).code, WIDGET_TOOL_CONSENT_REQUIRED);
    assert.equal(widgetToolRefusal(403, { code: 'consent_required' }).notice?.key, 'chatWidgets.custom.toolConsentRequired');
    assert.equal(widgetToolRefusal(429, { code: 'tool_call_rate_limited', retryAfterMs: 2500, limit: 30 }).code, MCP_APP_SECURITY_ERRORS.RATE_LIMITED);
    assert.equal(widgetToolRefusal(403, { code: 'tool_not_permitted' }).code, MCP_APP_ERRORS.NOT_ALLOWED);
    assert.equal(widgetToolRefusal(403, { code: 'tool_mutating_forbidden' }).code, MCP_APP_ERRORS.NOT_ALLOWED);
    assert.equal(widgetToolRefusal(502, { code: 'tool_call_failed' }).code, MCP_APP_ERRORS.INTERNAL);
    /** @type {any[]} */
    const notices = [];
    await assert.rejects(
      callWidgetTool({ fetchFn: reply(403, { ok: false, code: 'consent_required', consentId: 'wt-1' }), widgetId: 'w', chatId: 'c', token: 't', name: 'todo_list', args: {}, onNotice: (n) => notices.push(n) }),
      (error) => /** @type {any} */ (error).code === WIDGET_TOOL_CONSENT_REQUIRED,
    );
    assert.equal(notices[0].key, 'chatWidgets.custom.toolConsentRequired');
  });
});

describe('custom widgets settings rows', () => {
  it('derives the state from validity, the enabled flag and the consent of this version', () => {
    const base = { type: 'custom:a', id: 'a', title: 'A', scope: 'workspace', valid: true, enabled: true, tools: ['todo_list'], files: [{ path: 'index.html', bytes: 10 }], hash: 'h', errors: [], csp: { connectDomains: ['https://api.example.com'] } };
    assert.equal(customWidgetRowView(base).state, 'pending');
    assert.equal(customWidgetRowView({ ...base, consent: { id: 'c1', decision: 'allow', current: true } }).state, 'approved');
    assert.equal(customWidgetRowView({ ...base, consent: { id: 'c1', decision: 'allow', current: false } }).state, 'changed');
    assert.equal(customWidgetRowView({ ...base, consent: { id: 'c1', decision: 'deny', current: true } }).state, 'denied');
    assert.equal(customWidgetRowView({ ...base, enabled: false }).state, 'disabled');
    const invalid = customWidgetRowView({ ...base, valid: false, errors: [{ code: 'symlink_not_allowed', path: 'x.js' }] });
    assert.equal(invalid.state, 'invalid');
    assert.deepEqual(invalid.errors, ['symlink_not_allowed (x.js)']);
    assert.deepEqual(customWidgetRowView(base).domains, ['https://api.example.com']);
  });
});
