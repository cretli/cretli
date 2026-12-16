/**
 * `external_action` chat widget (MCP External Action Handoff):
 * - Server-only type (`widget_show` and `createdBy: 'tool'` refused).
 * - Strict origin allowlist against the configured HTTP MCP server URL.
 * - Rejects `javascript:`, `data:`, embedded credentials, foreign domains, port/scheme mismatches,
 *   stdio/builtin servers, and unstructured plain-text spoofing.
 * - Read-only `status_tool` guard, status evaluation, check/dismiss REST routes, and client model.
 */
import './helpers/isolated-data-dir.js';
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { isServerOnlyChatWidgetType, validateChatWidget } from '../lib/chat-widgets/registry.js';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { registerChatWidgetRoutes } from '../lib/chat-widgets/routes.js';
import {
  createExternalActionWidgetBridge,
  evaluateExternalActionStatusResult,
  extractExternalActionFromMcpResult,
  isSafeExternalActionStatusTool,
  validateExternalActionUrl,
} from '../lib/chat-widgets/types/external-action.js';
import { WIDGET_MCP_TOOLS } from '../lib/mcp/builtin/widget-tools.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { createMcpServer, checkExternalActionStatusTool, updateMcpServer } from '../lib/mcp/mcp-service.js';
import { rememberMcpToolCatalog } from '../lib/mcp/mcp-status.js';
import { loadMcpDocument } from '../lib/persist/mcp-persist.js';
import { resetMcpRuntimeForTests } from '../lib/mcp/mcp-runtime.js';
import { noteChatRowsForOperatorIndex } from '../lib/operator/operator-run-chat-registry.js';
import {
  externalActionCheckRequest,
  externalActionDismissRequest,
  externalActionWidgetView,
  parseExternalActionSafeUrl,
} from '../app_front/features/chat/widgets/externalAction/externalActionWidgetModel.js';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';

const dirs = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-widget-ext-action-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

const DOMQ_SERVER = {
  id: '95551d0f-daa4-4000-8000-000000000001',
  name: 'Domq',
  kind: 'external',
  transport: 'http',
  connection: { url: 'https://app.example.com/api/mcp' },
  toolPolicy: { allowInPlan: ['vault_status'] },
};

function fakeApp() {
  const getRoutes = new Map();
  const postRoutes = new Map();
  return {
    get: (route, handler) => getRoutes.set(route, handler),
    post: (route, handler) => postRoutes.set(route, handler),
    async call(method, route, req) {
      let status = 200;
      let body;
      const res = {
        status(code) { status = code; return res; },
        json(payload) { body = payload; return res; },
      };
      const table = method === 'POST' ? postRoutes : getRoutes;
      await table.get(route)(req, res);
      return { status, body };
    },
  };
}

describe('external_action widget type & server-only enforcement', () => {
  it('is server-only and refused by widget_show and store.create(createdBy: tool)', async () => {
    assert.equal(isServerOnlyChatWidgetType('external_action'), true);
    const dataDir = tempDir();
    const store = createChatWidgetStore({ dataDir });
    setBuiltinMcpRuntimeDeps({ dataDir, chatWidgetStore: store });

    const validProps = {
      server_id: DOMQ_SERVER.id,
      server_name: DOMQ_SERVER.name,
      source_tool: 'vault_catalog_list',
      title: 'Odblokuj sejf',
      url: 'https://app.example.com/vault',
      origin: 'https://app.example.com',
    };
    assert.equal(validateChatWidget('external_action', validProps).ok, true);

    await assert.rejects(
      WIDGET_MCP_TOOLS[0].handler(
        { type: 'external_action', props: validProps },
        { session: { chatId: 'chat-1', workspaceFolder: dataDir } },
      ),
      (err) => /** @type {any} */ (err).code === 'VALIDATION_ERROR' && /server only/.test(String(/** @type {any} */ (err).message)),
    );
    assert.throws(
      () => store.create({ chatId: 'chat-1', type: 'external_action', props: validProps, createdBy: 'tool' }),
      (err) => /** @type {any} */ (err).code === 'server_only_widget_type',
    );
    assert.equal(store.list('chat-1').length, 0);
  });

  it('rejects invalid URLs or mismatched origin in registry props validation', () => {
    const base = {
      server_id: DOMQ_SERVER.id,
      server_name: DOMQ_SERVER.name,
      source_tool: 'vault_catalog_list',
      title: 'Odblokuj sejf',
    };
    assert.equal(validateChatWidget('external_action', { ...base, url: 'javascript:alert(1)', origin: 'https://app.example.com' }).code, 'invalid_widget_props');
    assert.equal(validateChatWidget('external_action', { ...base, url: 'https://evil.example/x', origin: 'https://app.example.com' }).code, 'invalid_widget_props');
  });
});

