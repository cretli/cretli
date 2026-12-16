// Realistic load run: generate the synthetic SQLite dataset into an owned temp directory, boot the
// server under test (server-entry.mjs), then drive the UI route profile, N WebSocket chat streams,
// 12 observe-mode Watcher ticks and batched decision resolves at the same time. Returns the report
// object; the CLI (scripts/perf-bench.mjs) prints and gates it.
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createBenchDirectory, bindBenchDataDir, generateSQLiteDataset, removeBenchDirectory, sessionId, chatId } from './dataset.mjs';
import { startBenchServer, signIn, timedRequest } from './server.mjs';
import { REPORT_SCHEMA, REQUIRED_ROUTES, summarizeRoute, summarizeServerMetrics, percentile } from './report.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Mode presets; every value can be overridden from the CLI. */
export const MODES = Object.freeze({
  quick: Object.freeze({ historyMb: 200, idleSeconds: 15, loadSeconds: 75, concurrency: 12, streams: 24 }),
  full: Object.freeze({ historyMb: 3072, idleSeconds: 30, loadSeconds: 540, concurrency: 16, streams: 48 }),
});

function gitRevision() {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim(); } catch { return ''; }
}

/** Replace the synthetic temp root in anything that leaves the run (stacks, attribution labels). */
function scrub(value, root) {
  return JSON.parse(JSON.stringify(value ?? null).split(root).join('<bench-root>'));
}

/**
 * @param {Record<string, any>} opts parsed CLI options (see scripts/perf-bench.mjs parseArgs)
 * @param {{ log?: (line: string) => void }} [io]
 */
