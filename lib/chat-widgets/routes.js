import { getConsentWidgetBridge } from './types/consent.js';
import { getWidgetExplainService } from './widget-explain.js';
import { decisionWidgetState } from './types/decision.js';
import { deliverTodoWidgetAction } from './todo-action-message.js';
import { normalizeTodoWidgetActionPayload } from './todo-action-record.js';

/** How long a client idempotency key of a todo widget action is remembered. */
const TODO_ACTION_KEY_TTL_MS = 10 * 60 * 1000;
const TODO_ACTION_KEY_MAX = 500;
const ACTION_WIDGET_TYPES = new Set(['consent', 'secret_request', 'external_action', 'browser_handoff']);

// A model may drop a short run of hex digits when quoting a tool result.
// Keep recovery on the human read path. Action endpoints always require the exact ID.
function recoverLocalCard(store, chatId, id) {
  if (id.length < 32 || id.length >= 36 || !/^[a-f0-9-]+$/i.test(id)) return null;
  const marker = id.toLowerCase();
  const matches = store.list(chatId).filter((row) => {
    if (row.chatId !== chatId || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(row.id)) return false;
    for (let i = 0; i <= marker.length; i++) {
      if (row.id.startsWith(marker.slice(0, i)) && row.id.endsWith(marker.slice(i))) return true;
    }
    return false;
  });
  const card = matches.length === 1 ? matches[0] : null;
  return card && ['decision', 'todo'].includes(card.type) ? card : null;
}

function sendError(res, status, code) {
  return res.status(status).json({ error: 'Chat widget request failed', code });
}

/** @param {any} req */
function widgetScope(req) {
  return {
    chatId: String(req.query?.chatId || '').trim(),
    workspaceId: String(req.query?.workspaceId || '').trim(),
    workspaceFile: String(req.query?.workspaceFile || '').trim(),
    workspaceFolder: String(req.query?.workspaceFolder || '').trim(),
    crossWorkspace: String(req.query?.crossWorkspace || '').trim(),
  };
}

/** @param {any} req */
function isRestrictedCaller(req) {
  return Boolean(req?.mcpIntegration || req?.widgetAccess);
}

/**
 * @param {any} app Express application.
 * @param {{
 *   store?: any,
 *   getSessionId?: (req: any) => unknown,
 *   syncItem?: (item: Record<string, any>, req?: any) => Promise<Record<string, any>> | Record<string, any>,
 *   consent?: { enrich: (item: Record<string, any>, store?: any) => Record<string, any> } | null,
 *   resolveTodoRefs?: (input: Record<string, any>) => Promise<Record<string, any>>,
 *   resolveDecisionRef?: (input: Record<string, any>) => Promise<Record<string, any>>,
 *   appendTodoAction?: typeof deliverTodoWidgetAction,
 *   chatExists?: (chatId: string) => Promise<boolean> | boolean,
 *   now?: () => number,
 *   isHumanCaller?: (req: any) => boolean,
 *   checkExternalActionStatus?: (item: Record<string, any>, req: any) => Promise<{ completed: boolean, summary?: string, error?: string }>,
 * }} [deps] `syncItem` lets a type settle its instance state on read (e.g. a resolved decision
 *   card moves its `decision` widget to `done`); it also gets the request so per-caller data (the
 *   `secret_request` token) is added only for the right caller; a failing sync returns the stored item.
 *   `consent` adds the pending prompt's presentation data to a live `consent` instance (only for a
 *   prompt of the same chat); defaults to the process-wide consent widget bridge.
 */