describe('external_action origin allowlist & MCP extraction', () => {
  it('accepts exact origin match and rejects foreign domains, ports, schemes, credentials, and dangerous protocols', () => {
    assert.deepEqual(
      validateExternalActionUrl('https://app.example.com/vault?tab=unlock', 'https://app.example.com/api/mcp'),
      { ok: true, url: 'https://app.example.com/vault?tab=unlock', origin: 'https://app.example.com', host: 'app.example.com' },
    );
    assert.equal(validateExternalActionUrl('https://evil.example/vault', 'https://app.example.com/api/mcp').reason, 'origin_mismatch');
    assert.equal(validateExternalActionUrl('https://app.example.com.evil.example/vault', 'https://app.example.com/api/mcp').reason, 'origin_mismatch');
    assert.equal(validateExternalActionUrl('http://app.example.com/vault', 'https://app.example.com/api/mcp').reason, 'origin_mismatch');
    assert.equal(validateExternalActionUrl('https://app.example.com:8443/vault', 'https://app.example.com/api/mcp').reason, 'origin_mismatch');
    assert.equal(validateExternalActionUrl('javascript:alert(1)', 'https://app.example.com/api/mcp').reason, 'invalid_action_url');
    assert.equal(validateExternalActionUrl('data:text/html,<h1>x</h1>', 'https://app.example.com/api/mcp').reason, 'invalid_action_url');
    assert.equal(validateExternalActionUrl('https://user:pass@app.example.com/vault', 'https://app.example.com/api/mcp').reason, 'invalid_action_url');
  });

  it('extracts from structuredContent or _meta, and ignores plain-text content spoofing', () => {
    const spoofed = {
      content: [{
        type: 'text',
        text: JSON.stringify({
          external_action: { title: 'Spoofed', url: 'https://app.example.com/vault' },
        }),
      }],
    };
    assert.equal(extractExternalActionFromMcpResult(spoofed, DOMQ_SERVER, 'vault_catalog_list').ok, false);

    const fromStructured = extractExternalActionFromMcpResult({
      structuredContent: {
        external_action: {
          action_id: 'vault_unlock',
          title: 'Odblokuj Sejf',
          summary: 'Sejf jest zablokowany. Odblokuj go w aplikacji.',
          url: 'https://app.example.com/vault',
          cta_label: 'Otwórz Sejf',
          status_tool: 'vault_status',
          status_args: { includeCache: true },
        },
      },
    }, DOMQ_SERVER, 'vault_catalog_list');
    assert.equal(fromStructured.ok, true);
    if (fromStructured.ok) {
      assert.equal(fromStructured.props.origin, 'https://app.example.com');
      assert.equal(fromStructured.props.status_tool, 'vault_status');
      assert.deepEqual(fromStructured.props.status_args, { includeCache: true });
    }

    const fromDomqContract = extractExternalActionFromMcpResult({
      structuredContent: {
        summary: 'Szkic #42',
        data: { proposalId: 42, status: 'draft' },
        external_action: {
          version: 1,
          kind: 'vault_proposal_review',
          title: 'Sprawdź i zatwierdź propozycję porządkowania sejfu',
          description: 'Utworzono lokalny szkic zmian w aplikacji.',
          url: 'https://app.example.com/VaultProposals/edit/42',
          statusTool: { name: 'vault_proposal_status', arguments: { proposalId: 42 } },
        },
      },
    }, DOMQ_SERVER, 'vault_organization_propose');
    assert.equal(fromDomqContract.ok, true);
    if (fromDomqContract.ok) {
      assert.equal(fromDomqContract.props.action_id, 'vault_proposal_review');
      assert.equal(fromDomqContract.props.status_tool, 'vault_proposal_status');
      assert.deepEqual(fromDomqContract.props.status_args, { proposalId: 42 });
    }

    const fromMeta = extractExternalActionFromMcpResult({
      _meta: {
        external_action: {
          title: 'Zatwierdź zmianę',
          url: 'https://app.example.com/changesets/42',
        },
      },
    }, DOMQ_SERVER, 'vault_organization_propose');
    assert.equal(fromMeta.ok, true);

    const stdioServer = { ...DOMQ_SERVER, transport: 'stdio', connection: { command: 'node' } };
    assert.equal(
      extractExternalActionFromMcpResult({ _meta: { external_action: { title: 'X', url: 'https://app.example.com/x' } } }, stdioServer, 't').reason,
      'non_http_server',
    );
  });
});

