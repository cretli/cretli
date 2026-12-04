/**
 * Native Antigravity transcript reader for per-call context occupancy, cache
 * reads, and numeric-only context breakdown.
 *
 * Antigravity CLI writes each LLM step (`PLANNER_RESPONSE`) live to
 * `$HOME/.gemini/antigravity-cli/brain/<sessionId>/.system_generated/logs/transcript.jsonl`.
 * Reading per-call counters from that log gives live occupancy and cache hit
 * rates during multi-step turns instead of mixing turn-summed `session/prompt`
 * billing totals with the final `usage_update` occupancy.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { estimateTokensFromText, getModelContextWindowTokens } from '../../lib/sdk/sdk-context-advisory.ts';

const MAX_TAIL_BYTES = 512 * 1024;
const READ_BUDGET_BYTES = 2 * 1024 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_READERS = 50;
const POLL_MS = 1000;
const RELEVANT_LINE = /"PLANNER_RESPONSE"/;
const SAFE_SESSION_ID = /^[A-Za-z0-9._-]+$/;

const KNOWN_CATEGORIES = ['messages', 'instructions', 'skills', 'memory', 'systemPrompt', 'toolCalls', 'toolResults', 'reasoning'];
const UNKNOWN_CATEGORIES = ['systemTools', 'mcpTools', 'mcpInstructions', 'agents', 'compactBuffer', 'deferredTools'];

/** @type {Map<string, { offset: number, inode: number, partial: string, decoder: StringDecoder, skippingLine: boolean, state: ReturnType<typeof createAntigravityBreakdownState> }>} */
const readers = new Map();

/**
 * Resolve the Antigravity brain directory where per-session transcripts live.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveAntigravityBrainDir(env = process.env) {
  const configured = String(env.ANTIGRAVITY_BRAIN_DIR || '').trim();
  if (configured) return configured;
  const home = String(env.HOME || '').trim() || os.homedir();
  return home ? path.join(home, '.gemini', 'antigravity-cli', 'brain') : '';
}

/**
 * Locate the transcript JSONL for one Antigravity session id.
 *
 * @param {string} brainDir
 * @param {string} sessionId
 * @param {{ preferFull?: boolean }} [options]
 * @returns {string}
 */
export function findAntigravityTranscriptPath(brainDir, sessionId, { preferFull = false } = {}) {
  const dir = String(brainDir || '').trim();
  const id = String(sessionId || '').trim();
  if (!dir || !id || !SAFE_SESSION_ID.test(id) || id === '.' || id === '..') return '';
  const logsDir = path.join(dir, id, '.system_generated', 'logs');
  const candidates = preferFull
    ? ['transcript_full.jsonl', 'transcript.jsonl']
    : ['transcript.jsonl', 'transcript_full.jsonl'];
  for (const name of candidates) {
    const file = path.join(logsDir, name);
    try {
      if (fs.statSync(file).isFile()) return file;
    } catch { /* Missing or unreadable transcript file. */ }
  }
  return '';
}

