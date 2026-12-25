/**
 * HTTP API for MCP server registry, diagnostics, and session bridge.
 */

import { DESKTOP_AGENT_ACTIVE } from '../desktop/agent-lock.js';
import {
  createMcpServer,
  deleteMcpServer,
  duplicateMcpServer,
  getContextStatus,
  getServerTools,
  listMcpServers,
  listContextTools,
  callContextTool,
  refreshMcpServerTools,
  testServer,
  updateMcpServer,
  resolveContextServers,
} from '../mcp/mcp-service.js';
import { McpConfigCorruptError, McpRevisionConflictError, loadMcpDocument } from '../persist/mcp-persist.js';
import { BUILTIN_CRETILI_SERVER_ID, normalizeMcpServers, resolveExternalMcpPolicy, toMcpRuntimeName } from '../mcp/mcp-config.js';
import { labelRequestPerformance } from '../server-health/loop-blocks.js';
import { createBridgeToolLabeler } from '../mcp/bridge-perf-label.js';
import { listBuiltinMcpMutatingToolNames, listBuiltinMcpReadToolNames } from '../mcp/builtin/catalog.js';
import { TOOL_RESULT_MCP_TOOLS } from '../mcp/builtin/tool-result-tools.js';

const BUILTIN_RUNTIME_NAME = toMcpRuntimeName(BUILTIN_CRETILI_SERVER_ID);
import { invalidateServerConnections } from '../mcp/mcp-runtime.js';
import {
  MCP_OAUTH_CALLBACK_PATH,
  clearMcpOAuth,
  completeMcpOAuthFromRedirect,
  findMcpOAuthState,
  finishMcpOAuth,
  startMcpOAuth,
} from '../mcp/mcp-oauth.js';
import { decodeMcpToolName, encodeMcpToolName, findServerByRuntimeName } from '../mcp/mcp-tool-names.js';
import { McpAuthorizationError, resolveAuthorizedMcpContext } from '../mcp/mcp-session.js';
import { markMcpBridgeToolsListed } from '../mcp/mcp-bridge-ready.js';
import { recordMcpUiCapture } from '../mcp/mcp-execution-registry.js';
import { collectBridgeCatalog } from '../mcp/mcp-bridge-catalog.js';
import { msg } from '../messages.js';
import { readMcpAccessLog, summarizeMcpAccess } from '../mcp/mcp-access-log.js';
import { buildMcpAvailabilityMatrix, diagnoseMcpServer, explainMcpChatAvailability, explainMcpServerAvailability } from '../mcp/mcp-availability.js';
import { getMcpServerRuntimeState, readMcpServerLog } from '../mcp/mcp-server-log.js';
import { getMcpBridgeToolsListed } from '../mcp/mcp-bridge-ready.js';
import { listMcpStatuses } from '../mcp/mcp-status.js';
import { buildMcpRuntimeContext } from '../mcp/mcp-session.js';
import { getChatByIdAsync } from '../persist/chats-persist.js';

/**
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {boolean}
 */
function rejectLimitedClients(req, res) {
  if (req.widgetAccess) {
    res.status(403).json({ ok: false, error: msg(req, 'widget.endpointUnavailable') });
    return true;
  }
  if (req.mcpIntegration && !String(req.path || '').startsWith('/api/mcp/bridge')) {
    res.status(403).json({ ok: false, error: msg(req, 'widget.endpointUnavailable') });
    return true;
  }
  return false;
}

