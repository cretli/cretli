import { createHash, randomUUID } from 'node:crypto';
import { validServiceInput } from './services.js';
import { resolveDataPath } from '../runtime-paths.js';
import { firebaseScope, readBinding, validProjectId, writeBinding } from './bindings.js';
import { detectFirebase } from './detect.js';
import { firebaseLogin } from './login.js';

export function registerFirebaseRoutes(app, { isOwner, getChat, login = firebaseLogin }) {
  if (login === firebaseLogin) login.restore(resolveDataPath('firebase-last-check.json'));
  // Status reads never start a new login or consume an agent's pending result.
  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (!isOwner(req)) return res.status(403).json({ state: 'forbidden' });
    const chatId = req.params.chatId;
    const chat = /^[a-zA-Z0-9-]{1,128}$/.test(chatId) && await getChat(chatId);
    if (!chat) {
      return res.status(404).json({ state: 'no_chat' });
    }
    const scope = firebaseScope(chat);
    if (req.method === 'GET' && req.query?.apps !== undefined) {
      if (!validProjectId(req.query.apps)) return res.status(400).json({ state: 'invalid_request' });
      const apps = await login.apps(req.query.apps);
      return res.json({ apps });
    }
    if (req.method === 'PUT') {
      const { project, expectedScope, previous } = req.body || {};
      if (!scope || scope !== expectedScope
          || (project !== '' && !validProjectId(project))) {
        return res.status(400).json({ state: 'invalid_request' });
      }
      if (project && (await login.account()).last?.project !== project) {
        return res.status(409).json({ state: 'verify_first' });
      }
      if (readBinding(scope) !== previous) return res.status(409).json({ state: 'binding_changed' });
      writeBinding(scope, project);
      return res.json({ binding: project });
    }
    if (req.method === 'POST') {
      const mode = req.body?.mode ?? 'auto';
      if (!['auto', 'test', 'reconnect'].includes(mode)) return res.status(400).json({ state: 'invalid_request' });
      const state = await login(chatId, req.body?.project, 1000, true, mode);
      if (state !== 'pending') return res.json({ state });
    }
    const local = req.query?.detect === '1' && req.method === 'GET'
      ? await detectFirebase(chat.workspaceFolder) : undefined;
    return res.json({ ...login.status(chatId), services: true, local, binding: readBinding(scope),
      scope, workspaceName: scope ? chat.workspaceFolder || chat.workspaceFile || chat.workspaceId : '' });
  }
  app.get('/api/firebase/account', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isOwner(req)) return res.status(403).json({ state: 'forbidden' });
    return res.json(await login.account(req.query?.projects === '1'));
  });
  app.get('/api/firebase/login/:chatId', handle);
  app.put('/api/firebase/binding/:chatId', handle);
  const confirmations = new Map();
  app.post('/api/firebase/service/:chatId', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isOwner(req)) return res.status(403).json({ state: 'forbidden' });
    const { chatId } = req.params;
    if (!/^[a-zA-Z0-9-]{1,128}$/.test(chatId) || !await getChat(chatId)) {
      return res.status(404).json({ state: 'no_chat' });
    }
    if (!validServiceInput(req.body)) return res.status(400).json({ state: 'invalid_request' });
    const { action, project, app, token, title, body, confirmation } = req.body;
    const digest = () => createHash('sha256').update(JSON.stringify([project, token, title, body])).digest('hex');
    for (const [id, entry] of confirmations) if (entry.expires <= Date.now()) confirmations.delete(id);
    if (action === 'send') {
      const entry = confirmations.get(chatId);
      if (!entry || entry.id !== confirmation || entry.digest !== digest()) {
        return res.status(409).json({ state: 'verifyMessage' });
      }
      confirmations.delete(chatId);
    }
    const result = await login.service(action === 'issues' ? { action, project, app }
      : { action, project, token, title, body }).catch(() => null);
    if (action === 'validate' && result?.state === 'validated') {
      const id = randomUUID();
      confirmations.set(chatId, { id, digest: digest(), expires: Date.now() + 120000 });
      return res.json({ state: 'validated', confirmation: id });
    }
    return res.json(result || { state: action === 'send' ? 'sendUnknown' : 'serviceFailed' });
  });
  app.post('/api/firebase/login/:chatId', handle);
}
