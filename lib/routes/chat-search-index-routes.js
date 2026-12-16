/**
 * Chat search index administration (operator routes; same access as the other admin routes such as
 * /api/chat-retention, i.e. the authenticated app session):
 *  GET  /api/chats/search/index/status   indexer state, backfill progress, staleness, archive metric
 *  POST /api/chats/search/index/rebuild  reindex the derived (live) part from history; the archive stays
 *  POST /api/chats/search/index/wipe     { confirm: true } drop everything, the archive included
 *
 * Registered before the generic /api/chats/:id routes so `search` is never read as a chat id.
 */
import { getChatSearchIndexer, getChatSearchServiceStatus } from '../chat-search/chat-search-service.js';

/**
 * @param {import('express').Express} app
 * @param {{ getIndexer?: () => any, getStatus?: () => Promise<any> }} [deps]
 */
export function registerChatSearchIndexRoutes(app, deps = {}) {
  const getIndexer = deps.getIndexer ?? getChatSearchIndexer;
  const getStatus = deps.getStatus ?? getChatSearchServiceStatus;
  /** @param {any} res @param {any} error */
  const fail = (res, error) => res.status(error?.code === 'CONFIRM_REQUIRED' ? 400 : 500)
    .json({ ok: false, error: String(error?.message || error), code: error?.code ?? null });
  /** @param {any} res */
  const unavailable = (res) => res.status(503).json({ ok: false, error: 'chat search index is unavailable', code: 'index_unavailable' });

  app.get('/api/chats/search/index/status', async (_req, res) => {
    try { res.json({ ok: true, status: await getStatus() }); } catch (error) { fail(res, error); }
  });

  app.post('/api/chats/search/index/rebuild', async (_req, res) => {
    const indexer = getIndexer();
    if (!indexer) return unavailable(res);
    try { return res.json({ ok: true, result: await indexer.rebuild() }); } catch (error) { return fail(res, error); }
  });

  app.post('/api/chats/search/index/wipe', async (req, res) => {
    // Checked before the indexer lookup: a missing confirmation is always the caller's error.
    if (req.body?.confirm !== true) {
      return res.status(400).json({ ok: false, error: 'confirm: true is required; wipe also removes the archive', code: 'CONFIRM_REQUIRED' });
    }
    const indexer = getIndexer();
    if (!indexer) return unavailable(res);
    try { return res.json({ ok: true, result: await indexer.wipe({ confirm: true }) }); } catch (error) { return fail(res, error); }
  });
}
