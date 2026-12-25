#!/usr/bin/env node
/**
 * End-to-end latency of `GET /api/chats` while the event loop is busy.
 *
 * Runs the real route behind the same `compression()` setup as `server.js`, on a
 * synthetic chat store in a private temporary directory (never `data/`). The
 * server process also runs a seeded interference load (see `startInterference`,
 * about 70% busy by construction) and a chat write every 2 s, so the store
 * revision changes during the run. The client runs in a child process and is not
 * slowed down by the blocks.
 *
 * The load is a model: the benchmark shows how a large response depends on
 * event-loop iterations, it does not reproduce latencies seen on a live server.
 *
 * Reported per variant: client total time, server time until the body is handed
 * to `res` (`handler`), time from there until `finish` (`send`: compression and
 * socket writes), and wire size.
 *
 * Usage: node scripts/chats-list-latency-bench.mjs [--samples 30] [--load saturated|spaced|none] [--compression server|default]
 *          [--live 3900] [--archived 14600]
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import zlib from 'node:zlib';

const args = process.argv.slice(2);
/** @param {string} name @param {string} fallback */
function option(name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
}
const SAMPLES = Number(option('--samples', '30'));
const LOAD = option('--load', 'saturated');
/** `default` = plain `compression()` (the state before the larger output buffer). */
const COMPRESSION = option('--compression', 'server');
const LIVE = Number(option('--live', '3900'));
const ARCHIVED = Number(option('--archived', '14600'));
const WINDOW_WORKSPACE = '/work/projects/main.code-workspace';

const VARIANTS = {
  live: '/api/chats',
  window: `/api/chats?includeArchived=1&archiveWorkspace=${encodeURIComponent(WINDOW_WORKSPACE)}`,
};

/** @param {number[]} samples */
function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p) => Math.round(sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]);
  return { p50: at(50), p95: at(95), max: Math.round(sorted.at(-1)) };
}

/** One GET that drains and decodes the body, like a browser. */
function get(port, url) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    http.get({ host: '127.0.0.1', port, path: url, headers: { 'accept-encoding': 'gzip, deflate, br' } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const ms = performance.now() - started;
        const wire = Buffer.concat(chunks);
        const encoding = res.headers['content-encoding'];
        const body = encoding === 'br' ? zlib.brotliDecompressSync(wire)
          : encoding === 'gzip' ? zlib.gunzipSync(wire) : wire;
        resolve({ ms, wire: wire.length, raw: body.length, rows: JSON.parse(body.toString('utf8')).chats.length, encoding });
      });
      res.on('error', reject);
    }).on('error', reject);
  });
}