function sendMcpError(req, res, err) {
  if (err instanceof McpRevisionConflictError) {
    return res.status(409).json({
      ok: false,
      error: err.message,
      revision: err.currentRevision,
      conflict: true,
    });
  }
  if (err instanceof McpConfigCorruptError) {
    return res.status(500).json({ ok: false, error: err.message, corrupt: true });
  }
  if (err?.code === 'NOT_FOUND') {
    return res.status(404).json({ ok: false, error: err.message });
  }
  if (err?.code === 'MCP_AUTOMATIC_AGENT_DENIED') {
    return res.status(403).json({ ok: false, error: err.message, code: err.code });
  }
  // Self-approval lock of an agent that controls the desktop (lib/desktop/agent-lock.js).
  if (err?.code === DESKTOP_AGENT_ACTIVE) {
    return res.status(423).json({ ok: false, error: err.code, code: err.code, message: err.message, retryAfterMs: err.retryAfterMs || 1000 });
  }
  if (err?.code === 'VALIDATION') {
    return res.status(400).json({ ok: false, error: err.message });
  }
  if (err instanceof McpAuthorizationError) {
    return res.status(403).json({ ok: false, error: err.message });
  }
  return res.status(500).json({ ok: false, error: err?.message || 'MCP request failed' });
}

/**
 * Errors sendMcpError maps to a specific status; anything else from an OAuth provider is a 502.
 *
 * @param {any} err
 * @returns {boolean}
 */
function isKnownMcpError(err) {
  return err?.code === 'NOT_FOUND' || err?.code === 'VALIDATION'
    || err instanceof McpAuthorizationError || err instanceof McpRevisionConflictError;
}

function expectedRevision(req) {
  const body = Number(req.body?.expectedRevision);
  if (Number.isInteger(body)) return body;
  const query = Number(req.query?.expectedRevision);
  if (Number.isInteger(query)) return query;
  return null;
}

function contextFromQuery(req) {
  return {
    harness: String(req.query.harness || '').trim(),
    sessionId: String(req.query.sessionId || '').trim(),
    workspaceId: String(req.query.workspaceId || '').trim(),
    workspaceFile: String(req.query.workspaceFile || '').trim(),
    workspaceFolder: String(req.query.workspaceFolder || '').trim(),
    mode: String(req.query.mode || 'agent').trim(),
  };
}

const bridgeToolLabeler = createBridgeToolLabeler({
  builtinRuntimeName: BUILTIN_RUNTIME_NAME,
  builtinNames: () => [...listBuiltinMcpReadToolNames(), ...listBuiltinMcpMutatingToolNames(), ...TOOL_RESULT_MCP_TOOLS.map((tool) => tool.name)],
});

/**
 * Bounded perf label of a bridge tool name (see lib/mcp/bridge-perf-label.js):
 * a registered builtin tool name, `<runtime>/<tool>` for the first external
 * tools, `ext:other` beyond that cap, `unknown` otherwise.
 *
 * @param {unknown} rawName
 * @returns {string}
 */
export function bridgeToolPerfLabel(rawName) {
  return bridgeToolLabeler.label(rawName);
}

/** @returns {Promise<void>} */
function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function contextFromIntegration(req) {
  return await resolveAuthorizedMcpContext(req.mcpIntegration || {});
}

/**
 * @param {string} id
 * @returns {Record<string, any>}
 */
function findRawServer(id) {
  const server = normalizeMcpServers(loadMcpDocument().servers).find((row) => row.id === String(id || ''));
  if (!server) {
    const err = new Error('MCP server not found');
    /** @type {any} */ (err).code = 'NOT_FOUND';
    throw err;
  }
  return server;
}

/**
 * Access-log filters from the query string (all optional).
 *
 * @param {import('express').Request} req
 */
function accessFilterFromQuery(req) {
  const pick = (key) => String(req.query[key] || '').trim();
  return {
    serverId: pick('serverId'),
    tool: pick('tool'),
    chatId: pick('chatId'),
    workspace: pick('workspace'),
    outcome: pick('outcome'),
    since: pick('since'),
    until: pick('until'),
  };
}

/**
 * Cretli origin as the browser sees it; the OAuth callback URL is built from it.
 *
 * @param {import('express').Request} req
 * @returns {string}
 */
function requestOrigin(req) {
  const origin = String(req.get('origin') || '').trim();
  if (/^https?:\/\/[^/\s]+$/i.test(origin)) return origin;
  return `${req.protocol}://${req.get('host')}`;
}