/** @param {unknown} value @returns {number | null} */
function readCounter(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** @param {unknown} value @returns {number | null} */
function readPositiveWindow(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : null;
}

/**
 * Extract the newest per-call numeric telemetry from Antigravity transcript JSONL.
 *
 * Antigravity logs `input_tokens` without `cache_read_tokens` (disjoint), so a
 * call's total prompt size is `input_tokens + cache_read_tokens` and its context
 * occupancy is `prompt + output_tokens`.
 *
 * @param {string} text
 * @param {{ fallbackModel?: string, contextWindowTokens?: number | null }} [options]
 */
export function parseAntigravityContextUsage(text, { fallbackModel = '', contextWindowTokens = null } = {}) {
  let latest = null;
  const source = String(text || '');
  const fallback = String(fallbackModel || '').split('::')[0].trim();
  const explicitWindow = readPositiveWindow(contextWindowTokens);
  for (let start = 0; start <= source.length;) {
    let end = source.indexOf('\n', start);
    if (end < 0) end = source.length;
    const line = source.slice(start, end);
    start = end + 1;
    if (!RELEVANT_LINE.test(line)) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (!record || record.type !== 'PLANNER_RESPONSE') continue;
    const uncachedInput = readCounter(record.input_tokens);
    const cacheRead = readCounter(record.cache_read_tokens) ?? 0;
    const outputTokens = readCounter(record.output_tokens);
    if (uncachedInput == null) continue;
    const inputTokens = uncachedInput + cacheRead;
    const totalTokens = inputTokens + (outputTokens ?? 0);
    if (totalTokens <= 0) continue;
    const model = typeof record.model === 'string' && record.model.trim() ? record.model.trim() : fallback;
    const windowTokens = explicitWindow ?? getModelContextWindowTokens(model);
    const stepIndex = readCounter(record.step_index);
    const observedAt = typeof record.created_at === 'string' && record.created_at ? record.created_at : null;
    latest = {
      type: 'context_usage',
      source: 'antigravity-cli',
      model,
      usage: {
        inputTokens,
        outputTokens,
        totalTokens,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: 0,
      },
      contextWindowTokens: windowTokens,
      observedAt,
      ...(stepIndex != null ? { measurementId: `step:${stepIndex}` } : {}),
    };
  }
  return latest;
}

/** Create an accumulator that never retains prompt text or tool arguments. */
export function createAntigravityBreakdownState() {
  return {
    counts: Object.fromEntries(KNOWN_CATEGORIES.map((id) => [id, { tokens: 0, count: 0 }])),
    complete: true,
  };
}

/**
 * @param {ReturnType<typeof createAntigravityBreakdownState>} state
 * @param {string} category
 * @param {unknown} text
 */
function addText(state, category, text) {
  if (typeof text !== 'string' || !text) return;
  if (/^data:(?:image|audio)\//.test(text)) return;
  state.counts[category].tokens += estimateTokensFromText(text);
  state.counts[category].count += 1;
}

/**
 * Split Cretli-injected user prompt blocks (skills, CLAUDE.md, rules) from the
 * user's own message so breakdown categories reflect what occupies the prompt.
 *
 * @param {ReturnType<typeof createAntigravityBreakdownState>} state
 * @param {string} text
 */
function addUserInputText(state, text) {
  const markers = [
    { token: '[AVAILABLE AGENT SKILLS]', category: 'skills' },
    { token: '[CLAUDE.MD INSTRUCTIONS]', category: 'memory' },
    { token: '[WORKSPACE CURSOR RULES]', category: 'instructions' },
    { token: '[SHARED CURSOR RULES]', category: 'instructions' },
  ];
  const hits = markers
    .map((entry) => ({ ...entry, index: text.indexOf(entry.token) }))
    .filter((entry) => entry.index >= 0)
    .sort((a, b) => a.index - b.index);
  if (!hits.length) {
    addText(state, 'messages', text);
    return;
  }
  if (hits[0].index > 0) addText(state, 'messages', text.slice(0, hits[0].index));
  for (let i = 0; i < hits.length; i += 1) {
    const start = hits[i].index;
    const end = i + 1 < hits.length ? hits[i + 1].index : text.length;
    addText(state, hits[i].category, text.slice(start, end));
  }
}

/**
 * Fold one Antigravity transcript JSONL record into numeric-only breakdown counters.
 *
 * @param {ReturnType<typeof createAntigravityBreakdownState>} state
 * @param {Record<string, any> | null | undefined} record
 */
export function applyAntigravityBreakdownRecord(state, record) {
  if (!record || typeof record !== 'object') return;
  if (record.type === 'USER_INPUT') {
    if (typeof record.content === 'string') addUserInputText(state, record.content);
  } else if (record.type === 'SYSTEM_MESSAGE') {
    if (typeof record.content === 'string') addText(state, 'systemPrompt', record.content);
  } else if (record.type === 'PLANNER_RESPONSE') {
    if (typeof record.thinking === 'string') addText(state, 'reasoning', record.thinking);
    if (typeof record.content === 'string') addText(state, 'messages', record.content);
    if (typeof record.response === 'string') addText(state, 'messages', record.response);
    if (Array.isArray(record.tool_calls)) {
      for (const call of record.tool_calls) {
        if (!call || typeof call !== 'object') continue;
        const serialized = `${call.name || ''}${call.args ? JSON.stringify(call.args) : ''}`;
        addText(state, 'toolCalls', serialized);
      }
    }
  } else if (record.type === 'GENERIC') {
    if (typeof record.content === 'string') addText(state, 'toolResults', record.content);
  }
}

/**
 * Build the shared breakdown payload (estimates only, never added to measured totals).
 *
 * @param {ReturnType<typeof createAntigravityBreakdownState>} state
 * @param {{ caughtUp?: boolean, observedAt?: string | number | null }} [options]
 */
export function buildAntigravityContextBreakdown(state, { caughtUp = true, observedAt = null } = {}) {
  return {
    version: 1,
    source: 'antigravity-session-text',
    scope: 'recorded-context',
    estimated: true,
    complete: state.complete && caughtUp,
    caughtUp,
    observedAt,
    rows: [
      ...KNOWN_CATEGORIES.map((id) => ({
        id,
        tokens: state.counts[id].count ? state.counts[id].tokens : null,
        count: state.counts[id].count || null,
        estimated: true,
      })),
      ...UNKNOWN_CATEGORIES.map((id) => ({ id, tokens: null, count: null, estimated: false })),
    ],
  };
}

/**
 * Incremental bounded breakdown reader so polling never rescans the full transcript.
 *
 * @param {string} filePath
 * @param {string | number | null} [observedAt]
 */
export function readAntigravityContextBreakdown(filePath, observedAt = null) {
  if (!filePath) return null;
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    let reader = readers.get(filePath);
    if (!reader || reader.offset > stat.size || reader.inode !== stat.ino) {
      reader = {
        offset: 0,
        inode: stat.ino,
        partial: '',
        decoder: new StringDecoder('utf8'),
        skippingLine: false,
        state: createAntigravityBreakdownState(),
      };
      readers.set(filePath, reader);
      if (readers.size > MAX_READERS) readers.delete(readers.keys().next().value);
    }
    const remaining = Math.max(0, stat.size - reader.offset);
    const toRead = Math.min(remaining, READ_BUDGET_BYTES);
    if (toRead > 0) {
      const buffer = Buffer.alloc(toRead);
      const bytes = fs.readSync(fd, buffer, 0, toRead, reader.offset);
      reader.offset += bytes;
      const chunk = reader.decoder.write(buffer.subarray(0, bytes));
      let start = 0;
      for (let nl = chunk.indexOf('\n', start); nl >= 0; nl = chunk.indexOf('\n', start)) {
        const piece = chunk.slice(start, nl);
        start = nl + 1;
        if (reader.skippingLine) {
          reader.skippingLine = false;
          reader.partial = '';
          continue;
        }
        const line = reader.partial + piece;
        reader.partial = '';
        if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
          reader.state.complete = false;
          continue;
        }
        try { applyAntigravityBreakdownRecord(reader.state, JSON.parse(line)); } catch { /* Skip malformed lines. */ }
      }
      const tail = chunk.slice(start);
      if (!reader.skippingLine) {
        if (Buffer.byteLength(reader.partial) + Buffer.byteLength(tail) > MAX_LINE_BYTES) {
          reader.partial = '';
          reader.skippingLine = true;
          reader.state.complete = false;
        } else {
          reader.partial += tail;
        }
      }
    }
    return buildAntigravityContextBreakdown(reader.state, { caughtUp: reader.offset >= stat.size, observedAt });
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Read the newest per-call context usage + breakdown for one Antigravity session.
 *
 * @param {{ brainDir?: string, sessionId?: string, model?: string, contextWindowTokens?: number | null, filePath?: string }} input
 */
export function readAntigravityContextUsage({ brainDir = resolveAntigravityBrainDir(), sessionId = '', model = '', contextWindowTokens = null, filePath = '' } = {}) {
  const file = filePath || findAntigravityTranscriptPath(brainDir, sessionId);
  if (!file) return null;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - MAX_TAIL_BYTES);
    const buffer = Buffer.alloc(Math.min(size, MAX_TAIL_BYTES));
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, start);
    let text = buffer.subarray(0, bytes).toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    text = text.slice(0, text.lastIndexOf('\n') + 1);
    const usage = parseAntigravityContextUsage(text, { fallbackModel: model, contextWindowTokens });
    if (!usage) return null;
    const breakdownFile = filePath || findAntigravityTranscriptPath(brainDir, sessionId, { preferFull: true }) || file;
    return { ...usage, breakdown: readAntigravityContextBreakdown(breakdownFile, usage.observedAt) };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Poll the native Antigravity transcript while a turn is running, coalescing
 * identical readings and flushing once on stop.
 *
 * @param {{
 *   brainDir?: string,
 *   getSessionId: () => string,
 *   getModel: () => string,
 *   getContextWindowTokens?: () => number | null,
 *   onUsage: (usage: Record<string, any>) => void,
 * }} options
 */
export function watchAntigravityContextUsage({
  brainDir = resolveAntigravityBrainDir(),
  getSessionId,
  getModel,
  getContextWindowTokens = () => null,
  onUsage,
}) {
  let filePath = '';
  let sessionId = '';
  let signature = '';
  let previousStamp = '';
  let needsCatchUp = false;
  const poll = () => {
    const currentSession = String(getSessionId() || '').trim();
    if (!currentSession) return;
    if (currentSession !== sessionId) {
      sessionId = currentSession;
      filePath = '';
      signature = '';
      previousStamp = '';
    }
    if (!filePath) filePath = findAntigravityTranscriptPath(brainDir, sessionId);
    if (!filePath) return;
    const windowTokens = readPositiveWindow(getContextWindowTokens());
    try {
      const stat = fs.statSync(filePath);
      const stamp = `${stat.size}:${stat.mtimeMs}:${windowTokens ?? ''}`;
      if (stamp === previousStamp && !needsCatchUp) return;
      previousStamp = stamp;
    } catch {
      filePath = '';
      return;
    }
    const usage = readAntigravityContextUsage({
      brainDir,
      sessionId,
      model: getModel(),
      contextWindowTokens: windowTokens,
      filePath,
    });
    if (!usage) return;
    needsCatchUp = usage.breakdown?.caughtUp === false;
    const nextSignature = JSON.stringify(usage);
    if (nextSignature === signature) return;
    signature = nextSignature;
    onUsage(usage);
  };
  const timer = setInterval(poll, POLL_MS);
  timer.unref?.();
  return { poll, stop() { clearInterval(timer); poll(); } };
}
