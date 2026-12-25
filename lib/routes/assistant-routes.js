/**
 * Chat of the Crejt AI phone app on the owner's AI subscriptions. A phone paired as an assistant
 * (lib/companion/companion-devices.js) reaches only these routes, and only its own replies.
 *
 *   GET  /api/assistant/me                              phone name, models, Claude accounts, voice
 *   POST /api/assistant/replies                         { model, account?, system, messages, tools? } -> NDJSON stream
 *   POST /api/assistant/replies/:id/tools/:callId       { result } of a tool the phone has run
 *
 * Stream lines: { type: start | text | tool | ping | done | error }. Closing it stops the reply.
 * Nothing of a conversation is stored or logged here. Details: docs/assistant.md.
 */

import { randomUUID } from 'node:crypto';
import { ASSISTANT_SCOPE, companionDeviceProfiles } from '../companion/companion-devices.js';
import { assistantModelName, HOST_ACCOUNT, listAssistantAccounts, listAssistantModels } from '../assistant/assistant-catalog.js';
import { isAssistantVoiceConfigured } from '../assistant/assistant-live.js';
import { checkedMessages, checkedTools, isText, MAX_RESULT_CHARS, MAX_SYSTEM_CHARS } from '../assistant/assistant-request.js';
import { PHONE_TOOL_TIMEOUT_MS, runClaudeAssistantReply } from '../assistant/assistant-claude.js';

const MAX_REPLIES = 4;
const REPLY_TIMEOUT_MS = 20 * 60 * 1000;
const PING_MS = 15_000;

/** Codes a phone can act on; everything else is reported as a failed reply. */
const PUBLIC_ERRORS = new Set([
  'assistant-account-unavailable', 'assistant-account-signed-out', 'assistant-model-failed', 'claude_profile_not_authenticated',
]);

/** @type {Map<string, { deviceId: string, calls: Map<string, (result: string) => void> }>} */
const running = new Map();

function requireAssistant(req, res, next) {
  res.setHeader('Cache-Control', 'no-store, no-transform');
  const device = req.companionDevice;
  if (!device) return res.status(401).json({ ok: false, code: 'companion-token-required' });
  if (!device.scopes.includes(ASSISTANT_SCOPE)) return res.status(403).json({ ok: false, code: 'companion-scope-missing' });
  return next();
}

/** @param {any} body @returns the checked request, or null */
export function parseAssistantRequest(body) {
  const model = assistantModelName(body?.model);
  const { system = '', account = '', messages, tools = [] } = body || {};
  if (!model || !isText(system, MAX_SYSTEM_CHARS) || !isText(account, 200)) return null;
  const checked = checkedMessages(messages);
  const offered = checkedTools(tools);
  const last = checked?.at(-1);
  if (!checked || !offered || last?.role !== 'user' || !last.content.trim()) return null;
  return {
    model,
    account,
    system,
    messages: checked,
    tools: offered,
  };
}

/** The account asked for, or the default one of the phone; null when it may not use it. */
function allowedProfile(deviceId, account) {
  const allowed = companionDeviceProfiles(deviceId);
  if (!account) return allowed[0];
  const profileId = account === HOST_ACCOUNT ? '' : account;
  return allowed.includes(profileId) ? profileId : null;
}

/**
 * @param {import('express').Express} app
 * @param {{ runReply?: typeof runClaudeAssistantReply, listModels?: typeof listAssistantModels, listAccounts?: typeof listAssistantAccounts }} [ctx]
 */
export function registerAssistantRoutes(app, ctx = {}) {
  const runReply = ctx.runReply || runClaudeAssistantReply;

  const listModels = ctx.listModels || listAssistantModels;
  const listAccounts = ctx.listAccounts || listAssistantAccounts;

  app.get('/api/assistant/me', requireAssistant, async (req, res) => {
    try {
      const { deviceId, name } = req.companionDevice;
      const [models, accounts] = await Promise.all([listModels(), listAccounts(companionDeviceProfiles(deviceId))]);
      return res.json({ ok: true, name, models, accounts, voice: isAssistantVoiceConfigured() });
    } catch {
      return res.status(500).json({ ok: false, code: 'assistant-failed' });
    }
  });

  app.post('/api/assistant/replies', requireAssistant, async (req, res) => {
    const parsed = parseAssistantRequest(req.body);
    if (!parsed) return res.status(400).json({ ok: false, code: 'invalid-request' });
    const { account, ...input } = parsed;
    const { deviceId } = req.companionDevice;
    const profileId = allowedProfile(deviceId, account);
    if (profileId === null) return res.status(409).json({ ok: false, code: 'assistant-account-unavailable' });
    if (running.size >= MAX_REPLIES || [...running.values()].some((reply) => reply.deviceId === deviceId)) {
      return res.status(429).json({ ok: false, code: 'assistant-busy' });
    }
    const id = randomUUID();
    /** @type {Map<string, (result: string) => void>} */
    const calls = new Map();
    running.set(id, { deviceId, calls });
    const abort = new AbortController();
    const send = (line) => { if (!res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(line)}\n`); };
    const timeout = setTimeout(() => abort.abort(), REPLY_TIMEOUT_MS);
    const ping = setInterval(() => {
      send({ type: 'ping' });
      // Access taken away in Settings also ends a reply that is under way.
      try { if (!companionDeviceProfiles(deviceId).includes(profileId)) abort.abort(); } catch { abort.abort(); }
    }, PING_MS);
    res.on('close', () => abort.abort());
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('X-Accel-Buffering', 'no');
    send({ type: 'start', id });
    try {
      const reply = await runReply({
        ...input,
        profileId,
        signal: abort.signal,
        onText: (delta) => send({ type: 'text', delta }),
        callTool: (name, args) => new Promise((resolve, reject) => {
          if (abort.signal.aborted) return reject(new Error('aborted'));
          const callId = randomUUID();
          const finish = (settle) => (value) => {
            calls.delete(callId);
            clearTimeout(timer);
            abort.signal.removeEventListener('abort', onAbort);
            settle(value);
          };
          const onAbort = () => finish(reject)(new Error('aborted'));
          const timer = setTimeout(() => finish(resolve)('No answer from the phone. The outcome is unknown.'), PHONE_TOOL_TIMEOUT_MS - 5_000);
          abort.signal.addEventListener('abort', onAbort, { once: true });
          calls.set(callId, finish(resolve));
          send({ type: 'tool', callId, name, arguments: args });
          return undefined;
        }),
      });
      send({ type: 'done', truncated: reply.truncated });
    } catch (err) {
      const code = PUBLIC_ERRORS.has(err?.code) ? err.code : 'assistant-failed';
      if (!abort.signal.aborted) console.warn('[assistant] reply failed:', code);
      send({ type: 'error', code, detail: code === 'assistant-model-failed' ? String(err.detail || '').slice(0, 300) : '' });
    } finally {
      clearTimeout(timeout);
      clearInterval(ping);
      abort.abort();
      running.delete(id);
      res.end();
    }
    return undefined;
  });

  app.post('/api/assistant/replies/:id/tools/:callId', requireAssistant, (req, res) => {
    const reply = running.get(String(req.params.id));
    const settle = reply?.deviceId === req.companionDevice.deviceId ? reply?.calls.get(String(req.params.callId)) : undefined;
    if (!settle) return res.status(404).json({ ok: false, code: 'NOT_FOUND' });
    if (!isText(req.body?.result, MAX_RESULT_CHARS)) return res.status(400).json({ ok: false, code: 'invalid-request' });
    settle(req.body.result);
    return res.json({ ok: true });
  });
}
