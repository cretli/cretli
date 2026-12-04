// Repo map stage 2: judge a drifted pair (diff of two similar chunks) with a model.
// Providers: fake (tests), claude-cli (explicit opt-in, isolated process), ollama (localhost only).
import { spawn as nodeSpawn } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export const PROMPT_VERSION = 'drift-v2';
export const VERDICTS = Object.freeze(['bug', 'helper', 'intentional', 'noise']);
const SUSPECTS = ['a', 'b', 'both', 'none'];
const MAX_REASON = 300;

export const VERDICT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: VERDICTS },
    suspect: { type: 'string', enum: SUSPECTS },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    reason: { type: 'string' },
  },
  required: ['verdict', 'suspect', 'confidence', 'reason'],
  additionalProperties: false,
});

export const SYSTEM_PROMPT = 'You review two near-duplicate code fragments from one repository. '
  + 'Answer only with the requested JSON object. Write "reason" in Polish.';

export function buildPrompt({ a, b, diff }) {
  return [
    'Two code fragments are near-duplicates (copied and then edited). Decide what their difference means.',
    '',
    'Categories:',
    '- bug: one copy is missing a fix or has an inconsistent change that the other copy has (e.g. a missing check, call or field); set suspect to the copy that looks wrong.',
    '- helper: the copies differ only in parameters/names/labels; they should become one shared function.',
    '- intentional: the difference implements genuinely different behaviour on purpose.',
    '- noise: the fragments are only superficially similar.',
    '',
    'In "reason" (max 300 characters, Polish) quote the concrete line from the diff that decides the verdict.',
    `Refer to the fragments by file name (${path.basename(a.path ?? 'A')}, ${path.basename(b.path ?? 'B')}), never as "A" or "B"; only the "suspect" field uses a/b.`,
    '',
    `Fragment A: ${a.path}:${a.startLine}-${a.endLine}`,
    '```',
    a.text,
    '```',
    `Fragment B: ${b.path}:${b.startLine}-${b.endLine}`,
    '```',
    b.text,
    '```',
    'Line diff A -> B (whitespace-normalised; "-" only in A, "+" only in B):',
    '```diff',
    diff,
    '```',
  ].join('\n');
}

/** Normalise a raw model answer; anything malformed becomes { verdict: 'error' }. */
export function validateVerdict(raw) {
  let v = raw;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      return { verdict: 'error', error: 'invalid JSON' };
    }
  }
  if (!v || typeof v !== 'object') return { verdict: 'error', error: 'not an object' };
  if (!VERDICTS.includes(v.verdict)) return { verdict: 'error', error: `bad verdict ${JSON.stringify(v.verdict)}` };
  if (!SUSPECTS.includes(v.suspect)) return { verdict: 'error', error: `bad suspect ${JSON.stringify(v.suspect)}` };
  const confidence = Number(v.confidence);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) return { verdict: 'error', error: 'bad confidence' };
  if (typeof v.reason !== 'string' || !v.reason.trim()) return { verdict: 'error', error: 'missing reason' };
  return { verdict: v.verdict, suspect: v.suspect, confidence, reason: v.reason.trim().slice(0, MAX_REASON) };
}

export function createFakeJudge() {
  const judge = {
    name: 'fake',
    model: 'fake-v1',
    calls: 0,
    async judge({ diff }) {
      judge.calls += 1;
      const added = (diff.match(/^\+ /gm) ?? []).length;
      const removed = (diff.match(/^- /gm) ?? []).length;
      if (added + removed === 0) return { verdict: 'noise', suspect: 'none', confidence: 0.5, reason: 'brak różnic po normalizacji' };
      if (added !== removed) return { verdict: 'bug', suspect: added > removed ? 'a' : 'b', confidence: 0.6, reason: `różna liczba linii: -${removed} +${added}` };
      return { verdict: 'helper', suspect: 'none', confidence: 0.6, reason: `zmienione linie: ${added}` };
    },
  };
  return judge;
}

/**
 * claude CLI without tools, MCP or settings, in an empty temp directory; code goes through stdin.
 * spawn is injectable for tests.
 */
export function createClaudeCliJudge({ model = 'haiku', spawn = nodeSpawn, timeoutMs = 120_000, bin = 'claude' } = {}) {
  const args = [
    '-p', '--model', model,
    '--tools', '',
    '--strict-mcp-config',
    '--setting-sources', '',
    '--system-prompt', SYSTEM_PROMPT,
    '--no-session-persistence',
    '--output-format', 'json',
    '--json-schema', JSON.stringify(VERDICT_SCHEMA),
  ];
  const judge = {
    name: 'claude-cli',
    model,
    calls: 0,
    costUsd: 0,
    args,
    async judge(pair) {
      judge.calls += 1;
      const cwd = await mkdtemp(path.join(os.tmpdir(), 'repo-map-judge-'));
      try {
        const out = await new Promise((resolve, reject) => {
          const child = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
          let stdout = '';
          let stderr = '';
          let done = false;
          const timer = setTimeout(() => {
            if (done) return;
            done = true;
            child.kill('SIGKILL');
            reject(new Error(`timeout after ${timeoutMs} ms`));
          }, timeoutMs);
          child.stdout.on('data', (d) => { stdout += d; });
          child.stderr.on('data', (d) => { stderr += d; });
          child.on('error', (err) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            reject(err);
          });
          child.on('close', (code) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (code !== 0) reject(new Error(`claude exited ${code}: ${stderr.slice(0, 300)}`));
            else resolve(stdout);
          });
          child.stdin.on('error', () => {});
          child.stdin.end(buildPrompt(pair));
        });
        let envelope;
        try {
          envelope = JSON.parse(out);
        } catch {
          return { verdict: 'error', error: 'invalid envelope' };
        }
        if (Number.isFinite(envelope.total_cost_usd)) judge.costUsd += envelope.total_cost_usd;
        if (envelope.is_error) return { verdict: 'error', error: String(envelope.result ?? 'is_error').slice(0, 200) };
        return validateVerdict(envelope.structured_output);
      } catch (err) {
        return { verdict: 'error', error: err.message };
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
  };
  return judge;
}

