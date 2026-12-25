import { fork } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { writeJsonAtomic } from '../persist/atomic-write.js';
import os from 'node:os';
import path from 'node:path';
import { getSecretRequestBridge } from '../chat-widgets/types/secret-request.js';

function startWorker(project, mode) {
  const cwd = path.join(os.homedir(), '.local/share/cretli/firebase-cli');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SystemRoot|XDG_CONFIG_HOME|TEMP|TMP)$/i.test(key)));
  return fork(new URL('./login-worker.js', import.meta.url), [project, mode], {
    cwd, env, execArgv: [], silent: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
}

// Firebase CLI has one host default. Concurrent chats must never race to replace it.
export function createFirebaseLogin(start = startWorker, getBridge = getSecretRequestBridge, historyFile = '') {
  let active;
  let latest;
  let verified;
  function restore(file) {
    historyFile = file;
    try {
      const { email, project, checkedAt } = JSON.parse(readFileSync(historyFile, 'utf8'));
      if (typeof email === 'string' && typeof project === 'string' && Number.isFinite(checkedAt)) {
        verified = { email, project, checkedAt };
      }
    } catch { /* No usable previous check. */ }
  }
  if (historyFile) restore(historyFile);
  function run(chatId, project, status, mode) {
    const worker = start(project, mode);
    return new Promise(resolve => {
      let finished = false;
      let card;
      let submitted = false;
      let timer = setTimeout(() => finish('timeout'), 45000);
      function finish(state) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (card && !submitted) getBridge().expireFirebase(card.widgetId);
        worker.kill();
        resolve(state);
      }
      worker.once('error', () => finish('cli_unavailable'));
      worker.once('exit', () => finish('failed'));
      worker.on('message', raw => {
        if (!raw || typeof raw !== 'object') return finish('failed');
        const message = /** @type {Record<string, string>} */ (raw);
        if (finished) return;
        if (message.state === 'ready' && message.email) {
          verified = { email: message.email, project, checkedAt: Date.now() };
          if (historyFile) {
            try { writeJsonAtomic(historyFile, verified); }
            catch { /* Keep the result in memory on a read-only filesystem. */ }
          }
        }
        if (['ready', 'signed_out', 'no_access', 'failed', 'account_changed', 'cli_unavailable'].includes(message.state)) {
          return finish(message.state);
        }
        try {
          const url = new URL(message.loginUrl);
          if (card || url.origin !== 'https://auth.firebase.tools' || url.pathname !== '/login'
            || url.username || url.password || !/^[A-F0-9]{5}$/.test(message.sessionIdPrefix)
            || url.searchParams.get('session')?.slice(0, 5).toUpperCase() !== message.sessionIdPrefix) return finish('failed');
          clearTimeout(timer);
          timer = setTimeout(() => finish('timeout'), 610000);
          card = getBridge().request({
            chatId, name: 'firebase-login', label: project,
            firebase: {
              url: url.href, session: message.sessionIdPrefix,
              send(code) {
                submitted = true;
                clearTimeout(timer);
                timer = setTimeout(() => finish('timeout'), 45000);
                worker.send(code, error => { if (error) finish('failed'); });
              },
              cancel: reason => finish(reason),
            },
          });
          status.widgetId = card.widgetId;
        } catch { finish('failed'); }
      });
    });
  }

  const login = async (chatId, project, waitMs = 25000, fromSettings = false, mode = 'auto') => {
    if (!chatId || typeof project !== 'string' || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project)) return 'invalid_request';
    if (fromSettings && active?.settingsOnly && latest?.state !== 'pending') active = null;
    if (active && (active.chatId !== chatId || active.project !== project || active.mode !== mode)) return 'busy';
    if (!active) {
      const status = { chatId, project, state: 'pending', widgetId: '' };
      latest = status;
      const job = { chatId, project, mode, settingsOnly: fromSettings, result: run(chatId, project, status, mode) };
      active = job;
      job.result.then(state => {
        status.state = state;
        status.widgetId = '';
        setTimeout(() => { if (latest === status) latest = null; }, 60000).unref();
        setTimeout(() => { if (active === job) active = null; }, 60000).unref();
      });
    }
    const job = active;
    if (!fromSettings) job.settingsOnly = false;
    let timer;
    const state = await Promise.race([job.result, new Promise(resolve => {
      timer = setTimeout(() => resolve('pending'), waitMs);
    })]);
    clearTimeout(timer);
    if (state !== 'pending' && active === job && (!fromSettings || job.settingsOnly)) active = null;
    return state;
  };
  function inspect(project, mode, input) {
    return new Promise(resolve => {
      const worker = start(project, mode);
      const timer = setTimeout(() => finish(), mode === 'inspect' ? 10000 : 25000);
      function finish(message = null) {
        clearTimeout(timer);
        worker.kill();
        resolve(message);
      }
      worker.once('error', () => finish());
      worker.once('exit', () => finish());
      worker.once('message', finish);
      if (input) worker.send(input, error => { if (error) finish(); });
    });
  }
  login.service = async input => (await inspect(input.project, 'service', input))?.result;
  login.apps = async project => (await inspect(project, 'apps'))?.apps ?? null;
  login.account = async (includeProjects = false) => {
    const { email = '', state = 'cli_unavailable', projects = null } =
      await inspect('', includeProjects ? 'projects' : 'inspect') || {};
    return { state, email, ...(includeProjects ? { projects } : {}), last: email && verified?.email === email ? verified : null };
  };
  login.restore = restore;
  login.status = chatId => latest?.chatId === chatId ? { ...latest } : { state: 'idle' };
  return login;
}

export const firebaseLogin = createFirebaseLogin();
