/**
 * Regression: a secret typed into a `secret_request` card appears in no chat artefact.
 *
 * The whole path runs for real: the `secret_request` tool, the server `meta/chatWidget` record in
 * the SQLite chat history (with its pending-buffer sidecar), the history broadcast to a subscribed
 * socket, `chatWidgetChanged` frames, the widget REST read and the side-channel POST over HTTP.
 * Then the marker value is searched in the history, every file under the test root except the
 * secret file itself, server logs, captured WS frames, HTTP bodies and the tool results: zero hits.
 */
import './helpers/isolated-data-dir.js';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import express from 'express';
import { bootParts, chatIdOf, makeRoot } from './fixtures/storage-history-adapter-harness.js';
import { subscribeChatHistoryUpdates } from '../lib/sdk/sdk-history-updates.ts';
import { appendChatWidgetHistoryRecord, parseChatWidgetHistoryPayload } from '../lib/chat-widgets/history.js';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { registerChatWidgetRoutes } from '../lib/chat-widgets/routes.js';
import { registerChatWidgetSecretRoute } from '../lib/chat-widgets/secret-route.js';
import { createSecretRequestBridge, setSecretRequestBridge, secretFingerprint } from '../lib/chat-widgets/types/secret-request.js';
import { WIDGET_MCP_TOOLS } from '../lib/mcp/builtin/widget-tools.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';

const MARKER = `cretli-secret-marker-${Date.now()}-Zq9`;
const secretRequest = WIDGET_MCP_TOOLS.find((tool) => tool.name === 'secret_request').handler;

/** @param {string} dir @returns {string[]} */
function listFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/** @param {string} haystack */
function hits(haystack) {
  return haystack.split(MARKER).length - 1;
}

describe('secret_request leaves no trace of the value', () => {
  /** @type {string} */
  let root;
  /** @type {any} */
  let parts;
  before(async () => {
    root = makeRoot('cretli-secret-leak-');
    parts = await bootParts({ root });
  });
  after(async () => {
    await parts?.close();
    setSecretRequestBridge(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('finds the marker in no history, sidecar, log, WS frame, HTTP body or tool result', async () => {
    const chat = chatIdOf(41);
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const logs = [];
    const frames = [];
    const bodies = [];
    const toolResults = [];

    const socket = Object.assign(new EventEmitter(), { readyState: 1, send(data) { frames.push(String(data)); } });
    subscribeChatHistoryUpdates(chat, socket);
    const store = createChatWidgetStore({ dataDir });
    store.setOnChanged((payload) => frames.push(JSON.stringify({ type: 'chatWidgetChanged', ...payload })));
    setBuiltinMcpRuntimeDeps({ dataDir, chatWidgetStore: store });
    const append = (chatId, cursor, items, options) => parts.adapter.appendChatHistoryEvents(chatId, cursor, items, options);
    const bridge = createSecretRequestBridge({
      getStore: () => store,
      getDataDir: () => dataDir,
      appendHistory: (chatId, widgetId) => appendChatWidgetHistoryRecord(chatId, widgetId, { append }),
    });
    setSecretRequestBridge(bridge);

    const app = express();
    app.use(express.json());
    const getSessionId = (req) => req.headers['x-test-session'] || null;
    registerChatWidgetRoutes(app, { store, getSessionId, syncItem: (item) => bridge.enrich(item, store), consent: null });
    registerChatWidgetSecretRoute(app, { getSessionId, isAgentSession: () => false });
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;

    const original = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
    for (const level of Object.keys(original)) {
      console[level] = (...args) => logs.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
    }
    try {
      const session = { chatId: chat, workspaceFolder: root };
      const waiting = secretRequest({ name: 'leak-check', label: 'Paste the marker', wait_ms: 10_000 }, { session });
      // Let the history record land before the human answers.
      let widgetId = '';
      for (let i = 0; i < 100 && !widgetId; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        widgetId = store.list(chat)[0]?.id || '';
      }
      assert.ok(widgetId, 'the card was created');
      const readResponse = await fetch(`${base}/api/chat-widgets/${widgetId}?chatId=${chat}`, { headers: { 'x-test-session': 's1' } });
      const readText = await readResponse.text();
      bodies.push(readText);
      const token = JSON.parse(readText).item.secret.token;

      const post = async (body) => {
        const response = await fetch(`${base}/api/chat-widgets/${widgetId}/secret`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-session': 's1' }, body: JSON.stringify(body),
        });
        bodies.push(await response.text());
        return response.status;
      };
      // Error paths first, each carrying the marker: a rejected value, a wrong token, a malformed action.
      assert.equal(await post({ token, value: `${MARKER}\nsecond line` }), 422);
      assert.equal(await post({ token: 'f'.repeat(64), value: MARKER }), 401);
      assert.equal(await post({ token, action: 'drop', value: MARKER }), 400);
      assert.equal(await post({ token, chatId: chat, value: MARKER }), 200);
      assert.equal(await post({ token, value: MARKER, replace: true }), 401, 'the token is single-use');

      const result = await waiting;
      toolResults.push(JSON.stringify(result));
      assert.deepEqual(result.structuredContent, { stored: true, name: 'leak-check', length: MARKER.length, fingerprint: secretFingerprint(MARKER) });
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      Object.assign(console, original);
      await new Promise((resolve) => server.close(resolve));
      bridge.dispose();
    }

    // Positive control: the value is on disk, in the one allowed place.
    const secretFile = path.join(dataDir, 'secrets', 'leak-check');
    assert.equal(fs.readFileSync(secretFile, 'utf8'), MARKER);

    // The bridge appends the history record fire-and-forget; under load it can land after the outcome.
    /** @type {any} */
    let doc = null;
    for (let i = 0; i < 100; i += 1) {
      doc = await parts.adapter.loadChatHistory(chat);
      if (doc?.events?.some((row) => row.rec?.variant === 'chatWidget')) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(doc, 'the chat history exists');
    const widgetRecords = doc.events.filter((row) => row.rec.variant === 'chatWidget');
    assert.equal(widgetRecords.length, 1, 'one meta/chatWidget record in the history');
    assert.ok(parseChatWidgetHistoryPayload(widgetRecords[0].rec.payload));
    assert.ok(frames.some((frame) => frame.includes('chatWidget')), 'the history frame was broadcast');
    assert.ok(frames.some((frame) => frame.includes('chatWidgetChanged')));

    // Flush the SQLite WAL so the on-disk scan sees committed pages too.
    await parts.close();
    parts = null;

    const leaks = [];
    if (hits(JSON.stringify(doc))) leaks.push('chat history');
    for (const file of listFiles(root)) {
      if (file === secretFile) continue;
      if (fs.readFileSync(file).includes(Buffer.from(MARKER))) leaks.push(`file ${path.relative(root, file)}`);
    }
    for (const [label, list] of [['log', logs], ['ws frame', frames], ['http body', bodies], ['tool result', toolResults]]) {
      list.forEach((entry, index) => { if (hits(entry)) leaks.push(`${label} #${index}`); });
    }
    assert.deepEqual(leaks, [], 'the secret value leaked');
    assert.ok(listFiles(root).some((file) => file.includes(`${path.sep}db${path.sep}`)), 'the history database was scanned');
  });
});