/**
 * Local Ollama. fetchImpl must be the native fetch captured before the local embedding provider
 * installs its Hugging Face-only guard; the host is fixed to 127.0.0.1.
 */
export function createOllamaJudge({ model, fetchImpl, baseUrl = 'http://127.0.0.1:11434' } = {}) {
  if (!model) throw new Error('--judge ollama needs --judge-model (e.g. qwen2.5-coder:14b)');
  if (typeof fetchImpl !== 'function') throw new Error('ollama judge needs an explicit fetch implementation');
  const url = new URL('/api/chat', baseUrl);
  if (url.hostname !== '127.0.0.1') throw new Error(`ollama judge only talks to 127.0.0.1, got ${url.hostname}`);
  const judge = {
    name: 'ollama',
    model,
    calls: 0,
    async judge(pair) {
      judge.calls += 1;
      let res;
      try {
        res = await fetchImpl(url.href, {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model,
            stream: false,
            format: VERDICT_SCHEMA,
            messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: buildPrompt(pair) }],
          }),
        });
      } catch (err) {
        throw new Error(`ollama is not reachable at ${baseUrl} (${err.message}); start it with "ollama serve"`);
      }
      if (!res.ok) return { verdict: 'error', error: `ollama HTTP ${res.status}` };
      const body = await res.json();
      return validateVerdict(body?.message?.content);
    },
  };
  return judge;
}

export function getJudge(name, options = {}) {
  if (name === 'fake') return createFakeJudge();
  if (name === 'claude-cli') return createClaudeCliJudge({ model: options.model ?? 'haiku', ...options.claude });
  if (name === 'ollama') return createOllamaJudge({ model: options.model, fetchImpl: options.fetchImpl });
  throw new Error(`Unknown judge "${name}" (expected none, fake, claude-cli or ollama)`);
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/** Canonical orientation: side "a" has the smaller hash. */
export function canonicalPair(a, b) {
  return a.hash <= b.hash ? { a, b, swapped: false } : { a: b, b: a, swapped: true };
}

const swapSuspect = (s) => ({ a: 'b', b: 'a' }[s] ?? s);

export function judgeCacheKey(a, b) {
  const c = canonicalPair(a, b);
  return sha256([c.a.hash, c.b.hash, c.a.path, c.b.path, PROMPT_VERSION].join('|'));
}

async function readJudgeCache(file) {
  const map = new Map();
  let text = '';
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const { k, v } = JSON.parse(line);
      map.set(k, v);
    } catch {
      // torn line from an interrupted run
    }
  }
  return { map, needsNewline: text.length > 0 && !text.endsWith('\n') };
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Judge sampled pairs ({ a, b, diff, textA, textB } with a/b chunk records), reusing the cache.
 * Pairs are sent in canonical orientation; suspect is mapped back to the sample's a/b.
 * @returns {Promise<{ verdicts: object[], calls: number, cached: number }>}
 */
export async function judgePairs(pairs, judge, { cacheDir, concurrency = 3, onProgress } = {}) {
  await mkdir(cacheDir, { recursive: true });
  const file = path.join(cacheDir, `${judge.name}-${judge.model.replace(/[^\w.-]+/g, '_')}.jsonl`);
  const { map: cache, needsNewline } = await readJudgeCache(file);
  let prefix = needsNewline ? '\n' : '';
  let cached = 0;
  let done = 0;
  let writes = Promise.resolve();
  const verdicts = await mapLimit(pairs, concurrency, async (p) => {
    const A = { ...p.chunkA, text: p.textA };
    const B = { ...p.chunkB, text: p.textB };
    const key = judgeCacheKey(A, B);
    const c = canonicalPair(A, B);
    let v = cache.get(key);
    if (v) {
      cached += 1;
    } else {
      const diff = c.swapped ? invertDiff(p.diff) : p.diff;
      v = await judge.judge({ a: c.a, b: c.b, diff });
      if (v.verdict !== 'error') {
        cache.set(key, v);
        const line = `${prefix}${JSON.stringify({ k: key, v })}\n`;
        prefix = '';
        writes = writes.then(() => appendFile(file, line));
      }
    }
    done += 1;
    onProgress?.(done, pairs.length);
    return c.swapped && v.verdict !== 'error' ? { ...v, suspect: swapSuspect(v.suspect) } : v;
  });
  await writes;
  return { verdicts, calls: judge.calls, cached };
}

/** A -> B diff seen from B: "+" and "-" swap. */
export function invertDiff(diff) {
  return String(diff).split('\n').map((l) => {
    if (l.startsWith('+ ')) return `- ${l.slice(2)}`;
    if (l.startsWith('- ')) return `+ ${l.slice(2)}`;
    return l;
  }).join('\n');
}