/**
 * Small page shown in the login window; it tells the Settings panel and closes itself.
 *
 * @param {import('express').Response} res
 * @param {number} status
 * @param {boolean} ok
 * @param {string} message
 */
function sendOAuthResultPage(res, status, ok, message) {
  const text = String(message).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
  const payload = JSON.stringify({ type: 'cretli-mcp-oauth', ok }).replace(/</g, '\\u003c');
  res.status(status).type('html').set('Cache-Control', 'no-store').send(`<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cretli MCP</title></head>
<body style="font-family:system-ui,sans-serif;padding:24px;max-width:520px;margin:auto">
<p>${text}</p>
<script>
try { if (window.opener) window.opener.postMessage(${payload}, window.location.origin); } catch (e) {}
${ok ? 'setTimeout(function () { window.close(); }, 1200);' : ''}
</script>
</body></html>`);
}

/**
 * @param {import('express').Express} app
 */
export function registerMcpRoutes(app) {
  app.get('/api/mcp/servers', (req, res) => {
    if (rejectLimitedClients(req, res)) return;
    try {
      const payload = listMcpServers();
      return res.json({ ok: true, ...payload });
    } catch (err) {
      return sendMcpError(req, res, err);
    }
  });

  app.post('/api/mcp/servers', async (req, res) => {
    if (rejectLimitedClients(req, res)) return;
    try {
      const result = await createMcpServer(req.body || {}, expectedRevision(req));
      return res.status(201).json({ ok: true, ...result });
    } catch (err) {
      return sendMcpError(req, res, err);
    }
  });

  app.patch('/api/mcp/servers/:id', async (req, res) => {
    if (rejectLimitedClients(req, res)) return;
    try {
      const result = await updateMcpServer(req.params.id, req.body || {}, expectedRevision(req));
      return res.json({ ok: true, ...result });
    } catch (err) {
      return sendMcpError(req, res, err);
    }
  });

  app.post('/api/mcp/servers/:id/duplicate', async (req, res) => {
    if (rejectLimitedClients(req, res)) return;
    try {
      const result = await duplicateMcpServer(req.params.id, expectedRevision(req), { name: req.body?.name });
      return res.status(201).json({ ok: true, ...result });
    } catch (err) {
      return sendMcpError(req, res, err);
    }
  });

  app.delete('/api/mcp/servers/:id', async (req, res) => {
    if (rejectLimitedClients(req, res)) return;
    try {
      const result = await deleteMcpServer(req.params.id, expectedRevision(req));
      return res.json({ ok: true, ...result });
    } catch (err) {
      return sendMcpError(req, res, err);
    }
  });

  app.post('/api/mcp/servers/:id/test', async (req, res) => {
    if (rejectLimitedClients(req, res)) return;
    try {
      const result = await testServer(contextFromQuery(req), req.params.id);
      return res.json({ ok: result.ok, tools: result.tools, error: result.error || '' });
    } catch (err) {
      return sendMcpError(req, res, err);
    }
  });

  // Re-reads the tool list of one server for every chat; config and secrets stay as they are.
  app.post('/api/mcp/servers/:id/refresh', async (req, res) => {
    if (rejectLimitedClients(req, res)) return;
    try {
      const result = await refreshMcpServerTools(contextFromQuery(req), req.params.id);
      return res.json({ ok: result.ok, tools: result.tools, changed: result.changed, error: result.error });
    } catch (err) {
      return sendMcpError(req, res, err);
    }
  });

  app.post('/api/mcp/servers/:id/oauth/start', async (req, res) => {
    if (rejectLimitedClients(req, res)) return;
    try {
      const server = findRawServer(req.params.id);
      const result = await startMcpOAuth(server, requestOrigin(req), { manual: req.body?.manual === true });
      if (result.authorized) await invalidateServerConnections(server.id);
      return res.json({ ok: true, ...result });
    } catch (err) {
      if (isKnownMcpError(err)) return sendMcpError(req, res, err);
      return res.status(502).json({ ok: false, error: `OAuth: ${err?.message || err}` });
    }
  });

  // Manual flow: the user pastes the address the browser ended on after the redirect.
  app.post('/api/mcp/servers/:id/oauth/complete', async (req, res) => {
    if (rejectLimitedClients(req, res)) return;
    try {
      const server = findRawServer(req.params.id);
      const result = await completeMcpOAuthFromRedirect(server, String(req.body?.redirectUrl || ''));
      await invalidateServerConnections(server.id);
      return res.json({ ok: true, account: result.account });
    } catch (err) {
      if (isKnownMcpError(err)) return sendMcpError(req, res, err);
      return res.status(502).json({ ok: false, error: `OAuth: ${err?.message || err}` });
    }
  });

  app.post('/api/mcp/servers/:id/oauth/logout', async (req, res) => {
    if (rejectLimitedClients(req, res)) return;
    try {
      const server = findRawServer(req.params.id);
      await clearMcpOAuth(server.id, server);
      await invalidateServerConnections(server.id);
      return res.json({ ok: true });
    } catch (err) {
      return sendMcpError(req, res, err);
    }
  });

  // Browser redirect from the authorization server (same browser, so the Cretli session cookie is present).
  app.get(MCP_OAUTH_CALLBACK_PATH, async (req, res) => {
    if (rejectLimitedClients(req, res)) return;
    const pending = findMcpOAuthState(String(req.query.state || ''));
    if (!pending) return sendOAuthResultPage(res, 400, false, 'Unknown or expired login request. Start the login again.');
    const serverId = pending.serverId;
    if (pending.done) {
      // The same callback loaded again (reload, restored tab): the login already succeeded.
      return sendOAuthResultPage(res, 200, true, `Connected: ${findRawServer(serverId).name}. You can close this window.`);
    }
    if (req.query.error) {
      const reason = String(req.query.error_description || req.query.error);
      return sendOAuthResultPage(res, 400, false, `Authorization was not granted: ${reason}`);
    }
    try {
      const server = findRawServer(serverId);
      await finishMcpOAuth(server, String(req.query.code || ''));
      await invalidateServerConnections(server.id);
      return sendOAuthResultPage(res, 200, true, `Connected: ${server.name}. You can close this window.`);
    } catch (err) {
      return sendOAuthResultPage(res, 502, false, `OAuth: ${err?.message || err}`);
    }
  });

  app.get('/api/mcp/servers/:id/tools', (req, res) => {
    if (rejectLimitedClients(req, res)) return;
    try {
      const catalog = getServerTools(req.params.id);
      return res.json({ ok: true, ...catalog });
    } catch (err) {
      return sendMcpError(req, res, err);
    }
  });

  // Access log of tool calls to external servers (no arguments, no results).
  app.get('/api/mcp/access-log', (req, res) => {
    if (rejectLimitedClients(req, res)) return;
    try {
      const entries = readMcpAccessLog({ ...accessFilterFromQuery(req), limit: Number(req.query.limit) || 50 });
      return res.json({ ok: true, entries });
    } catch (err) {
      return sendMcpError(req, res, err);
    }
  });

  // Counters per server and tool over the retained access history (same filters, no limit).
  app.get('/api/mcp/access-log/summary', (req, res) => {
    if (rejectLimitedClients(req, res)) return;
    try {
      return res.json({ ok: true, ...summarizeMcpAccess(accessFilterFromQuery(req)) });
    } catch (err) {
      return sendMcpError(req, res, err);
    }
  });

  // Ids of the servers one chat can use. A single cheap answer for the whole list: the per-server
  // route below also builds a workspace x harness matrix, too slow to call for every server.
  app.get('/api/mcp/chat-availability', async (req, res) => {
    if (rejectLimitedClients(req, res)) return;
    try {
      const row = await getChatByIdAsync(String(req.query.chatId || '').trim());
      if (!row) {
        const err = new Error('Chat not found');
        /** @type {any} */ (err).code = 'NOT_FOUND';
        throw err;
      }
      const context = buildMcpRuntimeContext({ chat: row });
      const serverIds = normalizeMcpServers(loadMcpDocument().servers)
        .filter((server) => explainMcpServerAvailability(server, context).available)
        .map((server) => server.id);
      return res.json({ ok: true, serverIds });
    } catch (err) {
      return sendMcpError(req, res, err);
    }
  });

  // Where one server applies (workspace x harness) and why not; optionally for one open chat.
  app.get('/api/mcp/servers/:id/availability', async (req, res) => {
    if (rejectLimitedClients(req, res)) return;
    try {
      const server = findRawServer(req.params.id);
      const matrix = buildMcpAvailabilityMatrix(server, { workspace: String(req.query.workspace || '').trim() });
      const chatId = String(req.query.chatId || '').trim();
      let chat = null;
      if (chatId) {
        const row = await getChatByIdAsync(chatId);
        if (!row) {
          const err = new Error('Chat not found');
          /** @type {any} */ (err).code = 'NOT_FOUND';
          throw err;
        }
        const context = buildMcpRuntimeContext({ chat: row });
        chat = explainMcpChatAvailability(server, context, {
          listing: getMcpBridgeToolsListed(chatId),
          statuses: context.sessionId ? listMcpStatuses({ serverId: server.id, sessionId: context.sessionId }) : [],
        });
      }
      return res.json({ ok: true, ...matrix, chat });
    } catch (err) {
      return sendMcpError(req, res, err);
    }
  });

  // Server log (stderr + lifecycle) with the status header and a one-line diagnosis.
  app.get('/api/mcp/servers/:id/logs', (req, res) => {
    if (rejectLimitedClients(req, res)) return;
    try {
      const server = findRawServer(req.params.id);
      const log = readMcpServerLog(server.id, {
        level: String(req.query.level || '').trim(),
        q: String(req.query.q || ''),
        since: String(req.query.since || '').trim(),
        afterSeq: Number(req.query.afterSeq) || 0,
        limit: Number(req.query.limit) || 200,
      });
      const runtime = getMcpServerRuntimeState(server.id);
      const statuses = listMcpStatuses({ serverId: server.id });
      const workspace = String(req.query.workspace || '').trim();
      const workspaceRow = workspace
        ? buildMcpAvailabilityMatrix(server, { workspace }).rows[0] || null
        : null;
      const live = statuses.filter((row) => row.source !== 'diagnostic');
      return res.json({
        ok: true,
        ...log,
        state: {
          ...runtime,
          connections: live.filter((row) => row.connectionState === 'connected').length,
          lastError: runtime.lastError,
        },
        diagnosis: diagnoseMcpServer(server, { statuses: live, runtime, workspaceRow }),
      });
    } catch (err) {
      return sendMcpError(req, res, err);
    }
  });

  app.get('/api/mcp/status', (req, res) => {
    if (rejectLimitedClients(req, res)) return;
    try {
      return res.json({ ok: true, statuses: getContextStatus(contextFromQuery(req)) });
    } catch (err) {
      return sendMcpError(req, res, err);
    }
  });

  app.get('/api/mcp/bridge/tools', async (req, res) => {
    if (!req.mcpIntegration) {
      return res.status(403).json({ ok: false, error: msg(req, 'widget.endpointUnavailable') });
    }
    try {
      const context = await contextFromIntegration(req);
      const servers = resolveContextServers(context);
      const catalog = await collectBridgeCatalog(context, servers, { listTools: listContextTools });
      /** @type {Record<string, any>[]} */
      const tools = [];
      for (const { server, tools: listed } of catalog.rows) {
        for (const tool of listed) {
          tools.push({
            ...tool,
            name: encodeMcpToolName(server.id, tool.name),
            _serverId: server.id,
          });
        }
      }
      markMcpBridgeToolsListed(context.chatId, { toolNames: tools.map((tool) => tool?.name) });
      return res.json({ ok: true, tools, pending: catalog.pending, failedServerIds: catalog.failedServerIds });
    } catch (err) {
      return sendMcpError(req, res, err);
    }
  });

  app.post('/api/mcp/bridge/call', async (req, res) => {
    if (!req.mcpIntegration) {
      return res.status(403).json({ ok: false, error: msg(req, 'widget.endpointUnavailable') });
    }
    // Before the first await: loop blocks and latency of this call are attributed
    // to `POST /api/mcp/bridge/call:<tool>` instead of the shared route.
    labelRequestPerformance(req, bridgeToolPerfLabel(req.body?.name));
    try {
      const context = await contextFromIntegration(req);
      const body = req.body || {};
      const encoded = String(body.name || '').trim();
      const decoded = decodeMcpToolName(encoded.startsWith('mcp__') ? encoded : `mcp__${encoded}`);
      const servers = resolveContextServers(context);
      let server = null;
      let toolName = '';
      if (decoded) {
        server = findServerByRuntimeName(servers, decoded.runtimeName);
        toolName = decoded.toolName;
      }
      if (!server) {
        const sep = encoded.indexOf('__');
        if (sep > 0) {
          server = findServerByRuntimeName(servers, encoded.slice(0, sep));
          toolName = encoded.slice(sep + 2);
        }
      }
      if (!server || !toolName) {
        const requestedServerId = decoded ? findServerByRuntimeName(listMcpServers().servers, decoded.runtimeName)?.id : '';
        if (requestedServerId && (context.automaticMcpPolicy === 'allowlist' || resolveExternalMcpPolicy(context) === 'allowlist')) {
          const error = new Error('MCP server is not available to automatic agents. Enable “For automatic agents” for this server in Settings → MCP.');
          /** @type {any} */ (error).code = 'MCP_AUTOMATIC_AGENT_DENIED';
          return sendMcpError(req, res, error);
        }
        return res.status(400).json({ ok: false, error: 'Unknown MCP tool' });
      }
      const abortController = new AbortController();
      // The client may drop the connection at any time, also after the whole POST body was read (when
      // `req` already emitted its own `close`). The response `close` before the response finished, or an
      // already destroyed socket, is the reliable signal; the tool call is cancelled once.
      const onClientGone = () => {
        if (!res.writableFinished && !abortController.signal.aborted) abortController.abort();
      };
      req.on('aborted', onClientGone);
      res.on('close', onClientGone);
      if (res.destroyed || res.socket?.destroyed) onClientGone();
      try {
        const result = await callContextTool(
          context,
          server.id,
          toolName,
          body.arguments || {},
          abortController.signal,
        );
        // Give the loop a turn between the tool and serializing its (possibly large) result.
        await yieldToEventLoop();
        if (res.headersSent || res.writableEnded) return undefined;
        // The View the call resolved is kept server-side for the harness' own tool event
        // (lib/agent-harness/bridge-ui-resolver.ts); the harness reply never carries it.
        recordMcpUiCapture({ chatId: context.chatId, serverId: server.id, toolName, args: body.arguments || {}, ui: result.ui });
        if (result.raw && typeof result.raw === 'object') {
          return res.json({
            ok: result.ok !== false,
            ...result.raw,
            output: result.output,
            error: result.error || '',
            denied: result.denied === true,
            // Set after `...result.raw` so an external MCP server cannot spoof it.
            compressed: result.compression?.compressed === true,
          });
        }
        const { compression, ui: _ui, ...rest } = result;
        return res.json({ ok: result.ok !== false, ...rest, compressed: compression?.compressed === true });
      } finally {
        req.off('aborted', onClientGone);
        res.off('close', onClientGone);
      }
    } catch (err) {
      return sendMcpError(req, res, err);
    }
  });
}