export async function runBenchmark(opts, { log = console.log } = {}) {
  const owner = createBenchDirectory();
  const sockets = [];
  let server = null;
  let aborted = false;
  const abort = new AbortController();
  let abortSignal = '';
  const onSignal = (sig) => { aborted = true; abortSignal = String(sig || ''); abort.abort(); };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    // Bind before the generator loads any application module (lib/runtime-paths.js resolves once).
    bindBenchDataDir(owner);
    const genStart = Date.now();
    const dataset = await generateSQLiteDataset({
      dir: owner.dir, seed: opts.seed, chats: opts.chats, delegations: opts.delegations, decisions: opts.decisions,
      openDecisions: opts.openDecisions, todos: opts.todos, workspaces: opts.workspaces, historyMb: opts.historyMb,
      log: (line) => log(`dataset ${line}`),
    });
    log(`dataset ready in ${((Date.now() - genStart) / 1000).toFixed(1)} s`);
    const folders = dataset.folders;
    const scope = (w) => `workspaceFolder=${encodeURIComponent(folders[w])}`;

    server = await startBenchServer({ owner, workspaceFolder: folders[0], bootTimeoutSeconds: opts.bootTimeoutSeconds, logFile: opts.serverLog, signal: abort.signal });
    const { base, rpc } = server;
    const measured = { boot_ms: server.bootMs };
    log(`boot: ${server.bootMs} ms on ${base}`);
    const auth = await signIn(base);
    const call = (method, url, body, timeoutMs) => timedRequest(base, auth, method, url, body, timeoutMs);

    // Every Watcher in observe mode: it ticks and decides, but never starts an agent.
    for (let w = 0; w < folders.length; w += 1) {
      const res = await call('PATCH', `/api/workspace-watcher?${scope(w)}`, { workspaceFolder: folders[w], mode: 'observe', enabled: true });
      if (res.status !== 200 || res.json?.watcher?.mode !== 'observe') throw new Error(`watcher observe setup failed for workspace ${w}: HTTP ${res.status} ${JSON.stringify(res.json)?.slice(0, 300)}`);
    }

    // Chat streams: real WebSocket clients join SDK rooms; the server entry broadcasts synthetic deltas into them.
    const streamCount = Math.min(opts.streams, dataset.counts.chats);
    const sessions = Array.from({ length: streamCount }, (_, i) => ({ chatId: chatId(opts.seed, i), sessionKey: sessionId(opts.seed, i) }));
    const ws = { frames: 0, errors: 0, closedEarly: 0, framesBySession: Object.fromEntries(sessions.map((s) => [s.sessionKey, 0])) };
    let streaming = true;
    await Promise.all(sessions.map(({ sessionKey }) => new Promise((resolve, reject) => {
      const socket = new WebSocket(`${base.replace('http', 'ws')}/ws-agent-sdk?session=${sessionKey}`, { headers: { cookie: auth.cookie, origin: base } });
      sockets.push(socket);
      const timer = setTimeout(() => reject(new Error(`WebSocket open timeout for ${sessionKey}`)), 30_000);
      socket.once('open', () => { clearTimeout(timer); resolve(undefined); });
      socket.once('error', (error) => { clearTimeout(timer); ws.errors += 1; reject(error); });
      socket.on('close', () => { if (streaming) ws.closedEarly += 1; });
      socket.on('message', (raw) => {
        let message;
        try { message = JSON.parse(String(raw)); } catch { return; }
        if (message?.type === 'sdkEvent' && message.event?.type === 'text-delta') { ws.frames += 1; ws.framesBySession[sessionKey] += 1; }
        else if (message?.type === 'sdkError') ws.errors += 1;
      });
    })));
    const roomDeadline = Date.now() + 30_000;
    for (;;) {
      const { rooms } = await rpc('roomCount', { sessionKeys: sessions.map((s) => s.sessionKey) });
      if (rooms === sessions.length) break;
      if (Date.now() > roomDeadline) throw new Error(`only ${rooms}/${sessions.length} chat rooms opened`);
      await sleep(200);
    }

    const perf = async () => {
      const res = await call('GET', '/api/diagnostics/performance', undefined, 30_000);
      if (res.status !== 200 || !res.json?.storage_queue || !res.json?.loop_blocks) throw new Error(`server performance metrics unavailable: HTTP ${res.status}`);
      return scrub(res.json, owner.root);
    };

    await sleep(opts.idleSeconds * 1000);
    // The server samples every 10 s; wait (bounded) for the first sample so the idle window is never empty.
    let idle = await perf();
    for (let waited = 0; !Number.isFinite(idle.windows?.['1m']?.eventLoopDelayMs?.p99) && waited < 25_000; waited += 1000) {
      await sleep(1000);
      idle = await perf();
    }
    measured.idle_loop_p99_ms = idle.windows?.['1m']?.eventLoopDelayMs?.p99;
    measured.idle_elu = idle.windows?.['1m']?.elu;
    log(`idle ${opts.idleSeconds}s: loop p99 ${measured.idle_loop_p99_ms} ms, ELU ${measured.idle_elu}`);

    /** @type {Record<string, { times: number[], errors: number, statuses: Record<string, number>, lastError?: string }>} */
    const samples = Object.fromEntries(REQUIRED_ROUTES.map((route) => [route, { times: [], errors: 0, statuses: {} }]));
    const record = async (route, method, url, body, validate) => {
      const res = await call(method, url, body);
      const row = samples[route];
      row.times.push(res.ms);
      row.statuses[res.status] = (row.statuses[res.status] || 0) + 1;
      const bad = res.status < 200 || res.status >= 300 || res.json?.ok === false || (validate && !validate(res.json));
      if (bad) { row.errors += 1; row.lastError = `HTTP ${res.status} ${res.error || JSON.stringify(res.json)?.slice(0, 160) || ''}`; }
      return res;
    };

    const perWorkspaceChats = (w, n) => Array.from({ length: n }, (_, j) => chatId(opts.seed, w + j * folders.length)).filter((_, j) => w + j * folders.length < dataset.counts.chats);
    /** UI poll profile: what the Todo/Watcher/Decisions panels and the chat sidebar fetch. */
    /** @type {Array<[string, string, (w: number) => string, ((w: number) => any)?]>} */
    const profile = [
      ['GET /api/health', 'GET', () => '/api/health'],
      ['GET /api/workspace-watcher', 'GET', (w) => `/api/workspace-watcher?${scope(w)}`],
      ['GET /api/workspace-watcher/blocked', 'GET', (w) => `/api/workspace-watcher/blocked?${scope(w)}`],
      ['GET /api/decisions', 'GET', (w) => `/api/decisions?${scope(w)}`],
      ['POST /api/chats/history-batch', 'POST', () => '/api/chats/history-batch', (w) => ({ chats: perWorkspaceChats(w, 8).map((id) => ({ id, since: 0, limit: 50 })) })],
      ['GET /api/native-subagents/discovery', 'GET', (w) => `/api/native-subagents/discovery?${scope(w)}&parents=${perWorkspaceChats(w, 16).join(',')}`],
      ['GET /api/chats/:parentId/native-subagents', 'GET', (w) => `/api/chats/${chatId(opts.seed, w)}/native-subagents?${scope(w)}`],
      ['GET /api/chats/agent-states', 'GET', (w) => `/api/chats/agent-states?${scope(w)}`],
      ['GET /api/todos', 'GET', (w) => `/api/todos?${scope(w)}`],
      ['GET /api/chats', 'GET', (w) => `/api/chats?${scope(w)}`],
      ['GET /api/notifications', 'GET', () => '/api/notifications'],
    ];

    const started = Date.now();
    const deadline = started + opts.loadSeconds * 1000;
    const live = () => Date.now() < deadline && !aborted;
    const loop = async (fn, intervalMs, initialDelayMs = 0) => {
      await sleep(initialDelayMs);
      while (live()) {
        const t0 = Date.now();
        await fn();
        await sleep(Math.max(0, Math.min(intervalMs - (Date.now() - t0), deadline - Date.now())));
      }
    };

    await rpc('startStreams', { sessions, intervalMs: 100, persistEvery: 20 });
    if (opts.mode === 'full') await rpc('startBackground');
    log(`load ${opts.mode}: ${opts.loadSeconds} s, ${opts.concurrency} UI lanes, ${sessions.length} WS streams, ${folders.length} observe Watchers`);

    const tick = { actions: {}, byWorkspace: Array(folders.length).fill(0), agentStarts: 0 };
    const cards = { resolved: 0, attempted: 0 };
    const serverSnapshots = [idle];
    const jobs = [];
    // UI lanes: each lane walks the profile over the workspaces; the 250 ms pause models a client poll cadence.
    for (let lane = 0; lane < Math.max(1, opts.concurrency); lane += 1) {
      let step = lane;
      jobs.push(loop(async () => {
        const [route, method, url, body] = profile[step % profile.length];
        const w = Math.floor(step / profile.length) % folders.length;
        step += 1;
        await record(route, method, url(w), body?.(w));
      }, 250, lane * 20));
    }
    // 12 Watchers: one explicit tick per workspace every 5 s (on top of the server's own scheduler).
    folders.forEach((folder, w) => {
      jobs.push(loop(async () => {
        await record('POST /api/workspace-watcher/tick', 'POST', `/api/workspace-watcher/tick?${scope(w)}`, { workspaceFolder: folder }, (json) => {
          const kind = String(json?.tick?.decision?.kind || 'unknown');
          tick.actions[kind] = (tick.actions[kind] || 0) + 1;
          if (json?.started?.started === true) tick.agentStarts += 1;
          tick.byWorkspace[w] += 1;
          return json?.started?.started !== true;
        });
      }, 5000, w * 400));
    });
    // A human resolving open cards in series of 5, spread over the run.
    const openCards = [...dataset.openCards];
    const batches = Math.max(1, Math.ceil(openCards.length / 5));
    jobs.push(loop(async () => {
      const batch = openCards.splice(0, 5);
      for (const card of batch) {
        cards.attempted += 1;
        // Pull the list first, as the panel does before a click.
        await record('GET /api/decisions', 'GET', `/api/decisions?workspaceFolder=${encodeURIComponent(card.workspaceFolder)}`);
        const res = await record('POST /api/decisions/:id', 'POST', `/api/decisions/${card.id}?workspaceFolder=${encodeURIComponent(card.workspaceFolder)}`,
          { workspaceFolder: card.workspaceFolder, optionId: 'reject', expectedRevision: card.revision, detailsOpened: true, openedMs: 1500, reason: 'Synthetic benchmark rejection.' },
          (json) => json?.ok === true);
        if (res.status === 200 && res.json?.ok) cards.resolved += 1;
      }
    }, Math.max(1000, Math.floor((opts.loadSeconds * 1000) / (batches + 1))), 2000));
    // Server-side metrics every 10 s (the server samples on the same cadence).
    jobs.push(loop(async () => { serverSnapshots.push(await perf()); }, 10_000, 10_000));

    await Promise.all(jobs);
    if (aborted) throw new Error(`benchmark interrupted by ${abortSignal || 'a signal'}`);
    streaming = false;
    const streamStats = (await rpc('stopStreams', {}, 180_000)).stats;
    const background = opts.mode === 'full' ? (await rpc('awaitBackground', {}, 30 * 60_000)).background : [];
    const final = await perf();
    serverSnapshots.push(final);
    const durationMs = Date.now() - started;

    const routes = Object.fromEntries(Object.entries(samples).map(([route, row]) => [route, summarizeRoute(row)]));
    const all = Object.values(samples);
    const total = all.reduce((n, row) => n + row.times.length, 0);
    measured.load_latency_p99_ms = Math.round(percentile(samples['GET /api/health'].times, 99) * 10) / 10;
    measured.load_loop_p99_ms = final.windows?.['1m']?.eventLoopDelayMs?.p99;
    measured.load_error_rate = all.reduce((n, row) => n + row.errors, 0) / Math.max(1, total);

    const failures = [];
    if (!ws.frames || ws.errors || ws.closedEarly || Object.values(ws.framesBySession).some((n) => !n)) failures.push('websocket streams incomplete or failed');
    // A missing room means the stream was not exercised; persist errors under load are a measured result
    // (e.g. storage queue expiry), reported in workload.websocket.driver, not a broken run.
    if (streamStats.roomsMissing) failures.push(`stream driver: ${streamStats.roomsMissing} broadcasts found no room`);
    if (tick.byWorkspace.some((n) => !n)) failures.push('a Watcher never ticked');
    if (tick.agentStarts) failures.push(`observe Watchers started ${tick.agentStarts} agent(s)`);
    if (opts.mode === 'full' && background.some((job) => !job.ok)) failures.push('background retention or backup failed');
    for (const [route, row] of Object.entries(routes)) if (!row.count) failures.push(`no samples for ${route}`);

    return {
      schema: REPORT_SCHEMA,
      generatedAt: new Date().toISOString(),
      mode: opts.mode,
      seed: opts.seed,
      materialRevision: gitRevision(),
      environment: { node: process.version, platform: os.platform(), arch: os.arch(), cpu: os.cpus()[0]?.model || '', cpus: os.cpus().length, memoryBytes: os.totalmem() },
      parameters: {
        chats: opts.chats, delegations: opts.delegations, decisions: opts.decisions, openDecisions: opts.openDecisions, todos: opts.todos,
        workspaces: opts.workspaces, historyMb: opts.historyMb, idleSeconds: opts.idleSeconds, loadSeconds: opts.loadSeconds,
        concurrency: opts.concurrency, streams: streamCount,
      },
      dataset: { counts: dataset.counts, historyPerChat: dataset.historyPerChat, generationMs: dataset.generationMs },
      durationMs,
      measured,
      routes,
      server: summarizeServerMetrics(serverSnapshots),
      workload: {
        requests: total,
        websocket: { streams: sessions.length, framesReceived: ws.frames, errors: ws.errors, closedEarly: ws.closedEarly, driver: streamStats },
        watchers: { count: folders.length, mode: 'observe', ticksByWorkspace: tick.byWorkspace, decisions: tick.actions, agentStarts: tick.agentStarts },
        decisionCards: { open: dataset.counts.openDecisions, attempted: cards.attempted, resolved: cards.resolved },
        background,
        failures,
      },
      limitations: [
        'Synthetic deltas pass through the production broadcastRoom and WebSocket path; no model or agent runs.',
        'Native subagents scan synthetic chats without private harness transcripts.',
        'Client-side latency includes local loopback only; p99 with fewer than ~1000 samples is indicative.',
      ],
    };
  } finally {
    for (const socket of sockets) { try { socket.terminate(); } catch { /* already closed */ } }
    if (server) await server.stop();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    if (opts.keep) log(`kept ${owner.root}`);
    else removeBenchDirectory(owner);
  }
}
