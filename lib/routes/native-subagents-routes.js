/**
 * Read-only native subagent API. Every route authorizes through the parent
 * chat (and the optional workspace scope); a foreign or missing parent looks
 * identical to "not found". There is no write, import or control route: ingest
 * comes from harness adapters inside the server, and the client never supplies
 * a path, session id or config home.
 */
import { getNativeSubagentService } from '../native-subagents/index.js';

const ALLOWED_QUERY = new Set(['after', 'before', 'limit', 'workspaceId', 'workspaceFolder']);
const STATUS_BY_CODE = { parent_not_found: 404, subagent_not_found: 404, invalid_request: 400, unsupported_parameter: 400, native_subagents_readonly: 409 };

/** @param {import('express').Express} app @param {{ dataDir: string, service?: any }} deps */
export function registerNativeSubagentsRoutes(app, deps) {
  const service = () => deps.service || getNativeSubagentService({ dataDir: deps.dataDir });
  const route = (handler, allowed = ALLOWED_QUERY) => async (req, res) => {
    // Widget and MCP integrations do not get the transcript view.
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, code: 'session-required' });
    res.set?.('Cache-Control', 'no-store');
    try {
      for (const key of Object.keys(req.query || {})) {
        if (!allowed.has(key)) throw Object.assign(new Error('Unsupported query parameter'), { code: 'unsupported_parameter' });
      }
      const scope = {
        ...(typeof req.query?.workspaceId === 'string' && req.query.workspaceId ? { workspaceId: req.query.workspaceId } : {}),
        ...(typeof req.query?.workspaceFolder === 'string' && req.query.workspaceFolder ? { workspaceFolder: req.query.workspaceFolder } : {}),
      };
      return res.json({ ok: true, ...await handler(req, scope) });
    } catch (error) {
      const code = String(error?.code || 'native_subagents_failed');
      return res.status(STATUS_BY_CODE[code] || 500).json({ ok: false, code });
    }
  };
  app.get('/api/native-subagents/discovery', route((req, scope) => service().discover(
    typeof req.query.parents === 'string' ? req.query.parents.split(',') : null, scope,
  ), new Set(['parents', 'workspaceId', 'workspaceFolder'])));
  const int = (value) => {
    if (value === undefined) return undefined;
    if (!/^\d{1,9}$/.test(String(value))) throw Object.assign(new Error('Invalid integer'), { code: 'invalid_request' });
    return Number(value);
  };
  app.get('/api/chats/:parentId/native-subagents', route((req, scope) => service().list(req.params.parentId, scope)));
  app.get('/api/chats/:parentId/native-subagents/:subagentId', route(async (req, scope) => ({ subagent: await service().get(req.params.parentId, req.params.subagentId, scope) })));
  app.get('/api/chats/:parentId/native-subagents/:subagentId/messages', route((req, scope) => service().readPage(req.params.parentId, req.params.subagentId, {
    after: int(req.query.after), before: int(req.query.before), limit: int(req.query.limit),
  }, scope)));
}