/** Child process: sequential requests at random offsets, alternating the two variants. */
async function runClient(port) {
  const out = {};
  // Seeded pauses between requests. Without them a fast response is followed at
  // once by the next one, so idle phases of the load are sampled far more often
  // than busy ones and the percentiles are not comparable between runs.
  const pause = mulberry32(99);
  for (let i = 0; i < SAMPLES; i += 1) {
    for (const [name, url] of Object.entries(VARIANTS)) {
      await new Promise((resolve) => setTimeout(resolve, pause() * 1500));
      const result = await get(port, url);
      (out[name] ??= []).push(result);
    }
  }
  process.stdout.write(JSON.stringify(out));
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fakeUuid(rand) {
  const hex = () => Math.floor(rand() * 0x10000).toString(16).padStart(4, '0');
  return `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-8${hex().slice(1)}-${hex()}${hex()}${hex()}`;
}

/** Fictional rows modelled on a delegation-heavy chat list. */
function buildChats() {
  const rand = mulberry32(20261220);
  const words = ['fix', 'review', 'server', 'sidebar', 'build', 'plan', 'worktree', 'android', 'limit', 'sync', 'agent', 'test'];
  const transports = ['claude', 'codex', 'sdk', 'opencode', 'deepseek', 'qwen', 'codebuddy'];
  const chats = [];
  for (let i = 0; i < LIVE + ARCHIVED; i += 1) {
    const archived = i >= LIVE;
    const main = rand() < 0.57;
    const at = new Date(1.75e12 + i * 60000).toISOString();
    const title = Array.from({ length: 7 }, () => words[Math.floor(rand() * words.length)]).join(' ');
    const chat = {
      id: fakeUuid(rand),
      title,
      titleSource: 'auto',
      cursorSessionId: fakeUuid(rand),
      agentTransport: transports[Math.floor(rand() * transports.length)],
      workspaceFile: main ? WINDOW_WORKSPACE : `/work/projects/other-${i % 8}.code-workspace`,
      workspaceFolder: main ? '/work/repos/main' : `/work/repos/other-${i % 8}`,
      executionFolder: `/work/.worktrees/main/t-${fakeUuid(rand)}`,
      model: 'fixture/model::effort=medium',
      createdAt: at,
      updatedAt: at,
      lastActivityAt: at,
      credentialProfileId: `profile:${fakeUuid(rand)}`,
      credentialProfileGeneration: 1,
    };
    if (archived) chat.archivedAt = at;
    if (rand() < 0.6) {
      chat.delegationParentChatId = fakeUuid(rand);
      chat.delegationId = fakeUuid(rand);
      chat.todoId = fakeUuid(rand);
    }
    if (rand() < 0.5) chat.forkParentChatId = fakeUuid(rand);
    chats.push(chat);
  }
  return chats;
}

/**
 * Seeded event-loop interference with two shapes:
 * - `spaced`: one block, then an idle gap. Pending I/O is all drained in the gap.
 * - `saturated`: 2 s bursts of back-to-back blocks (one per loop iteration, as
 *   with a queue of busy callbacks), then 0.8 s idle. A response that needs many
 *   loop iterations pays one block per iteration.
 * Both are about 70% busy by construction.
 */
function startInterference(shape) {
  const rand = mulberry32(7);
  let stopped = false;
  let burstEndsAt = performance.now() + 2000;
  const spin = () => {
    const roll = rand();
    const ms = roll < 0.002 ? 1500 : roll < 0.08 ? 150 : 20;
    const end = performance.now() + ms;
    while (performance.now() < end);
    return ms;
  };
  const next = () => {
    if (stopped) return;
    const ms = spin();
    if (shape === 'spaced') setTimeout(next, ms * 0.4);
    else if (performance.now() < burstEndsAt) setImmediate(next);
    else {
      setTimeout(() => {
        burstEndsAt = performance.now() + 2000;
        next();
      }, 800);
    }
  };
  setTimeout(next, 10);
  return () => { stopped = true; };
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-chats-latency-'));
  process.env.CRETLI_DATA_DIR = dataDir;
  process.env.CURSOR_REMOTE_DATA_DIR = dataDir;
  let stopLoad = () => {};
  let writer = null;
  let server = null;
  try {
    const chats = buildChats();
    fs.writeFileSync(path.join(dataDir, 'chats.json'), JSON.stringify({ chats }, null, 2));
    const { default: express } = await import('express');
    const { default: compression } = await import('compression');
    const { registerChatsRoutes } = await import('../lib/routes/chats-routes.js');
    const { updateChatAsync, peekChatsAsync } = await import('../lib/persist/chats-persist.js');
    const app = express();
    const timings = new Map();
    // Registered before compression so it sees the writes that reach the socket:
    // each one needs its own event-loop iteration.
    app.use((req, res, next) => {
      const write = res.write;
      res.wireWrites = 0;
      res.write = function countedWrite(...writeArgs) {
        res.wireWrites += 1;
        return write.apply(this, writeArgs);
      };
      next();
    });
    const { compressionOptions } = await import('../lib/http-compression.js');
    app.use(compression(COMPRESSION === 'default' ? {} : compressionOptions()));
    app.use((req, res, next) => {
      const started = performance.now();
      let ready = 0;
      const end = res.end;
      res.end = function patchedEnd(...endArgs) {
        ready ||= performance.now();
        return end.apply(this, endArgs);
      };
      res.on('finish', () => {
        const key = req.url.includes('includeArchived') ? 'window' : 'live';
        (timings.get(key) || timings.set(key, []).get(key)).push({
          handler: ready - started, send: performance.now() - ready, writes: res.wireWrites,
        });
      });
      next();
    });
    registerChatsRoutes(app, { dataDir, agentSessions: new Map(), widgetChatListScope: () => true });
    await peekChatsAsync();
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    if (LOAD !== 'none') {
      stopLoad = startInterference(LOAD);
      let tick = 0;
      writer = setInterval(() => {
        void updateChatAsync(chats[tick++ % LIVE].id, { title: `renamed ${tick}` });
      }, 2000);
    }
    const child = spawn(process.execPath, [
      fileURLToPath(import.meta.url), '--client', String(server.address().port), '--samples', String(SAMPLES),
    ], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    const code = await new Promise((resolve) => child.on('close', resolve));
    if (code !== 0) throw new Error(`client exited with ${code}`);
    const results = JSON.parse(out);
    console.log(JSON.stringify({ node: process.version, load: LOAD, compression: COMPRESSION, samples: SAMPLES, live: LIVE, archived: ARCHIVED }));
    for (const [name, rows] of Object.entries(results)) {
      const server_ = timings.get(name) || [];
      console.log(name, JSON.stringify({
        rows: rows[0].rows,
        rawMB: Number((rows[0].raw / 1e6).toFixed(2)),
        wireKB: Math.round(rows[0].wire / 1000),
        encoding: rows[0].encoding,
        totalMs: stats(rows.map((row) => row.ms)),
        handlerMs: stats(server_.map((row) => row.handler)),
        sendMs: stats(server_.map((row) => row.send)),
        wireWrites: stats(server_.map((row) => row.writes)).p50,
        over10s: rows.filter((row) => row.ms > 10000).length,
      }));
    }
  } finally {
    stopLoad();
    clearInterval(writer);
    server?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

if (args[0] === '--client') {
  await runClient(Number(args[1]));
} else {
  await main();
  // Route modules start unref-less background helpers; the measurement is done.
  process.exit(0);
}
