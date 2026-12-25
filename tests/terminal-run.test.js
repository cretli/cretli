import './helpers/isolated-data-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { createConsentWidgetBridge, setConsentWidgetBridge } from '../lib/chat-widgets/types/consent.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { terminalConsents, TERMINAL_RUN_TOOL } from '../lib/mcp/builtin/terminal-run.js';
import { consentAnswerRequest } from '../app_front/features/chat/widgets/consent/consentWidgetModel.js';

test('Linux Bash requires a separate owner decision per invocation', { skip: process.platform !== 'linux', timeout: 5000 }, async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'terminal test-'));
  const chatId = 'chat-1';
  const session = { workspaceFolder: cwd, chatId };
  const chatWidgetStore = createChatWidgetStore({ dataDir: cwd });
  setBuiltinMcpRuntimeDeps({ chatWidgetStore });
  const bridge = createConsentWidgetBridge({ appendHistory: async () => {} });
  setConsentWidgetBridge(bridge);
  t.after(() => {
    setConsentWidgetBridge(null);
    setBuiltinMcpRuntimeDeps({ chatWidgetStore: undefined });
    rmSync(cwd, { force: true, recursive: true });
  });
  const run = (command, signal = undefined) => TERMINAL_RUN_TOOL.handler({ command }, { session, signal });
  for (const command of ['sudo true', 'echo \u202e', '']) assert.equal((await run(command)).isError, true);
  const next = () => new Promise(resolve => {
    const off = terminalConsents.observe(event => {
      if (event.type === 'create') { off(); resolve(event.id); }
    });
  });
  const command = 'pwd; printf ok >&2; echo x >> marker';
  const first = next();
  const a = run(command);
  const id = await first;
  const second = next();
  const b = run(command);
  const other = await second;
  assert.notEqual(id, other);
  const card = chatWidgetStore.list(chatId).find(row => row.props.consent_id === id);
  assert.equal(bridge.enrich(card).consent.command, command);
  assert.equal(bridge.enrich(card).consent.cwd, cwd);
  assert.equal(JSON.stringify(card).includes(command), false);
  assert.equal(consentAnswerRequest('terminal_run', id, chatId, 'once').url, '/api/terminal/consents/' + id);
  assert.equal(terminalConsents.resolve(id, 'once', { chatId: 'other' }).status, 403);
  assert.equal(terminalConsents.resolve(id, 'session', { chatId }).status, 400);
  terminalConsents.resolve(other, 'deny', { chatId });
  assert.equal((await b).structuredContent.error, 'deny');
  assert.equal(existsSync(join(cwd, 'marker')), false);
  terminalConsents.resolve(id, 'once', { chatId });
  assert.equal(terminalConsents.resolve(id, 'once', { chatId }).status, 404);
  const result = (await a).structuredContent;
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, cwd + '\n');
  assert.equal(result.stderr, 'ok');
  assert.equal(chatWidgetStore.get(card.id, chatId).state, 'done');
  const controller = new AbortController();
  const third = next();
  const c = run(command, controller.signal);
  const last = await third;
  controller.abort();
  assert.equal((await c).structuredContent.error, 'cancelled');
  assert.equal(terminalConsents.get(last), null);
});

test('terminal consent endpoint accepts only owner sessions with CSRF', async (t) => {
  const { default: express } = await import('express');
  const auth = await import('../lib/auth.js');
  const { registerTerminalRoutes } = await import('../lib/routes/terminal-routes.js');
  auth.setPassword('test-terminal-consent-password');
  const app = express();
  app.use(express.json());
  registerTerminalRoutes(app, {});
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const chatId = 'terminal-test';
  const prompt = terminalConsents.request({ chatId, command: 'true', cwd: '/tmp' });
  const request = consentAnswerRequest('terminal_run', prompt.id, chatId, 'once');
  async function answer(token, csrf = true) {
    const headers = { 'content-type': 'application/json', cookie: 'cr_session=' + token };
    if (csrf) headers[auth.AUTH_CSRF_HEADER] = auth.getCsrfTokenForSessionToken(token);
    const response = await fetch('http://127.0.0.1:' + server.address().port + request.url, {
      method: 'POST', headers, body: JSON.stringify(request.body),
    });
    return response.status;
  }
  const owner = auth.createSession();
  assert.equal(await answer(owner, false), 403);
  assert.equal(await answer(auth.createSession({ agentSession: true })), 403);
  assert.equal(await answer(auth.createSession({ browserPreview: true })), 403);
  assert.equal(await answer(owner), 200);
  assert.equal(await prompt.outcome, 'once');
  assert.equal(await answer(owner), 404);
});
