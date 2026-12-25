import { resolveCommunicationLanguage } from '../communication-language.js';
import { msgLang } from '../messages.js';
import { publishNotification } from '../notifications/notification-store.ts';
import { createChatArchivist } from '../chat-archivist.js';

export function registerChatArchivistRoutes(app, deps = {}) {
  const service = deps.service || createChatArchivist();
  if (!deps.service) {
    const sent = new Map();
    async function tick() {
      const result = await service.sweep();
      if (result?.verdict !== 'uncertain' || result.reason === 'chat_changed') return;
      const offline = result.reason === 'provider_unavailable';
      const key = offline ? 'archiveOffline' : 'archiveReview';
      const day = new Date().toISOString().slice(0, 10);
      if (sent.get(key) === day) return;
      const lang = resolveCommunicationLanguage();
      await publishNotification({
        category: 'system', severity: offline ? 'warning' : 'info',
        title: msgLang(lang, 'chatAi.archive'), body: msgLang(lang, 'chatAi.' + key),
        actionUrl: '/?panel=settings&tab=chat-archive', fingerprint: 'chat-archive:' + key + ':' + day,
      });
      sent.set(key, day);
    }
    setInterval(() => {
      tick().catch(error => console.warn('[chat-archivist]', error.code || 'sweep_failed'));
    }, 60_000).unref();
  }
  const route = (handler) => async (req, res) => {
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, code: 'session-required' });
    res.set?.('Cache-Control', 'no-store');
    try { return res.json({ ok: true, ...await handler(req) }); }
    catch (error) {
      const code = String(error?.code || 'archivist_failed');
      return res.status(code === 'invalid_request' ? 400 : 409).json({ ok: false, code, ...(error.action ? { action: error.action } : {}), ...(error.details ? { details: error.details } : {}) });
    }
  };
  const days = (value) => {
    const n = value === undefined ? 7 : Number(value);
    if (!Number.isInteger(n) || n < 1 || n > 3650) throw Object.assign(new Error(), { code: 'invalid_request' });
    return n;
  };
  const id = (value) => {
    if (typeof value !== 'string' || !value.trim() || value.length > 200) throw Object.assign(new Error(), { code: 'invalid_request' });
    return value.trim();
  };
  app.get('/api/chat-archivist', route(async (req) => ({ report: await service.report(days(req.query?.idleDays)) })));
  app.get('/api/chat-archivist/pending', route(req => ({ pending: service.pending(req.query?.chatId ? id(req.query.chatId) : undefined) })));
  app.post('/api/chat-archivist/decide', route(async req => ({
    action: await service.decide(id(req.body?.assessmentId), req.body?.choice),
  })));
  app.post('/api/chat-archivist/assess', route(async (req) => {
    const mode = req.body?.mode === undefined ? 'idle' : req.body.mode;
    if (!['idle', 'manual', 'immediate'].includes(mode)) throw Object.assign(new Error(), { code: 'invalid_request' });
    return { assessment: await service.assess(id(req.body?.chatId), { mode, idleDays: days(req.body?.idleDays) }) };
  }));
  app.post('/api/chat-archivist/archive-with-followups', route(async (req) => {
    if (req.body?.confirm !== true || !Array.isArray(req.body?.items) || !req.body.items.length) throw Object.assign(new Error(), { code: 'invalid_request' });
    return { action: await service.archiveWithFollowups(id(req.body?.assessmentId), req.body.items) };
  }));
  app.post('/api/chat-archivist/archive', route(async (req) => {
    if (req.body?.confirm !== true) throw Object.assign(new Error(), { code: 'invalid_request' });
    return { action: await service.archive(id(req.body?.assessmentId)) };
  }));
  app.post('/api/chat-archivist/restore', route(async (req) => ({ action: await service.restore(id(req.body?.actionId)) })));
}
