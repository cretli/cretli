/**
 * Spoken conversation of the Crejt AI phone app with Gemini Live, on the owner's Gemini API key.
 * The phone never gets the key and cannot send Google anything but sound, its instructions and
 * results of its own tools. Nothing of the conversation is stored or logged here.
 *
 * WebSocket /ws-assistant-live with `Authorization: Bearer cmp1...` (scope assistant:chat).
 *   phone -> { type: start, system, messages, tools } once, then sound (binary, PCM16 mono 16 kHz)
 *            and { type: toolResult, callId, result }
 *   phone <- { type: ready | heard | said { delta } | interrupted | turnEnd | tool | toolCancel | error { code } }
 *            and sound (binary, PCM16 mono 24 kHz)
 * Details: docs/assistant.md.
 */
import WebSocket from 'ws';
import { ASSISTANT_SCOPE, companionDeviceProfiles, verifyCompanionDeviceToken } from '../companion/companion-devices.js';
import { apiKeyTag } from '../usage/api-key-tag.js';
import { emptyUsageTokens } from '../usage/usage-event.js';
import { safeRecordUsage } from '../usage/usage-ledger.ts';
import { getEffectiveGeminiApiKey } from '../voice/gemini-api-key.ts';
import { buildGeminiLiveUpstreamWsUrl, DEFAULT_GEMINI_LIVE_VOICE } from '../voice/gemini-live-config.ts';
import { checkedMessages, checkedTools, isText, MAX_RESULT_CHARS, MAX_SYSTEM_CHARS } from './assistant-request.js';

export const ASSISTANT_LIVE_PATH = '/ws-assistant-live';
export const ASSISTANT_LIVE_MODEL = 'gemini-live-1';

const START_MS = 15_000;
/** Every minute costs money, so a forgotten conversation ends by itself. */
const IDLE_MS = 2 * 60 * 1000;
const SESSION_MS = 30 * 60 * 1000;
const CHECK_MS = 15_000;
const MAX_SESSIONS = 2;
const MAX_START_BYTES = 2_000_000;
const MAX_SOUND_BYTES = 64_000;
const MAX_WAITING_BYTES = 1_000_000;
/**
 * Google bills everything the model still remembers again on every turn, so the memory of the sound is
 * kept to several minutes. The instructions count towards the limit but are never dropped.
 */
const MEMORY_TOKENS = 12_000;
const KEPT_TOKENS = 5_000;
const CHARS_PER_TOKEN = 3;
const SPOKEN = 'This is a spoken conversation: your words are read aloud. Answer in short, natural sentences, without lists, formatting, links or technical ids.';

/** @type {Set<string>} */
const talking = new Set();

export function isAssistantVoiceConfigured() {
  return Boolean(getEffectiveGeminiApiKey());
}

/** @param {any} body the checked start message, or null */
export function parseLiveStart(body) {
  const { type, system = '', messages = [], tools = [] } = body || {};
  const history = checkedMessages(messages);
  const offered = checkedTools(tools);
  if (type !== 'start' || !isText(system, MAX_SYSTEM_CHARS) || !history || !offered) return null;
  return { system, messages: history, tools: offered };
}

/** @param {NonNullable<ReturnType<typeof parseLiveStart>>} start */
export function buildAssistantLiveSetup({ system, messages, tools }) {
  // The model takes no earlier turns, so they are quoted as JSON.
  const earlier = messages.length ? `\n\nEarlier messages of this conversation, oldest first, as JSON:\n${JSON.stringify(messages)}` : '';
  const instructions = `${system}\n\n${SPOKEN}${earlier}`;
  const declarations = tools.map(({ name, description, inputSchema }) => ({ name, description, parametersJsonSchema: inputSchema }));
  const fixed = Math.ceil((instructions.length + JSON.stringify(declarations).length) / CHARS_PER_TOKEN);
  return {
    setup: {
      model: `models/${ASSISTANT_LIVE_MODEL}`,
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: DEFAULT_GEMINI_LIVE_VOICE } } },
      },
      systemInstruction: { parts: [{ text: instructions }] },
      ...(tools.length ? { tools: [{ functionDeclarations: declarations }] } : {}),
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      contextWindowCompression: { triggerTokens: fixed + MEMORY_TOKENS, slidingWindow: { targetTokens: fixed + KEPT_TOKENS } },
    },
  };
}