export function registerChatWidgetRoutes(app, {
  store,
  getSessionId,
  syncItem,
  consent = getConsentWidgetBridge(),
  widgetExplainService,
  resolveTodoRefs,
  resolveDecisionRef,
  appendTodoAction = deliverTodoWidgetAction,
  chatExists,
  now = () => Date.now(),
  isHumanCaller,
  checkExternalActionStatus,
} = {}) {
  /** Client idempotency keys already handled: a repeated click or retried POST writes no second note. */
  /** @type {Map<string, { at: number, result: Promise<{ ok: boolean, code?: string }> }>} */
  const todoActionKeys = new Map();
  const sync = async (item, req) => {
    let next = item;
    if (typeof syncItem === 'function') {
      try { next = (await syncItem(item, req)) || item; } catch { next = item; }
    }
    if (consent && typeof consent.enrich === 'function') {
      try { next = consent.enrich(next, store) || next; } catch { /* Presentation data is optional. */ }
    }
    return next;
  };
  app.get('/api/chat-widgets', async (req, res) => {
    const chatId = String(req.query?.chatId || '').trim();
    if (!chatId) return sendError(res, 400, 'invalid_chat_id');
    if (typeof getSessionId === 'function' && !getSessionId(req)) return sendError(res, 401, 'unauthorized');
    let items;
    try { items = store.list(chatId); } catch { return sendError(res, 500, 'widget_store_unavailable'); }
    if (req.query?.view === 'actions') {
      // The shortcut only needs identity and state. Reconcile expiry before
      // counting, without resolving unrelated decisions or returning tokens.
      const live = items.filter((item) => item.state === 'live' && ACTION_WIDGET_TYPES.has(item.type));
      const checked = await Promise.all(live.map((item) => sync(item, req)));
      return res.json({ items: checked.filter((item) => item.state === 'live')
        .map(({ id, type, state }) => ({ id, type, state })) });
    }
    return res.json({ items: await Promise.all(items.map((item) => sync(item, req))) });
  });
  // Static resolve routes must be registered before `/api/chat-widgets/:id`.
  // Authenticated human UI only: MCP and embedded widget callers stay strictly scoped.
  if (typeof resolveTodoRefs === 'function') {
    app.get('/api/chat-widgets/todo-resolve', async (req, res) => {
      if (isRestrictedCaller(req)) return sendError(res, 403, 'forbidden');
      if (typeof getSessionId === 'function' && !getSessionId(req)) return sendError(res, 401, 'unauthorized');
      const rawIds = String(req.query?.ids || '').trim();
      const refs = rawIds ? rawIds.split(',').map((s) => s.trim()).filter(Boolean) : [];
      const rawReveal = String(req.query?.reveal || '').trim();
      const reveal = rawReveal ? rawReveal.split(',').map((s) => s.trim()).filter(Boolean) : [];
      try {
        const result = await resolveTodoRefs({
          refs,
          ...widgetScope(req),
          reveal,
        });
        return res.json(result);
      } catch {
        return sendError(res, 500, 'todo_resolve_failed');
      }
    });
  }
  if (typeof resolveDecisionRef === 'function') {
    app.get('/api/chat-widgets/decision-resolve/:id', async (req, res) => {
      if (isRestrictedCaller(req)) return sendError(res, 403, 'forbidden');
      if (typeof getSessionId === 'function' && !getSessionId(req)) return sendError(res, 401, 'unauthorized');
      const decisionId = String(req.params?.id || '').trim();
      if (!decisionId) return sendError(res, 400, 'invalid_decision_reference');
      try {
        const result = await resolveDecisionRef({
          decisionId,
          ...widgetScope(req),
          reveal: req.query?.reveal === '1' || req.query?.reveal === 'true',
        });
        return res.json(result);
      } catch {
        return sendError(res, 500, 'decision_resolve_failed');
      }
    });
  }
  async function presentWidget(item, req, includeData) {
    const current = await sync(item, req);
    if (includeData) {
      try {
        // Only stored refs are eligible. Explicit reveals stay on the standalone resolvers.
        let resolved;
        if (current.type === 'todo' && Array.isArray(current.props?.todo_ids)) {
          resolved = await resolveTodoRefs?.({ ...widgetScope(req), refs: current.props.todo_ids });
        } else if (current.type === 'decision' && current.props?.decision_id) {
          resolved = await resolveDecisionRef?.({ ...widgetScope(req), decisionId: current.props.decision_id });
        }
        if (resolved?.ok) return { item: current, resolved };
      } catch {
        // Still serve the instance. Its renderer can retry the resolver independently.
      }
    }
    return { item: current };
  }

  // Batch only local references. Forks, consents and caller-specific cards
  // keep their single-item authorization and presentation path.
  app.get('/api/chat-widgets/batch/read', async (req, res) => {
    if (isRestrictedCaller(req)) return sendError(res, 403, 'forbidden');
    if (!getSessionId?.(req)) return sendError(res, 401, 'unauthorized');
    const { chatId } = widgetScope(req);
    const ids = [...new Set(String(req.query?.ids || '').split(','))];
    if (!chatId || ids.length > 2 || ids.some((id) => !/^[a-zA-Z0-9-]{1,128}$/.test(id))) {
      return sendError(res, 400, 'invalid_widget_reference');
    }
    try {
      const items = ids.map((id) => store.get(id, chatId))
        .filter((item) => item?.chatId === chatId && ['todo', 'decision'].includes(item.type));
      return res.json({ cards: await Promise.all(items.map((item) => presentWidget(item, req, true))) });
    } catch { return sendError(res, 500, 'widget_store_unavailable'); }
  });

  app.get('/api/chat-widgets/:id', async (req, res) => {
    const chatId = String(req.query?.chatId || '').trim();
    const id = String(req.params?.id || '').trim();
    if (!chatId || !id) return sendError(res, 400, 'invalid_widget_reference');
    if (typeof getSessionId === 'function' && !getSessionId(req)) return sendError(res, 401, 'unauthorized');
    let item;
    try { item = store.get(id, chatId); } catch { return sendError(res, 500, 'widget_store_unavailable'); }
    const includeData = req.query?.includeData === '1' && !isRestrictedCaller(req)
      && typeof getSessionId === 'function';
    // Reports and forked histories can carry a marker created in another chat. Only the human
    // UI may reuse todo/decision references, and only after resolving them in the receiving
    // chat's workspace under the browser policy. Other types remain strictly chat-scoped.
    if (!item && !isRestrictedCaller(req) && typeof getSessionId === 'function') {
      try {
        const source = store.get(id);
        if (!source) {
          const recovered = recoverLocalCard(store, chatId, id);
          if (!recovered) return sendError(res, 404, 'widget_not_found');
          return res.json(await presentWidget(recovered, req, includeData));
        }
        const mode = widgetScope(req).crossWorkspace;
        const crossWorkspace = mode === 'ask' || mode === 'allow' ? mode : 'block';
        const visible = (entry) => entry.state === 'found'
          && (entry.crossWorkspace === false || (crossWorkspace === 'allow' && entry.crossWorkspace === true));
        const locked = (entry) => crossWorkspace === 'ask' && entry.crossWorkspace === true
          && entry.state === 'cross_workspace_locked';
        let props;
        let resolved;
        let state = 'live';
        if (source?.type === 'todo' && typeof resolveTodoRefs === 'function') {
          const refs = source.props?.todo_ids;
          if (Array.isArray(refs) && refs.length) {
            const result = await resolveTodoRefs({ refs, chatId, crossWorkspace });
            if (result?.ok && result.primaryWorkspace?.source === 'chat'
              && result.entries?.length === refs.length
              && result.entries.every((entry) => visible(entry) || locked(entry))) {
              if (includeData) resolved = { ...result, entries: result.entries.map((entry) => ({ ...entry, ref: entry.id || entry.ref })) };
              props = { todo_ids: result.entries.map((entry) => entry.id || entry.ref), mode: source.props.mode };
            }
          }
        } else if (source?.type === 'decision' && typeof resolveDecisionRef === 'function') {
          const result = await resolveDecisionRef({ decisionId: source.props?.decision_id, chatId, crossWorkspace });
          if (result?.ok && result.primaryWorkspace?.source === 'chat'
            && ((visible(result) && result.decision) || locked(result))) {
            props = { decision_id: source.props.decision_id };
            if (result.decision) state = decisionWidgetState(result.decision);
            if (includeData) resolved = result;
          }
        }
        // A presentation-only projection: never reassign or settle the source chat's widget.
        if (props) return res.json({ item: { id, chatId, type: source.type, props, state }, ...(resolved ? { resolved } : {}) });
      } catch { return sendError(res, 500, 'widget_store_unavailable'); }
    }
    if (!item) return sendError(res, 404, 'widget_not_found');
    return res.json(await presentWidget(item, req, includeData));
  });
  if (typeof app.post === 'function') {
    /**
     * A human acted on a `todo` card (approve, run, track...): write one `meta/todoWidgetAction`
     * note into that chat. Human session only; the note never changes the todo itself.
     */
    app.post('/api/chat-widgets/todo-action', async (req, res) => {
      if (isRestrictedCaller(req)) return sendError(res, 403, 'forbidden');
      if (typeof getSessionId === 'function' && !getSessionId(req)) return sendError(res, 401, 'unauthorized');
      const chatId = String(req.body?.chatId || '').trim();
      const payload = normalizeTodoWidgetActionPayload(req.body);
      const key = String(req.body?.idempotencyKey || '').trim().slice(0, 200);
      if (!chatId || !/^[A-Za-z0-9-]{1,128}$/.test(chatId)) return sendError(res, 400, 'invalid_chat_id');
      if (!payload) return sendError(res, 400, 'invalid_todo_widget_action');
      if (!key) return sendError(res, 400, 'idempotency_key_required');
      if (typeof chatExists === 'function') {
        let exists = false;
        try { exists = Boolean(await chatExists(chatId)); } catch { exists = false; }
        if (!exists) return sendError(res, 404, 'chat_not_found');
      }
      const at = now();
      for (const [stored, entry] of todoActionKeys) {
        if (at - entry.at > TODO_ACTION_KEY_TTL_MS || todoActionKeys.size > TODO_ACTION_KEY_MAX) todoActionKeys.delete(stored);
      }
      const mapKey = `${chatId}:${key}`;
      const known = todoActionKeys.get(mapKey);
      if (known) {
        const result = await known.result;
        return res.json({ ok: result.ok, replayed: true, ...(result.code ? { code: result.code } : {}) });
      }
      const result = Promise.resolve()
        .then(() => appendTodoAction(chatId, payload, { displayText: String(req.body?.displayText || '').trim().slice(0, 300), key }))
        .catch((error) => ({ ok: false, code: String(error?.code || 'history_append_failed') }));
      todoActionKeys.set(mapKey, { at, result });
      const settled = await result;
      // A failed write may be retried by the client with the same key.
      if (!settled.ok) todoActionKeys.delete(mapKey);
      return res.json({ ok: settled.ok, replayed: false, ...(settled.code ? { code: settled.code } : {}) });
    });
    /**
     * On-demand, advisory-only AI summary for a live `consent` chat widget.
     * Human session only; never settles or modifies the consent widget.
     */
    app.post('/api/chat-widgets/:id/explain', async (req, res) => {
      if (isRestrictedCaller(req)) return sendError(res, 403, 'forbidden');
      if (typeof getSessionId === 'function' && !getSessionId(req)) return sendError(res, 401, 'unauthorized');
      const chatId = String(req.body?.chatId || req.query?.chatId || '').trim();
      const id = String(req.params?.id || '').trim();
      if (!chatId || !id) return sendError(res, 400, 'invalid_widget_reference');
      let item;
      try { item = store.get(id, chatId); } catch { return sendError(res, 500, 'widget_store_unavailable'); }
      if (!item) return sendError(res, 404, 'widget_not_found');
      if (item.type !== 'consent') return sendError(res, 400, 'invalid_widget_type');
      const enriched = await sync(item);
      if (enriched.state !== 'live' || !enriched.consentData) {
        return sendError(res, 409, 'consent_not_live');
      }
      try {
        const service = widgetExplainService || getWidgetExplainService();
        return res.json(await service.explainConsent(enriched, { lang: String(req.body?.lang || '') }));
      } catch {
        return sendError(res, 500, 'explain_failed');
      }
    });
  }
  if (typeof app.post === 'function') {
    const loadHumanAction = (req, res) => {
      if (typeof isHumanCaller !== 'function' || !isHumanCaller(req)) {
        sendError(res, 403, 'forbidden');
        return null;
      }
      if (typeof getSessionId === 'function' && !getSessionId(req)) {
        sendError(res, 401, 'unauthorized');
        return null;
      }
      const chatId = String(req.body?.chatId || req.query?.chatId || '').trim();
      const id = String(req.params?.id || '').trim();
      if (!chatId || !id) {
        sendError(res, 400, 'invalid_widget_reference');
        return null;
      }
      let item;
      try { item = store.get(id, chatId); } catch { sendError(res, 500, 'widget_store_unavailable'); return null; }
      if (!item) { sendError(res, 404, 'widget_not_found'); return null; }
      if (item.type !== 'external_action') { sendError(res, 400, 'invalid_widget_type'); return null; }
      return item;
    };
    app.post('/api/chat-widgets/:id/external-action/check', async (req, res) => {
      const item = loadHumanAction(req, res);
      if (!item) return;
      if (item.state !== 'live') return res.json({ ok: true, completed: item.resolution?.decision === 'completed', item });
      const statusTool = String(item.props?.status_tool || '').trim();
      if (statusTool) {
        if (typeof checkExternalActionStatus !== 'function') return sendError(res, 501, 'status_check_unavailable');
        let check;
        try { check = await checkExternalActionStatus(item, req); } catch { return sendError(res, 502, 'status_check_failed'); }
        if (check?.error) return res.status(502).json({ ok: false, completed: false, error: check.error, item });
        if (!check?.completed) return res.json({ ok: true, completed: false, summary: check?.summary || '', item });
        const summary = check.summary || String(item.props?.title || '');
        const settled = store.resolve(item.id, 'done', { decision: 'completed', summary, decidedAt: new Date().toISOString() });
        return res.json({ ok: true, completed: true, summary, item: settled || item });
      }
      const settled = store.resolve(item.id, 'done', { decision: 'completed', summary: String(item.props?.title || ''), decidedAt: new Date().toISOString() });
      return res.json({ ok: true, completed: true, item: settled || item });
    });
    app.post('/api/chat-widgets/:id/external-action/dismiss', (req, res) => {
      const item = loadHumanAction(req, res);
      if (!item) return;
      if (item.state !== 'live') return res.json({ ok: true, dismissed: item.resolution?.decision === 'dismissed', item });
      const settled = store.resolve(item.id, 'done', { decision: 'dismissed', summary: String(item.props?.title || ''), decidedAt: new Date().toISOString() });
      return res.json({ ok: true, dismissed: true, item: settled || item });
    });
  }
}