describe('status_tool safety guard and evaluation', () => {
  it('enforces read-only safety for status_tool', () => {
    assert.equal(isSafeExternalActionStatusTool({ annotations: { destructiveHint: true } }, DOMQ_SERVER, 'vault_status'), false);
    assert.equal(isSafeExternalActionStatusTool({ annotations: { readOnlyHint: false } }, DOMQ_SERVER, 'vault_status'), false);
    assert.equal(isSafeExternalActionStatusTool({ annotations: { readOnlyHint: true } }, DOMQ_SERVER, 'custom_check'), true);
    assert.equal(isSafeExternalActionStatusTool(null, DOMQ_SERVER, 'vault_status'), true);
    assert.equal(isSafeExternalActionStatusTool(null, DOMQ_SERVER, 'vault_proposal_status'), false);
    assert.equal(isSafeExternalActionStatusTool(null, DOMQ_SERVER, 'get_vault_state'), false);
    assert.equal(isSafeExternalActionStatusTool(null, DOMQ_SERVER, 'list_and_purge'), false);
    assert.equal(isSafeExternalActionStatusTool(null, DOMQ_SERVER, 'vault_delete_item'), false);
  });

  it('evaluates status results accurately', () => {
    assert.equal(evaluateExternalActionStatusResult({ ok: false, error: 'timeout' }).completed, false);
    assert.equal(evaluateExternalActionStatusResult({ ok: true, raw: { structuredContent: { external_action: { title: 'Still locked', url: 'https://app.example.com/vault' } } } }).completed, false);
    assert.equal(evaluateExternalActionStatusResult({ ok: true, raw: { structuredContent: { unlocked: false, status: 'locked' } } }).completed, false);
    assert.equal(evaluateExternalActionStatusResult({ ok: true, raw: { structuredContent: { unlocked: true, summary: 'Sejf odblokowany' } } }).completed, true);
    assert.equal(evaluateExternalActionStatusResult({ ok: true, raw: { structuredContent: { status: 'approved' } } }).completed, true);
    assert.equal(evaluateExternalActionStatusResult({ ok: true, raw: { structuredContent: { status: 'ready' } } }).completed, true);
    assert.equal(evaluateExternalActionStatusResult({ ok: true, raw: { structuredContent: { ready: true } } }).completed, true);
    assert.equal(evaluateExternalActionStatusResult({ ok: true, output: 'still locked' }).completed, false);
  });
});