/** @param {any} details @param {string} modality */
function countOf(details, modality) {
  return (Array.isArray(details) ? details : []).reduce((sum, row) => sum + (row?.modality === modality ? Number(row.tokenCount) || 0 : 0), 0);
}

/**
 * Tokens of one turn. This model reports each turn on its own, with the whole remembered conversation
 * as its input, so the numbers are added up and not compared with the turn before.
 * @param {any} usage
 */
export function assistantLiveTokens(usage) {
  const { promptTokensDetails: input, cacheTokensDetails: cached, responseTokensDetails: output } = usage || {};
  const fresh = (modality) => Math.max(0, countOf(input, modality) - countOf(cached, modality));
  return {
    ...emptyUsageTokens(),
    textInput: fresh('TEXT'),
    audioInput: fresh('AUDIO'),
    cachedInput: countOf(cached, 'TEXT') + countOf(cached, 'AUDIO'),
    textOutput: countOf(output, 'TEXT') + (Number(usage?.thoughtsTokenCount) || 0),
    audioOutput: countOf(output, 'AUDIO'),
  };
}

function parseJson(data) {
  try {
    const value = JSON.parse(data.toString());
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/** @param {import('node:http').IncomingMessage} req @returns {string} device id, or '' */
function assistantDevice(req) {
  try {
    const device = verifyCompanionDeviceToken(String(req.headers.authorization || '').replace(/^Bearer /, ''));
    return device.scopes.includes(ASSISTANT_SCOPE) ? device.deviceId : '';
  } catch {
    return '';
  }
}

/**
 * @param {import('ws').WebSocket} client
 * @param {import('node:http').IncomingMessage} req
 * @param {{ connect?: (url: string) => import('ws').WebSocket, apiKey?: string, recordUsage?: (row: Record<string, unknown>) => unknown, idleMs?: number }} [deps]
 */
export function handleAssistantLiveConnection(client, req, deps = {}) {
  const deviceId = assistantDevice(req);
  if (!deviceId) {
    client.close(4401, 'unauthorized');
    return;
  }
  const send = (line) => { if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(line)); };
  const refuse = (code) => { send({ type: 'error', code }); client.close(1000, code); };
  const apiKey = deps.apiKey ?? getEffectiveGeminiApiKey();
  if (!apiKey) return refuse('voice-not-configured');
  if (talking.has(deviceId) || talking.size >= MAX_SESSIONS) return refuse('assistant-busy');
  talking.add(deviceId);

  /** @type {import('ws').WebSocket | null} */
  let upstream = null;
  let ready = false;
  let ended = false;
  let lastWords = Date.now();
  /** Calls the phone has not answered yet. @type {Map<string, string>} */
  const calls = new Map();
  const names = new Set();
  const keyTag = apiKeyTag(apiKey);
  const recordTurn = (usage) => {
    const tokens = assistantLiveTokens(usage);
    if (!Object.values(tokens).some((count) => Number(count) > 0)) return;
    (deps.recordUsage || safeRecordUsage)({ provider: 'google', feature: 'voice-live', model: ASSISTANT_LIVE_MODEL, tokens, source: 'server', keyTag });
  };

  /** @param {string} [code] told to the phone; without it the phone itself left */
  const end = (code) => {
    if (ended) return;
    ended = true;
    clearTimeout(startTimer);
    clearTimeout(sessionTimer);
    clearInterval(check);
    talking.delete(deviceId);
    if (code) refuse(code);
    if (upstream && upstream.readyState !== WebSocket.CLOSED) {
      // Closing before the connection is up is reported as an error, which is expected here.
      upstream.on('error', () => {});
      upstream.close();
    }
  };
  const startTimer = setTimeout(() => { if (!ready) end('voice-failed'); }, START_MS);
  const sessionTimer = setTimeout(() => end('voice-time-limit'), SESSION_MS);
  const idleMs = deps.idleMs ?? IDLE_MS;
  const check = setInterval(() => {
    // Access taken away in Settings also ends a conversation.
    try { companionDeviceProfiles(deviceId); } catch { return end('voice-failed'); }
    // A question to the user about a change may take long.
    if (!calls.size && Date.now() - lastWords > idleMs) end('voice-idle');
    return undefined;
  }, Math.min(CHECK_MS, idleMs));

  const toGoogle = (message) => { if (upstream?.readyState === WebSocket.OPEN) upstream.send(JSON.stringify(message)); };
  const answer = (id, name, result) => toGoogle({ toolResponse: { functionResponses: [{ id, name, response: { result } }] } });

  const fromGoogle = (data) => {
    const message = parseJson(data);
    if (!message || ended) return;
    if (message.usageMetadata) recordTurn(message.usageMetadata);
    if (message.setupComplete) {
      ready = true;
      lastWords = Date.now();
      send({ type: 'ready' });
    }
    for (const call of message.toolCall?.functionCalls || []) {
      const id = String(call.id || '');
      if (!id || !names.has(call.name)) {
        answer(id, call.name, 'Unknown tool');
        continue;
      }
      calls.set(id, call.name);
      send({ type: 'tool', callId: id, name: call.name, arguments: call.args || {} });
    }
    const cancelled = (message.toolCallCancellation?.ids || []).filter((id) => calls.delete(id));
    if (cancelled.length) {
      lastWords = Date.now();
      send({ type: 'toolCancel', callIds: cancelled });
    }
    const content = message.serverContent;
    if (!content) return;
    if (content.inputTranscription?.text) send({ type: 'heard', delta: content.inputTranscription.text });
    if (content.interrupted) send({ type: 'interrupted' });
    for (const part of content.modelTurn?.parts || []) {
      if (part.inlineData?.data && client.readyState === WebSocket.OPEN) client.send(Buffer.from(part.inlineData.data, 'base64'), { binary: true });
    }
    if (content.outputTranscription?.text) send({ type: 'said', delta: content.outputTranscription.text });
    if (content.turnComplete) send({ type: 'turnEnd' });
    lastWords = Date.now();
  };

  /** @param {string} text */
  const start = (text) => {
    const body = text.length <= MAX_START_BYTES ? parseLiveStart(parseJson(text)) : null;
    if (!body) return end('invalid-request');
    body.tools.forEach((tool) => names.add(tool.name));
    upstream = (deps.connect || ((url) => new WebSocket(url)))(buildGeminiLiveUpstreamWsUrl(apiKey));
    upstream.on('open', () => (ended ? upstream?.close() : toGoogle(buildAssistantLiveSetup(body))));
    upstream.on('message', fromGoogle);
    upstream.on('error', () => end('voice-failed'));
    upstream.on('close', (_code, reason) => {
      // The reason of Google can name the project, so only its kind is passed on.
      end(/spending cap|quota|billing|credit|exceeded/i.test(String(reason)) ? 'voice-budget' : 'voice-failed');
    });
    return undefined;
  };

  client.on('message', (data, isBinary) => {
    if (ended) return;
    if (!upstream) {
      if (isBinary) return;
      start(data.toString());
      return;
    }
    if (isBinary) {
      // Late sound is worthless in a conversation, so it is dropped rather than queued.
      const sound = /** @type {Buffer} */ (data);
      if (!ready || sound.length > MAX_SOUND_BYTES || upstream.bufferedAmount > MAX_WAITING_BYTES) return;
      toGoogle({ realtimeInput: { audio: { data: sound.toString('base64'), mimeType: 'audio/pcm;rate=16000' } } });
      return;
    }
    const message = parseJson(data);
    const name = message?.type === 'toolResult' ? calls.get(message.callId) : undefined;
    if (!name || !isText(message.result, MAX_RESULT_CHARS)) return;
    calls.delete(message.callId);
    lastWords = Date.now();
    answer(message.callId, name, message.result);
  });
  client.on('close', () => end());
  client.on('error', () => end());
  return undefined;
}