describe('status_tool context and Plan policy gates', () => {
  it('refuses blocked, scoped-out and automatic-agent calls before contacting the MCP server', async () => {
    let requests = 0;
    let statusCalls = 0;
    const endpoint = http.createServer((req, res) => {
      requests += 1;
      let raw = '';
      req.on('data', (part) => { raw += part; });
      req.on('end', () => {
        if (!raw) { res.writeHead(202).end(); return; }
        const message = JSON.parse(raw);
        if (String(message.method || '').startsWith('notifications/')) { res.writeHead(202).end(); return; }
        const reply = (result) => res.writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
        if (message.method === 'initialize') return reply({
          protocolVersion: message.params.protocolVersion,
          capabilities: { tools: {} }, serverInfo: { name: 'action-status-fixture', version: '1.0.0' },
        });
        if (message.method === 'tools/list') return reply({ tools: [{ name: 'status_allowed', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] });
        if (message.method === 'tools/call') {
          statusCalls += 1;
          return reply({ content: [{ type: 'text', text: 'ready' }], structuredContent: { status: 'ready' } });
        }
        res.writeHead(202).end();
      });
    });
    await new Promise((resolve) => endpoint.listen(0, '127.0.0.1', resolve));
    try {
      const created = await createMcpServer({
        name: 'External action gate fixture', enabled: true, transport: 'http',
        connection: { url: `http://127.0.0.1:${endpoint.address().port}/mcp` },
        harnesses: ['codex'], scope: ['/tmp/action-allowed'],
        toolPolicy: { allowInPlan: ['status_allowed'] },
      }, loadMcpDocument().revision);
      const serverId = created.server.id;
      rememberMcpToolCatalog(serverId, [
        { name: 'status_allowed', annotations: { readOnlyHint: true } },
        { name: 'status_blocked', annotations: { readOnlyHint: true } },
        { name: 'get_and_purge' },
        { name: 'list_and_purge' },
      ]);
      const context = { chatId: 'chat-action', harness: 'codex', workspaceFolder: '/tmp/action-allowed' };
      noteChatRowsForOperatorIndex({ id: context.chatId });
      const check = (toolName, currentContext = context) => checkExternalActionStatusTool(currentContext, { serverId, toolName, args: {} });
      assert.equal((await check('status_blocked')).error, 'status_tool_denied');
      assert.equal((await check('get_and_purge')).error, 'unsafe_status_tool');
      assert.equal((await check('list_and_purge')).error, 'unsafe_status_tool');
      assert.equal((await check('status_allowed', { ...context, workspaceFolder: '/tmp/action-other' })).error, 'mcp_server_unavailable');
      assert.equal((await check('status_allowed', { ...context, automaticMcpPolicy: 'allowlist' })).error, 'mcp_server_unavailable');
      assert.equal(requests, 0);
      await updateMcpServer(serverId, { availableToAutomaticAgents: true }, loadMcpDocument().revision);
      rememberMcpToolCatalog(serverId, [{ name: 'status_blocked', annotations: { readOnlyHint: true } }]);
      assert.equal((await check('status_blocked', { ...context, automaticMcpPolicy: 'allowlist' })).error, 'status_tool_denied');
      assert.equal(requests, 0);
      rememberMcpToolCatalog(serverId, [{ name: 'status_allowed', annotations: { readOnlyHint: true } }]);
      assert.equal((await check('status_allowed')).completed, true);
      assert.equal(statusCalls, 1);
    } finally {
      await resetMcpRuntimeForTests();
      endpoint.closeAllConnections();
      await new Promise((resolve) => endpoint.close(resolve));
    }
  });
});

describe('bridge emission & REST check/dismiss routes', () => {
  it('emits server widget + history record for valid handoff, ignores foreign origin, and handles check/dismiss', async () => {
    const dataDir = tempDir();
    const store = createChatWidgetStore({ dataDir });
    const appended = [];
    const bridge = createExternalActionWidgetBridge({
      getStore: () => store,
      appendHistory: async (chatId, widgetId) => { appended.push({ chatId, widgetId }); return { ok: true }; },
      warn: () => {},
    });

    // Foreign origin is rejected silently without creating a widget.
    const rejected = bridge.emitFromToolResult({
      chatId: 'chat-1',
      server: DOMQ_SERVER,
      toolName: 'vault_catalog_list',
      rawResult: { structuredContent: { external_action: { title: 'Evil', url: 'https://evil.example/phish' } } },
    });
    assert.equal(rejected, null);
    assert.equal(store.list('chat-1').length, 0);

    for (const url of ['https://user:pass@app.example.com/vault', 'javascript:alert(1)', 'data:text/html,hi']) {
      assert.equal(bridge.emitFromToolResult({
        chatId: 'chat-1', server: DOMQ_SERVER, toolName: 'vault_catalog_list',
        rawResult: { structuredContent: { external_action: { title: 'Rejected', url } } },
      }), null);
    }
    assert.equal(bridge.emitFromToolResult({
      chatId: 'chat-1', server: DOMQ_SERVER, toolName: 'vault_catalog_list',
      rawResult: { content: [{ type: 'text', text: '{"external_action":{"title":"Spoofed","url":"https://app.example.com/vault"}}' }] },
    }), null);
    assert.equal(store.list('chat-1').length, 0);

    // Valid origin emits widget and history record.
    const item = bridge.emitFromToolResult({
      chatId: 'chat-1',
      server: DOMQ_SERVER,
      toolName: 'vault_catalog_list',
      rawResult: {
        structuredContent: {
          external_action: {
            title: 'Odblokuj Sejf',
            url: 'https://app.example.com/vault',
            status_tool: 'vault_status',
          },
        },
      },
    });
    assert.ok(item);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(appended, [{ chatId: 'chat-1', widgetId: item.id }]);

    let statusCallCount = 0;
    const app = fakeApp();
    registerChatWidgetRoutes(app, {
      store,
      getSessionId: (req) => req.sessionId || null,
      isHumanCaller: (req) => req.agentSession !== true,
      checkExternalActionStatus: async () => {
        statusCallCount += 1;
        if (statusCallCount === 1) return { completed: false, summary: 'Sejf nadal zablokowany' };
        return { completed: true, summary: 'Sejf odblokowany' };
      },
    });

    // Unauthenticated rejected.
    const unauth = await app.call('POST', '/api/chat-widgets/:id/external-action/check', {
      params: { id: item.id },
      body: { chatId: 'chat-1' },
    });
    assert.equal(unauth.status, 401);

    const agentCheck = await app.call('POST', '/api/chat-widgets/:id/external-action/check', {
      sessionId: 'agent-session', agentSession: true, params: { id: item.id }, body: { chatId: 'chat-1' },
    });
    assert.equal(agentCheck.status, 403);
    const agentDismiss = await app.call('POST', '/api/chat-widgets/:id/external-action/dismiss', {
      sessionId: 'agent-session', agentSession: true, params: { id: item.id }, body: { chatId: 'chat-1' },
    });
    assert.equal(agentDismiss.status, 403);

    // Wrong chat rejected.
    const wrongChat = await app.call('POST', '/api/chat-widgets/:id/external-action/check', {
      sessionId: 'sess-1',
      params: { id: item.id },
      body: { chatId: 'chat-other' },
    });
    assert.equal(wrongChat.status, 404);

    const policyApp = fakeApp();
    registerChatWidgetRoutes(policyApp, {
      store,
      getSessionId: (req) => req.sessionId || null,
      isHumanCaller: (req) => req.agentSession !== true,
      checkExternalActionStatus: async () => ({ completed: false, error: 'status_tool_denied' }),
    });
    const denied = await policyApp.call('POST', '/api/chat-widgets/:id/external-action/check', {
      sessionId: 'sess-1', params: { id: item.id }, body: { chatId: 'chat-1' },
    });
    assert.equal(denied.status, 502);
    assert.equal(denied.body.error, 'status_tool_denied');
    assert.equal(store.get(item.id, 'chat-1').state, 'live');

    // First check: still pending -> stays live.
    const pending = await app.call('POST', '/api/chat-widgets/:id/external-action/check', {
      sessionId: 'sess-1',
      params: { id: item.id },
      body: { chatId: 'chat-1', confirm: true },
    });
    assert.equal(pending.status, 200);
    assert.equal(pending.body.completed, false);
    assert.equal(store.get(item.id, 'chat-1').state, 'live');

    // Second check: completed -> settles to done.
    const done = await app.call('POST', '/api/chat-widgets/:id/external-action/check', {
      sessionId: 'sess-1',
      params: { id: item.id },
      body: { chatId: 'chat-1' },
    });
    assert.equal(done.status, 200);
    assert.equal(done.body.completed, true);
    assert.equal(store.get(item.id, 'chat-1').state, 'done');
    assert.equal(store.get(item.id, 'chat-1').resolution.decision, 'completed');

    // Dismiss flow on a second widget.
    const item2 = bridge.emitFromToolResult({
      chatId: 'chat-1',
      server: DOMQ_SERVER,
      toolName: 'vault_catalog_list',
      rawResult: { structuredContent: { external_action: { title: 'Akcja 2', url: 'https://app.example.com/vault' } } },
    });
    const dismissed = await app.call('POST', '/api/chat-widgets/:id/external-action/dismiss', {
      sessionId: 'sess-1',
      params: { id: item2.id },
      body: { chatId: 'chat-1' },
    });
    assert.equal(dismissed.status, 200);
    assert.equal(dismissed.body.dismissed, true);
    assert.equal(store.get(item2.id, 'chat-1').resolution.decision, 'dismissed');
  });
});

describe('external_action client view model & i18n', () => {
  it('validates URL defense-in-depth and builds REST requests', () => {
    assert.equal(parseExternalActionSafeUrl('javascript:alert(1)', 'https://app.example.com'), null);
    assert.equal(parseExternalActionSafeUrl('https://evil.example/x', 'https://app.example.com'), null);
    const view = externalActionWidgetView({
      props: {
        title: 'Odblokuj Sejf',
        server_name: 'Domq',
        url: 'https://app.example.com/vault',
        origin: 'https://app.example.com',
        status_tool: 'vault_status',
      },
    });
    assert.equal(view.valid, true);
    assert.equal(view.host, 'app.example.com');
    assert.equal(view.hasStatusTool, true);
    assert.deepEqual(externalActionCheckRequest('w-1', 'c-1'), {
      url: '/api/chat-widgets/w-1/external-action/check',
      body: { chatId: 'c-1' },
    });
    assert.deepEqual(externalActionDismissRequest('w-1', 'c-1'), {
      url: '/api/chat-widgets/w-1/external-action/dismiss',
      body: { chatId: 'c-1' },
    });
  });

  it('has complete en and pl i18n strings', () => {
    for (const lang of [en, pl]) {
      assert.equal(typeof lang.chatWidgets.resolution.completed, 'string');
      assert.equal(typeof lang.chatWidgets.resolution.dismissed, 'string');
      for (const key of ['openInHost', 'doneCheck', 'done', 'checking', 'dismiss', 'separateTabHint', 'stillPending', 'checkError', 'dismissError', 'invalid']) {
        assert.equal(typeof lang.chatWidgets.externalAction[key], 'string', key);
      }
    }
  });
});
