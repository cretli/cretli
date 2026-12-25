import { spawn, execFileSync, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import { windowsHelperEnv } from './windows-env.js';
import { detectVideo, videoStatus, startVideo, videoSize, videoBitrate } from './video.js';
import { createLinuxVideo } from './video-linux.js';
import { secureStatus, secureToken } from './secure.js';
import { linuxDesktopEnv, linuxPlatform, linuxSessionAvailable } from './linux-env.js';
import { createLinuxPortalTokenStore } from './linux-portal.js';
import { getAccessibilitySwitch } from './accessibility.js';
import { launchDesktopOverlay } from './overlay.js';

const DISPLAY_ERRORS = new Set(['unsupported-resolution', 'display-change-failed', 'invalid-display', 'display-unavailable', 'virtual-display-required', 'display-recovery-unavailable']);
/** Helper replies that leave the helper healthy, so the session survives them. */
const RECOVERABLE_ERRORS = new Set([...DISPLAY_ERRORS, 'desktop-unavailable', 'clipboard-failed', 'input-failed', 'invalid-input', 'control-disabled']);
const HELPER_CODES = new Set([...RECOVERABLE_ERRORS, 'consent-required']);
const STARTUP_TIMEOUT_MS = 30000;
// Linux: the helper gives the portal dialog 60 s; both limits below must outlast it.
const LINUX_STARTUP_TIMEOUT_MS = 75000;
const LINUX_START_LEASE_MS = 90000;
const SUPPORT_CACHE_MS = 5000;
const COMMAND_TIMEOUT_MS = 12000;
const MAX_QUEUED = 48;
export const MAX_TEXT = 4096;
export const MAX_CLIPBOARD = 65536;
const KEYS = new Set([
  8, 9, 13, 16, 17, 18, 27, 32, 33, 34, 35, 36, 37, 38, 39, 40, 45, 46, 91, 93,
  ...Array.from({ length: 10 }, (_, i) => i + 48), ...Array.from({ length: 26 }, (_, i) => i + 65),
  ...Array.from({ length: 16 }, (_, i) => i + 96), ...Array.from({ length: 12 }, (_, i) => i + 112),
  186, 187, 188, 189, 190, 191, 192, 219, 220, 221, 222,
]);

export const failure = (code, status = 400) => Object.assign(new Error(code), { code, status });

/** Accept only bounded desktop events, never executable text or arbitrary Win32 messages. */
export function validateInput(event) {
  if (!event || typeof event !== 'object') throw failure('invalid-input');
  if (event.type === 'release') return { type: 'release' };
  if (event.type === 'text' && typeof event.text === 'string' && event.text.length > 0 && event.text.length <= MAX_TEXT) {
    return { type: 'text', text: event.text };
  }
  if (event.type === 'key' && Number.isInteger(event.key) && KEYS.has(event.key) && typeof event.down === 'boolean') {
    return { type: 'key', key: event.key, down: event.down };
  }
  if (event.type === 'pointer' && Number.isFinite(event.x) && Number.isFinite(event.y) && event.x >= 0 && event.x <= 1 && event.y >= 0 && event.y <= 1 && ['move', 'down', 'up', 'wheel'].includes(event.action) && [0, 2].includes(event.button ?? 0)) {
    return { type: 'pointer', x: event.x, y: event.y, action: event.action, button: event.button ?? 0, delta: Math.sign(Number(event.delta) || 0) * 120 };
  }
  throw failure('invalid-input');
}

/** Longest edge of a picture: two 1920 px monitors side by side stay sharp. */
const MAX_EDGE = 3840;
/** Bounded capture settings: JPEG quality and the longest edge of the scaled frame. */
export function validateFrameOptions(value = {}) {
  const quality = Number.isInteger(value?.quality) ? Math.max(20, Math.min(95, value.quality)) : 70;
  const maxSize = Number.isInteger(value?.maxSize) ? Math.max(480, Math.min(MAX_EDGE, value.maxSize)) : 1280;
  return { quality, maxSize, force: value?.force === true };
}

/** Stream pacing: fps 0 means "as fast as credits allow"; format picks JPEG or hardware H.264. */
export function validateStreamSettings(value = {}) {
  const { quality, maxSize } = validateFrameOptions(value);
  const fps = Number.isInteger(value?.fps) ? Math.max(0, Math.min(60, value.fps)) : 0;
  return { fps, quality, maxSize, format: value?.format === 'h264' ? 'h264' : 'jpeg' };
}

/**
 * H.264 congestion: deltas are dropped (until the next keyframe) only when the socket really
 * backs up, i.e. more than this much encoded video waits unsent. Counting page acks instead
 * stalled hardware decoders that legitimately hold several frames before the first output.
 */
const VIDEO_BACKLOG_MS = 250;
const VIDEO_BACKLOG_MIN_BYTES = 192 * 1024;
const CURSOR_POLL_MS = 120;
/** Observer picture of an agent session: a modest JPEG, a few frames per second; the watcher may ask within these limits. */
const OBSERVE_FPS = 2.5;
const OBSERVE_MAX_FPS = 30;
const OBSERVE_QUALITY = 55;
const OBSERVE_MAX_SIZE = 1280;
const OBSERVE_BACKLOG_BYTES = 512 * 1024;
const MAX_OBSERVERS = 3;

/** @param {any} value Picture settings of one watcher; anything unusable falls back to the modest default. */
function observeOptions(value) {
  const { quality, maxSize } = validateFrameOptions({
    quality: Number.isInteger(value?.quality) ? value.quality : OBSERVE_QUALITY,
    maxSize: Number.isInteger(value?.maxSize) ? value.maxSize : OBSERVE_MAX_SIZE,
  });
  return { quality, maxSize, fps: Number.isFinite(value?.fps) ? Math.max(1, Math.min(OBSERVE_MAX_FPS, value.fps)) : OBSERVE_FPS };
}

/**
 * Monitors as fractions of the shared picture, so a watcher can crop to one without touching the agent's view.
 * Empty when there is only one or when the picture already shows a single monitor.
 * @param {any} display
 */
export function monitorRegions(display) {
  const list = Array.isArray(display?.monitors) && !display.monitor ? display.monitors : [];
  const width = Math.max(0, ...list.map((m) => m.x + m.width)), height = Math.max(0, ...list.map((m) => m.y + m.height));
  if (list.length < 2 || !(width > 0 && height > 0)) return [];
  return list.map((m) => ({ id: String(m.id), x: m.x / width, y: m.y / height, w: m.width / width, h: m.height / height }));
}

/** Reject arbitrary device paths and unsupported-size requests before reaching Windows. */
export function validateDisplaySelection(value) {
  if (!value || !['primary', 'virtual'].includes(value.target) || typeof value.device !== 'string' || !/^\\\\\.\\DISPLAY\d+$/.test(value.device)
      || !Number.isInteger(value.width) || !Number.isInteger(value.height) || value.width < 320 || value.height < 320
      || value.width > 7680 || value.height > 7680 || value.width * value.height > 16777216) throw failure('invalid-display');
  return { target: value.target, device: value.device, width: value.width, height: value.height };
}

/** HTTP status of a helper error reply. */
const replyStatus = (code) => (DISPLAY_ERRORS.has(code) ? 400 : code === 'desktop-unavailable' ? 423 : code === 'consent-required' ? 409 : 502);

/**
 * JSON-lines channel over a helper child process, shared by the Windows and Linux helpers.
 * Commands are pipelined: the helper answers strictly in order, so replies are matched FIFO.
 * `startupLimit` bounds the first reply; `startupTimeoutCode` is what that timeout means.
 * @param {any} child
 * @param {{ log: any, label: string, startupLimit: number, startupTimeoutCode?: string, intercept?: (event: any) => boolean }} options
 */
function helperChannel(child, { log, label, startupLimit, startupTimeoutCode = 'helper-timeout', intercept }) {
  const queue = [];
  let buffer = '', stderr = '', closed = null, replied = false;
  /** @type {((event: any) => void) | null} */
  let onEvent = null;
  // Keep the end of stderr so a failed start explains itself in the server log.
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  const drain = (code) => {
    for (const job of queue.splice(0)) { clearTimeout(job.timer); job.reject(failure(code, replyStatus(code))); }
  };
  const fail = (code, detail) => {
    if (closed) return;
    closed = code;
    const tail = stderr.trim().split(/\r?\n/).slice(-6).join(' | ');
    log.warn?.(`[desktop] ${label} ${code}${detail ? ` (${detail})` : ''}${replied ? '' : ' before its first reply'}${tail ? `: ${tail}` : ''}`);
    drain(code);
  };
  child.on('error', (/** @type {NodeJS.ErrnoException} */ err) => fail(err.code === 'ENOENT' ? 'helper-missing' : 'helper-unavailable', err.code || err.message));
  child.on('exit', (code, signal) => fail(replied ? 'helper-exited' : 'helper-unavailable', signal || `exit ${code}`));
  // A helper closed on purpose may quit without answering; no caller is left waiting.
  child.on('close', () => drain('helper-unavailable'));
  child.stdin.on('error', () => fail('helper-unavailable', 'stdin closed'));
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    if (buffer.length > 16 * 1024 * 1024) { fail('helper-response', 'oversized reply'); child.kill(); return; }
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      let reply = null;
      try { reply = JSON.parse(line); } catch { reply = null; }
      // Stream events are unsolicited and never consume a queued reply.
      if (reply && typeof reply.ev === 'string') {
        if (reply.ev === 'sharing-ended') log.warn?.(`[desktop] ${label} sharing-ended: ${JSON.stringify(reply.info || {}).slice(0, 600)}`);
        try { if (!intercept?.(reply)) onEvent?.(reply); } catch (err) { log.warn?.(`[desktop] ${label} event failed: ${err?.code || err?.message || err}`); }
        continue;
      }
      const job = queue.shift();
      if (!job) continue;
      clearTimeout(job.timer);
      replied = true;
      // The head of the queue starts executing now; give it a fresh timeout.
      if (queue[0]) armTimeout(queue[0]);
      try {
        if (!reply) throw new Error('helper-response');
        if (!reply.ok) {
          const code = HELPER_CODES.has(reply.code) ? reply.code : 'capture-failed';
          const error = failure(code, replyStatus(code));
          if (code === 'desktop-unavailable' && ['screen-locked', 'stream-lost', 'sharing-ended'].includes(reply.reason)) {
            Object.assign(error, { reason: reply.reason });
          }
          job.reject(error);
        } else job.resolve(reply);
      } catch { job.reject(failure('helper-response', 502)); }
    }
  });
  function armTimeout(job) {
    clearTimeout(job.timer);
    job.timer = setTimeout(() => {
      fail(replied ? 'helper-timeout' : startupTimeoutCode, `${job.type} took over ${job.limit / 1000}s`);
      child.kill();
    }, job.limit);
    job.timer.unref?.();
  }
  return {
    /** @param {((event: any) => void) | null} listener */
    onEvent(listener) { onEvent = listener; },
    call(command) {
      if (closed) return Promise.reject(failure(closed === 'helper-missing' || closed === 'consent-required' ? closed : 'helper-unavailable', closed === 'consent-required' ? 409 : 502));
      if (queue.length >= MAX_QUEUED) return Promise.reject(failure('desktop-busy', 409));
      return new Promise((resolve, reject) => {
        const job = { resolve, reject, timer: null, type: command.type, limit: replied ? COMMAND_TIMEOUT_MS : startupLimit };
        queue.push(job);
        if (queue.length === 1) armTimeout(job);
        child.stdin.write(JSON.stringify(command) + '\n', (err) => { if (err) fail('helper-unavailable', 'write failed'); });
      });
    },
    close() {
      return new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode) { resolve(undefined); return; }
        child.once('close', () => { clearTimeout(timer); resolve(undefined); });
        const timer = setTimeout(() => child.kill(), 8000); timer.unref?.();
        closed = closed || 'closed';
        child.stdin.end();
      });
    },
  };
}

/**
 * A single private stdio channel; the helper never opens a network listener.
 * With relay=true the channel goes through cretli-desktop-relay.ps1 to the cretli-desktopd service,
 * which runs the same helper as SYSTEM in the user's session (UAC prompts and lock screen visible).
 * The service accepts the connection only when its first line is Cretli's token; it travels over
 * stdin, never on a command line other processes could read.
 * @param {{ log?: any, relay?: boolean, token?: string | null }} [options]
 */
export function launchDesktopHelper({ log = console, relay = false, token = null } = {}) {
  let script = fileURLToPath(new URL(`../../scripts/windows/${relay ? 'cretli-desktop-relay.ps1' : 'cretli-desktop.ps1'}`, import.meta.url));
  if (process.platform !== 'win32') script = execFileSync('wslpath', ['-w', script], { encoding: 'utf8', timeout: 3000 }).trim();
  const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], { windowsHide: true, env: windowsHelperEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
  const channel = helperChannel(child, { log, label: relay ? 'service helper' : 'helper', startupLimit: STARTUP_TIMEOUT_MS });
  if (relay && token) child.stdin.write(`${token}\n`);
  return channel;
}

/**
 * Launch the Linux portal helper. The one-time restore token goes to the helper as its first stdin
 * line (never argv), and every `portal-token` event replaces it here, before any stream listener.
 * @param {{ log?: any, tokenStore?: { read: () => string | null, write: (token: string | null) => void }, spawnImpl?: typeof spawn, env?: NodeJS.ProcessEnv }} [options]
 */
export function launchLinuxDesktopHelper({ log = console, tokenStore = createLinuxPortalTokenStore(), spawnImpl = spawn, env = linuxDesktopEnv() } = {}) {
  const script = fileURLToPath(new URL('../../scripts/linux/cretli-desktop.py', import.meta.url));
  const child = spawnImpl('python3', [script], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const channel = helperChannel(child, {
    log,
    label: 'linux helper',
    startupLimit: LINUX_STARTUP_TIMEOUT_MS,
    // The only long wait before the first reply is the portal dialog at the computer.
    startupTimeoutCode: 'consent-required',
    intercept(event) {
      if (event.ev !== 'portal-token') return false;
      tokenStore.write(typeof event.token === 'string' && event.token ? event.token : null);
      return true;
    },
  });
  const token = tokenStore.read();
  if (token) child.stdin.write(JSON.stringify({ portal_token: token }) + '\n');
  return channel;
}

/** Launch the fixed vendor setup workflow in a visible Windows window. */
export async function launchVirtualDisplaySetup(width, height) {
  let script = fileURLToPath(new URL('../../scripts/windows/start-cretli-display-setup.ps1', import.meta.url));
  if (process.platform !== 'win32') script = execFileSync('wslpath', ['-w', script], { encoding: 'utf8', timeout: 3000 }).trim();
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-PhoneWidth', String(width), '-PhoneHeight', String(height)],
      { env: windowsHelperEnv(), windowsHide: true, timeout: 12000, maxBuffer: 8192 }, (err) => err ? reject(failure('virtual-setup-failed', 502)) : resolve({ started: true }));
  });
}

/**
 * @typedef {{ kind: 'jpeg' | 'h264', key: boolean, seq: number, timestamp: number, data: Buffer, cursorX: number, cursorY: number }} DesktopFrame
 * @typedef {{ frame: (frame: DesktopFrame) => void, state: (state: string) => void,
 *   video?: (config: { codec: string, description: string, width: number, height: number, encoder: string }) => void,
 *   cursor?: (x: number, y: number) => void, monitors?: (monitors: any[]) => void, action?: (action: any) => void, backlog?: () => number, desktop?: (name: string) => void }} DesktopSink
 */

/**
 * Linux-only seams: the availability probe, token storage and process spawn.
 * @typedef {{ supported?: () => boolean, envOptions?: Parameters<typeof linuxSessionAvailable>[0],
 *   tokenStore?: ReturnType<typeof createLinuxPortalTokenStore>, spawn?: typeof spawn,
 *   accessibility?: { enable: () => Promise<unknown>, restore: () => Promise<unknown> },
 *   overlay?: (options: { area: number[], view: boolean, onStop: () => void, log?: any }) => { act: (action: any) => number, paused: (value: boolean) => void, close: () => void } }} LinuxOptions
 */

/**
 * What the service needs from the H.264 module of either platform.
 * @typedef {{ status: () => ({ available: boolean, encoder?: string, reason?: string } | null),
 *   detect: () => Promise<{ available: boolean, ffmpeg?: string, encoder?: string, reason?: string }>,
 *   start: (options: any, on: Parameters<typeof startVideo>[1]) => { stop: () => void } }} VideoModule
 */

/**
 * One controller at a time, with a short renewable lease and a hard session limit.
 * A client that goes to the background may ask for a longer lease; the server then keeps the
 * helper alive itself, because hidden mobile tabs are throttled or frozen.
 */
export function createDesktopService({
  enabled = process.env.CRETLI_DESKTOP_ENABLED === '1',
  supported = undefined,
  platform = 'windows',
  linux = /** @type {LinuxOptions} */ ({}),
  launch = launchDesktopHelper, setup = launchVirtualDisplaySetup, now = Date.now,
  leaseMs = 15000, maxSessionMs = 30 * 60 * 1000, maxBackgroundMs = 15 * 60 * 1000, helperPingMs = 10000,
  log = console,
  video = /** @type {VideoModule} */ (platform === 'linux' ? createLinuxVideo({ log }) : { detect: detectVideo, status: videoStatus, start: startVideo }),
  // A fake launcher (tests) never looks at the real Windows service.
  secure = launch === launchDesktopHelper ? { status: secureStatus, token: secureToken } : { status: () => ({ installed: false, current: null, outdated: [], enabled: false }), token: () => null },
} = {}) {
  const linuxMode = platform === 'linux';
  /** @type {{ at: number, value: boolean } | null} */
  let supportCache = null;
  // Re-evaluated on demand: the graphical login may happen long after the server started.
  const currentSupported = () => {
    if (supported !== undefined) return supported === true;
    if (!linuxMode) return process.platform === 'win32' || /microsoft/i.test(os.release());
    if (!supportCache || now() - supportCache.at >= SUPPORT_CACHE_MS) {
      supportCache = { at: now(), value: Boolean(linux.supported ? linux.supported() : linuxSessionAvailable(linux.envOptions)) };
    }
    return supportCache.value;
  };
  const nativePortal = linuxMode && launch === launchDesktopHelper;
  // A fake launcher (tests) never changes a setting of the real desktop.
  const accessibility = linux.accessibility || (nativePortal ? getAccessibilitySwitch() : null);
  const launchOverlay = linux.overlay || (nativePortal ? launchDesktopOverlay : null);
  if (nativePortal) {
    launch = () => launchLinuxDesktopHelper({ log, tokenStore: linux.tokenStore, spawnImpl: linux.spawn });
  }
  let session = null, closing = null;
  let startSeq = 0, reservation = null;
  /** @type {Set<(info: { owner: string, id: string, agent: boolean, reason: string }) => void>} */
  const endListeners = new Set();
  /** @type {Set<() => void>} */
  const displayListeners = new Set();
  const displayChanged = () => { for (const listener of [...displayListeners]) { try { listener(); } catch { /* A listener must not break display changes. */ } } };
  let setupStartedAt = -Infinity;
  /** Video availability is probed once in the background; null means "not known yet". */
  function videoInfo() {
    const v = video.status();
    if (!v && enabled && currentSupported()) void video.detect();
    return v ? { available: v.available, encoder: v.encoder || null, reason: v.reason || null } : { available: null, encoder: null, reason: null };
  }
  function secureInfo(owner) {
    if (linuxMode || !enabled || !currentSupported()) return { installed: false, current: null, enabled: false, active: false };
    const st = secure.status();
    return { installed: st.installed, current: st.current, enabled: st.enabled === true, active: session?.owner === owner && session?.system === true };
  }
  const status = (owner) => ({ session: session || reservation ? (session?.owner === owner || reservation?.owner === owner ? 'own' : 'other') : 'none', enabled, supported: currentSupported(), platform, stream: true, video: videoInfo(), secure: secureInfo(owner), maxBackgroundMinutes: Math.floor(maxBackgroundMs / 60000), maxSessionMinutes: Math.floor(maxSessionMs / 60000) });
  function stopVideo(s) {
    const state = s?.video;
    if (!state) return;
    s.video = null;
    clearInterval(state.cursorTimer);
    state.process?.stop();
  }
  function stop(reason = 'stopped') {
    const previous = session; session = null;
    if (previous) {
      clearTimeout(previous.timer); clearInterval(previous.pinger);
      stopVideo(previous);
      try { previous.sink?.state('closed'); } catch { /* The socket may already be gone. */ }
      previous.sink = null;
      closeObservers(previous);
      if (previous.accessible) void accessibility?.restore();
      previous.overlay?.close();
      const result = previous.helper?.close();
      if (result?.then) { const pending = Promise.resolve(result); closing = pending; pending.finally(() => { if (closing === pending) closing = null; }); }
      // Listeners learn the session ended; for an agent session this is the "helper is gone" signal.
      for (const listener of [...endListeners]) {
        try { listener({ owner: previous.owner, id: previous.id, agent: previous.agent === true, reason }); } catch { /* A listener must not break stop(). */ }
      }
    }
  }
  // An agent session is kept alive by the server until its consent ends (never longer than maxSessionMs).
  function arm(s, ms = leaseMs) {
    clearTimeout(s.timer);
    if (s.agent) ms = Math.max(0, Math.min(s.agentUntil - now(), maxSessionMs - (now() - s.started)));
    s.timer = setTimeout(() => stop(s.agent ? 'expired' : 'stopped'), ms); s.timer.unref?.();
  }
  // An agent session keeps its server-side keepalive for the whole consent; only a browser session swaps it for the lease.
  function foreground(s) { if (s.agent) { s.background = false; return; } if (s.pinger) { clearInterval(s.pinger); s.pinger = null; } s.background = false; }
  function own(owner, id) {
    if (!session || session.owner !== owner || session.id !== id) throw failure('session-expired', 410);
    if (now() - session.started > maxSessionMs) { stop('expired'); throw failure('session-expired', 410); }
    foreground(session); arm(session); return session;
  }
  async function command(s, value) {
    s.inflight = (s.inflight || 0) + 1;
    try {
      const reply = await s.helper.call(value);
      if (session !== s) throw failure('session-expired', 410);
      return reply;
    } catch (err) {
      if (session === s && !RECOVERABLE_ERRORS.has(err.code) && err.code !== 'desktop-busy') stop('helper-lost');
      throw err;
    } finally {
      s.inflight--;
    }
  }
  // Reopening PipeWire for every observer/agent size change can interrupt the portal stream.
  // Keep the encoder stable and resize forced JPEGs only when returning a smaller view.
  async function agentFrame(s, options, observe = false) {
    const fixed = nativePortal && s.agent && options.force;
    const request = { type: 'frame', ...(fixed ? { quality: 90, maxSize: MAX_EDGE, force: true } : options) };
    // Let the portal skip base64 and IPC only when every viewer has the same revision.
    if (fixed && observe) {
      const marks = [...s.observers].map((w) => w.mark);
      request.observeRevision = marks.every((mark) => mark === marks[0]) ? marks[0] ?? 0 : 0;
    }
    const reply = await (observe ? s.helper.call(request) : command(s, request));
    if (reply.same) return { ...reply, jpeg: null };
    // Watchers that already have this very picture get nothing: a still screen costs no encoding and no traffic.
    const mark = observe ? (reply.observeRevision ?? `${reply.cursorX},${reply.cursorY},${reply.jpeg}`) : '';
    if (observe && [...s.observers || []].every((w) => w.mark === mark)) return { ...reply, jpeg: null };
    let jpeg = Buffer.from(reply.jpeg || '', 'base64');
    if (fixed && jpeg.length && (options.maxSize !== MAX_EDGE || options.quality !== 90)) {
      const { default: sharp } = await import('sharp');
      jpeg = await sharp(jpeg, { limitInputPixels: MAX_EDGE ** 2 })
        .resize(options.maxSize, options.maxSize, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: options.quality }).toBuffer();
    }
    if (session !== s) throw failure('session-expired', 410);
    return { ...reply, jpeg, mark };
  }
  /** Read-only watchers of an agent session; a session end closes them like any other sink. */
  function closeObservers(s) {
    const watchers = s?.observers;
    if (!watchers?.size) return;
    clearTimeout(s.observeTimer); s.observeTimer = null;
    for (const watcher of [...watchers]) { watchers.delete(watcher); try { watcher.sink.state('closed'); } catch { /* The socket may already be gone. */ } }
  }
  /**
   * One observer pass: a forced JPEG frame (so it never shares the helper's "unchanged" memory with the agent's
   * own screenshots) sent to every watcher. It runs only while no other command of the session is in flight, so
   * it can delay an agent action by at most the one frame already being grabbed, and it never renews a lease.
   */
  async function observePass(s) {
    s.observeTimer = null;
    if (session !== s || !s.observers?.size) return;
    const started = performance.now();
    const reschedule = () => {
      if (session !== s || !s.observers?.size || s.observeTimer) return;
      const fps = Math.max(...[...s.observers].map((w) => w.options.fps));
      // Pace capture starts, including time spent waiting for the helper and encoding.
      const delay = Math.max(1, 1000 / fps - (performance.now() - started));
      s.observeTimer = setTimeout(() => { void observePass(s); }, delay);
      s.observeTimer.unref?.();
    };
    if (s.inflight > 0 || [...s.observers].every((w) => (w.sink.backlog?.() ?? 0) > OBSERVE_BACKLOG_BYTES)) { reschedule(); return; }
    try {
      // Not through command(): a failure of the observer's own frame must never stop the agent session.
      s.inflight = (s.inflight || 0) + 1;
      let reply;
      // One picture serves every watcher, at the best quality any of them asked for.
      const wanted = [...s.observers].map((w) => w.options);
      try { reply = await agentFrame(s, { quality: Math.max(...wanted.map((o) => o.quality)), maxSize: Math.max(...wanted.map((o) => o.maxSize)), force: true }, true); } finally { s.inflight--; }
      if (session !== s) return;
      const data = reply.jpeg;
      if (data?.length) {
        s.observeSeq = (s.observeSeq || 0) + 1;
        for (const watcher of s.observers) {
          if ((watcher.sink.backlog?.() ?? 0) > OBSERVE_BACKLOG_BYTES) continue;
          watcher.mark = reply.mark;
          try { watcher.sink.frame({ kind: 'jpeg', key: true, seq: s.observeSeq, timestamp: 0, data, cursorX: Number(reply.cursorX), cursorY: Number(reply.cursorY) }); } catch { /* A broken socket drops itself on close. */ }
        }
      }
    } catch (err) {
      if (err?.code === 'desktop-unavailable') for (const watcher of s.observers) { watcher.mark = null; try { watcher.sink.state('locked'); } catch { /* ignore */ } }
    }
    reschedule();
  }
  /** Marks the shared screens for the person at the computer. The session never waits for it and never needs it. */
  async function showOverlay(s, view) {
    try {
      const { area } = await s.helper.call({ type: 'wireframe-area' });
      // Without a known position the markers would point at the wrong place.
      if (session !== s || !Array.isArray(area) || area.length !== 4 || !area.every(Number.isSafeInteger)) return;
      s.overlay = launchOverlay?.({ area, view, log, onStop: () => { if (session === s) stop('stopped'); } });
    } catch (error) {
      log.warn?.(`[desktop] agent overlay not started: ${error?.code || error?.message || error}`);
    }
  }
  async function haltStream(s) {
    stopVideo(s);
    s.jpeg = false;
    s.helper.onEvent?.(null);
    await command(s, { type: 'stream-stop' }).catch(() => {});
  }
  // Every start, reconfiguration or stop takes a new `s.generation`; an older one gives up.
  async function startStream(s, clean, sink, generation) {
    if (clean.format === 'h264') { await startVideoStream(s, clean, sink, generation); return; }
    s.stats = { format: 'jpeg', encoder: 'wic', sent: 0, bytes: 0, since: now(), grabMs: 0, encodeMs: 0 };
    s.helper.onEvent?.((event) => {
      if (session !== s || s.sink !== sink) return;
      if (!forwardJpeg(s, sink, event) && event.ev === 'desktop') sink.desktop?.(String(event.name));
    });
    // Set before the reply: a successor has to stop a stream that is still starting.
    s.jpeg = true;
    await command(s, { type: 'stream-start', fps: clean.fps, quality: clean.quality, maxSize: clean.maxSize, credits: s.window || 2 });
  }
  /** Stop whatever runs for this session, then start `clean`, unless something newer arrived meanwhile. */
  async function restartStream(s, clean, sink) {
    const generation = ++s.generation;
    if (s.video || s.jpeg) await haltStream(s);
    if (session !== s || s.generation !== generation) return;
    await startStream(s, clean, sink, generation);
  }
  /** JPEG frame and state events of the helper stream; true when the event was one of them. */
  function forwardJpeg(s, sink, event) {
    if (event.ev === 'frame' && typeof event.jpeg === 'string') {
      if (s.stats) {
        s.stats.sent++; s.stats.bytes += event.jpeg.length * 0.75;
        s.stats.grabMs = Number(event.grabMs) || 0; s.stats.encodeMs = Number(event.encodeMs) || 0;
      }
      sink.frame({ kind: 'jpeg', key: true, seq: Number(event.seq) || 0, timestamp: 0, data: Buffer.from(event.jpeg, 'base64'), cursorX: Number(event.cursorX), cursorY: Number(event.cursorY) });
      return true;
    }
    if (event.ev === 'state' && ['live', 'locked'].includes(event.state)) { sink.state(event.state); return true; }
    return false;
  }
  /**
   * The input desktop left "Default" (UAC prompt, lock screen) while ffmpeg streams H.264. Desktop
   * Duplication running as the user cannot capture the secure desktop, so the helper streams JPEG
   * until the user's desktop is back: as SYSTEM (cretli-desktopd) it shows the prompt, otherwise it
   * reports "locked". ffmpeg exiting with the user's desktop still active is a real video failure.
   */
  async function secureFallback(s, state, reason) {
    if (s.video !== state || state.secure || session !== s) return;
    state.secure = true;
    const sink = state.sink;
    if (reason === 'exit') {
      // Only an input desktop the helper cannot open or names differently counts as a switch.
      const desktop = await s.helper.call({ type: 'desktop' }).then((r) => r.desktop || 'Default', (err) => (err?.code === 'desktop-unavailable' ? null : 'Default'));
      if (s.video !== state || session !== s) return;
      if (desktop === 'Default') { stopVideo(s); sink.state('video-failed'); return; }
    }
    clearInterval(state.cursorTimer); state.cursorTimer = null;
    state.process?.stop(); state.process = null;
    log.info?.(`[desktop] secure desktop: H.264 paused, streaming JPEG${s.system ? '' : ' (no SYSTEM service: screen shows as locked)'}`);
    s.helper.onEvent?.((event) => {
      if (s.video !== state || session !== s || s.sink !== sink) return;
      if (forwardJpeg(s, sink, event)) {
        if (event.ev === 'state' && event.state === 'live' && event.desktop === 'Default') void resumeVideo(s, state);
        return;
      }
      // resumeVideo announces "Default" itself.
      if (event.ev === 'desktop') {
        if (event.name === 'Default') void resumeVideo(s, state);
        else sink.desktop?.(String(event.name));
      }
    });
    const clean = state.clean;
    await command(s, { type: 'stream-start', fps: Math.min(clean.fps || 30, 30), quality: clean.quality, maxSize: clean.maxSize, credits: s.window || 2 }).catch(() => {});
    if (s.video !== state) return;
    if (s.system) sink.desktop?.('Winlogon');
    // The desktop may have switched back before the listener above existed.
    const desktop = await s.helper.call({ type: 'desktop' }).then((r) => r.desktop, () => null);
    if (desktop === 'Default') void resumeVideo(s, state);
  }
  async function resumeVideo(s, state) {
    if (s.video !== state || !state.secure || state.resuming) return;
    state.resuming = true;
    s.helper.onEvent?.(null);
    await command(s, { type: 'stream-stop' }).catch(() => {});
    if (s.video !== state || session !== s) return;
    s.video = null;
    state.sink.desktop?.('Default');
    const generation = s.generation;
    try { await startVideoStream(s, state.clean, state.sink, generation); } catch { if (session === s && s.generation === generation) state.sink.state('video-failed'); }
  }
  async function startVideoStream(s, clean, sink, generation) {
    const superseded = () => session !== s || s.generation !== generation;
    const v = await video.detect();
    if (superseded()) return;
    if (!v?.available) throw failure('video-unavailable', 400);
    const catalog = (await command(s, { type: 'display-list' })).display;
    if (superseded()) return;
    const displays = Array.isArray(catalog?.displays) ? catalog.displays : [];
    const target = catalog?.selected ? displays.find((d) => d.id === catalog.selected) : displays.find((d) => d.primary);
    // ddagrab captures DXGI output 0 of the default adapter, i.e. the main monitor. On Linux the
    // only entry is the screen picked in the portal dialog.
    if (!target?.primary) throw failure('video-display-unsupported', 400);
    const fps = clean.fps || 60;
    const size = videoSize(target.width, target.height, clean.maxSize);
    const bitrate = videoBitrate(clean.quality);
    const backlogLimit = Math.max(VIDEO_BACKLOG_MIN_BYTES, Math.round(bitrate * 1000 / 8 * VIDEO_BACKLOG_MS / 1000));
    /** @type {{ inflight: number, waitKey: boolean, seq: number, process: any, cursorTimer: any, cursor: string, produced: number, dropped: number, secure: boolean, resuming: boolean, clean: any, sink: DesktopSink }} */
    const state = { inflight: 0, waitKey: true, seq: 0, process: null, cursorTimer: null, cursor: '', produced: 0, dropped: 0, secure: false, resuming: false, clean, sink };
    s.video = state;
    s.stats = { format: 'h264', encoder: v.encoder, sent: 0, bytes: 0, since: now(), state };
    // The Linux module takes its raw frames from this session's helper.
    state.process = video.start({ ffmpeg: v.ffmpeg, encoder: v.encoder, fps, bitrate, ...size, ...(linuxMode ? { helper: s.helper } : {}) }, {
      config(c) {
        if (s.video !== state) return;
        state.waitKey = true; state.inflight = 0;
        sink.video?.({ codec: c.codec, description: c.description.toString('base64'), width: size.width, height: size.height, encoder: v.encoder });
      },
      frame(f) {
        if (s.video !== state || session !== s) return;
        state.produced++;
        if (!f.key && (state.waitKey || (sink.backlog?.() ?? 0) > backlogLimit)) { state.waitKey = true; state.dropped++; return; }
        state.waitKey = false;
        state.inflight++;
        s.stats.sent++; s.stats.bytes += f.data.length;
        sink.frame({ kind: 'h264', key: f.key, seq: ++state.seq, timestamp: f.timestamp, data: f.data, cursorX: NaN, cursorY: NaN });
      },
      exit() {
        if (s.video !== state || state.secure) return;
        state.process = null;
        void secureFallback(s, state, 'exit');
      },
    });
    state.cursorTimer = setInterval(() => {
      if (s.video !== state || session !== s) return;
      s.helper.call({ type: 'cursor' }).then((reply) => {
        const key = `${reply.cursorX},${reply.cursorY}`;
        if (s.video === state && key !== state.cursor) { state.cursor = key; sink.cursor?.(Number(reply.cursorX), Number(reply.cursorY)); }
        if (typeof reply.desktop === 'string' && reply.desktop && reply.desktop !== 'Default') void secureFallback(s, state, 'poll');
      }).catch((err) => { if (err?.code === 'desktop-unavailable') void secureFallback(s, state, 'poll'); });
    }, CURSOR_POLL_MS);
    state.cursorTimer.unref?.();
  }
  return {
    status,
    async installVirtual(width, height) {
      if (linuxMode) throw failure('windows-only', 400);
      if (!enabled || !currentSupported()) throw failure('desktop-disabled', 403);
      validateDisplaySelection({ target: 'virtual', device: '\\\\.\\DISPLAY1', width, height });
      if (now() - setupStartedAt < 60000) throw failure('desktop-busy', 409);
      setupStartedAt = now();
      try { return await setup(width, height); } catch (err) { setupStartedAt = -Infinity; throw err; }
    },
    /**
     * @param {string} owner
     * @param {{ client?: string, resume?: boolean, hideCursor?: boolean, agent?: boolean, agentUntil?: number, keepAwake?: boolean, chooseSource?: boolean, wireframe?: boolean, view?: boolean, mainMonitor?: boolean }} [options]
     */
    async start(owner, { client, resume = false, hideCursor = false, agent = false, agentUntil = 0, keepAwake = true, chooseSource = false, wireframe = false, view = false, mainMonitor = false } = {}) {
      if (client !== undefined && (typeof client !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(client))) throw failure('invalid-input');
      if (typeof resume !== 'boolean' || typeof hideCursor !== 'boolean') throw failure('invalid-input');
      if (!enabled) throw failure('desktop-disabled', 403);
      if (!currentSupported()) throw failure(linuxMode ? 'desktop-unsupported' : 'windows-required', 400);
      // Anonymous callers retain manual replacement semantics and never share an identity.
      if (client === undefined) { client = randomBytes(16).toString('hex'); resume = false; }
      const isAgentOwner = typeof owner === 'string' && owner.startsWith('agent:');
      // `agent:` owners come only through the agent path and the agent path only through `agent:` owners.
      if (isAgentOwner !== (agent === true)) throw failure('invalid-input');
      // An agent session never replaces anything and is never replaced: not by a manual start, not by a second consent.
      if (agent && (session || reservation)) throw failure('desktop-busy', 409);
      if (session?.agent === true && !agent) throw failure('desktop-busy', 409);
      if ((session && session.owner !== owner) || (reservation && reservation.owner !== owner)) throw failure('desktop-busy', 409);
      if (resume && ((session && session.client !== client) || (reservation && reservation.client !== client))) throw failure('session-replaced', 409);
      const seq = ++startSeq;
      reservation = { owner, client, seq };
      let s = null;
      const current = () => {
        if (seq !== startSeq) throw failure('session-replaced', 409);
      };
      try {
        if (session) stop();
        if (closing) await Promise.race([closing, new Promise((resolve) => { const t = setTimeout(resolve, 9000); t.unref?.(); })]);
        current();
        if (closing) throw failure('desktop-busy', 409);
        if (session) stop();
        /** @type {any} */
        s = { owner, client, id: randomBytes(24).toString('hex'), started: now(), agent: agent === true, wireframe: agent && wireframe === true, agentUntil: Number(agentUntil) || 0, helper: null, system: false, control: false, background: false, pinger: null, sink: null, video: null, jpeg: false, generation: 0, window: 2, stats: null };
        session = s; arm(s, linuxMode ? LINUX_START_LEASE_MS : 40000);
        let reply = null;
        const sec = linuxMode ? { installed: false, current: false, enabled: false } : secure.status();
        // The agent never goes through the SYSTEM relay (cretli-desktopd), whatever the service state.
        const token = !agent && sec.installed && sec.current === true && sec.enabled ? secure.token() : null;
        if (token) {
          const helper = launch({ relay: true, token });
          s.helper = helper;
          reply = await helper.call({ type: 'ping' }).catch((err) => {
            log.warn?.(`[desktop] secure desktop service unavailable (${err?.code || err}); using the user-level helper`);
            return null;
          });
          current();
          if (!reply) { s.helper = null; void helper.close(); }
          if (session !== s) throw failure('session-expired', 410);
        }
        if (!s.helper) {
          // A one-off portal choice neither restores nor overwrites the owner's usual screen.
          if (chooseSource && (!agent || !nativePortal)) throw failure('display-unavailable');
          s.helper = chooseSource
            ? launchLinuxDesktopHelper({ log, spawnImpl: linux.spawn, tokenStore: { read: () => null, write: () => {} } })
            : launch();
          if (linuxMode && agent) s.helper.onEvent?.((event) => {
            if (session === s && (event.ev === 'screen-locked' || event.ev === 'sharing-ended')) stop(event.ev);
          });
          reply = await command(s, { type: 'ping', ...(linuxMode && !keepAwake ? { keepAwake: false } : {}), ...(linuxMode && hideCursor ? { hideCursor } : {}), ...(linuxMode && agent && mainMonitor ? { mainMonitor } : {}) });
        }
        current();
        if (session !== s) throw failure('session-expired', 410);
        s.system = reply?.system === true;
        arm(s);
        if (agent && linuxMode && launchOverlay) void showOverlay(s, view);
        if (s.wireframe && linuxMode && accessibility) { s.accessible = true; void accessibility.enable(); }
        if (agent) {
          // Keep the helper warm for the whole consent, with no renewal from a browser.
          s.pinger = setInterval(() => {
            if (session !== s) return;
            s.helper.call({ type: 'keepalive' }).catch(() => { if (session === s) stop('helper-lost'); });
          }, helperPingMs);
          s.pinger.unref?.();
        }
        return { id: s.id, secure: s.system, ...(typeof reply?.desktop === 'string' && reply.desktop ? { desktop: reply.desktop } : {}) };
      } catch (err) {
        if (s && session === s) stop();
        if (seq !== startSeq) throw failure('session-replaced', 409);
        throw err;
      } finally {
        if (reservation?.seq === seq) reservation = null;
      }
    },
    async displays(owner, id) { return (await command(own(owner, id), { type: 'display-list' })).display; },
    async configureDisplay(owner, id, settings) {
      const selection = validateDisplaySelection(settings);
      const display = (await command(own(owner, id), { type: 'display-set', text: JSON.stringify(selection) })).display;
      displayChanged();
      return display;
    },
    /** Linux: show one monitor of a shared workspace, or all of them for an empty id. */
    async selectMonitor(owner, id, monitor) {
      if (!linuxMode) throw failure('display-unavailable', 400);
      if (typeof monitor !== 'string' || !/^[\w.-]{0,64}$/.test(monitor)) throw failure('invalid-display');
      const s = own(owner, id);
      const { display } = await command(s, { type: 'display-view', text: monitor });
      // The encoder has a fixed picture size, so a running one is replaced.
      const { video: running, sink } = s;
      if (running && sink) {
        await restartStream(s, running.clean, sink).catch(() => { if (session === s && s.sink === sink) sink.state('video-failed'); });
      }
      displayChanged();
      return display;
    },
    async restoreDisplay(owner, id) { const display = (await command(own(owner, id), { type: 'display-restore' })).display; displayChanged(); return display; },
    /** Shows an agent action on the real screen; returns how long the action waits for the pointer (ms). */
    announce(owner, id, action) {
      if (session?.owner !== owner || session.id !== id) return 0;
      for (const watcher of session.observers || []) { try { watcher.sink.action?.(action); } catch { /* A broken socket drops itself on close. */ } }
      return session.overlay?.act(action) || 0;
    },
    /** Tells the markers on the real screen that the agent is paused or working again. */
    announcePause(owner, id, paused) { if (session?.owner === owner && session.id === id) session.overlay?.paused(paused); },
    async wireframe(owner, id) {
      const s = own(owner, id);
      if (!linuxMode || !s.agent || !s.wireframe) return null;
      const { area } = await command(s, { type: 'wireframe-area' });
      if (!Array.isArray(area) || area.length !== 4 || !area.every(Number.isSafeInteger) || area[2] <= 0 || area[3] <= 0) return null;
      const script = fileURLToPath(new URL('../../scripts/linux/desktop_wireframe.py', import.meta.url));
      // Keep slow or broken accessibility providers off the input helper's event loop.
      const read = provider => new Promise((resolve) => {
        execFile('python3', ['-I', script, provider, ...area.map(String)], {
          env: linuxDesktopEnv(), timeout: 1800, killSignal: 'SIGKILL', maxBuffer: 128 * 1024,
        }, (err, output) => {
          if (err) return resolve(null);
          try { resolve(JSON.parse(output)); } catch { resolve(null); }
        });
      });
      // A stalled accessibility bus must not exhaust the Plasma reader's time budget.
      const accessible = await read('atspi');
      if (session !== s) throw failure('session-expired', 410);
      const tree = accessible || await read('plasma');
      if (session !== s) throw failure('session-expired', 410);
      const after = await command(s, { type: 'wireframe-area' });
      return JSON.stringify(after.area) === JSON.stringify(area) ? tree : null;
    },
    async frame(owner, id, options) {
      const s = own(owner, id);
      const reply = await agentFrame(s, validateFrameOptions(options));
      return { jpeg: reply.jpeg, cursorX: reply.cursorX, cursorY: reply.cursorY };
    },
    /**
     * Renew the lease; with background=true hold the session for up to maxBackgroundMs without frames.
     * @param {string} owner
     * @param {string} id
     * @param {{ background?: boolean, minutes?: number }} [options]
     */
    async keepalive(owner, id, { background = false, minutes = undefined } = {}) {
      const s = own(owner, id);
      if (!background) { await command(s, { type: 'keepalive' }); return { background: false }; }
      const ms = Math.max(leaseMs, Math.min(maxBackgroundMs, Number.isFinite(minutes) ? minutes * 60000 : maxBackgroundMs));
      // Held keys or buttons must never stay down while nobody watches the screen.
      await command(s, { type: 'release' });
      s.background = true; arm(s, ms);
      s.pinger = setInterval(() => {
        if (session !== s) return;
        if (now() - s.started > maxSessionMs) { stop(); return; }
        s.helper.call({ type: 'keepalive' }).catch(() => { if (session === s) stop(); });
      }, helperPingMs);
      s.pinger.unref?.();
      return { background: true, until: now() + ms };
    },
    /**
     * Push frames to `sink` until stopped. JPEG: the helper captures and encodes on its own threads
     * and sends a frame only while it holds a credit; the page returns one credit per frame shown,
     * so at most `window` frames are in flight and the rate no longer depends on the RTT.
     * H.264: ffmpeg encodes on the GPU; deltas are dropped until the next keyframe when the page
     * socket backs up by more than VIDEO_BACKLOG_MS of video.
     * @param {string} owner
     * @param {string} id
     * @param {{ fps?: number, quality?: number, maxSize?: number, format?: string }} settings
     * @param {DesktopSink} sink
     */
    async streamStart(owner, id, settings, sink, window = 2) {
      const s = own(owner, id);
      s.sink = sink;
      s.window = Math.max(1, Math.min(4, window));
      await restartStream(s, validateStreamSettings(settings), sink);
    },
    async streamConfig(owner, id, settings) {
      const s = own(owner, id), clean = validateStreamSettings(settings);
      if (!s.sink) return;
      if (clean.format === 'jpeg' && s.jpeg && !s.video) { await command(s, { type: 'stream-config', ...clean }); return; }
      // A format or video setting change needs a new encoder (and a new decoder config). After a
      // video failure nothing streams, so JPEG has to be started rather than reconfigured.
      await restartStream(s, clean, s.sink);
    },
    /** One credit per frame the page finished showing; also renews the session lease. */
    async streamAck(owner, id, count = 1) {
      const s = own(owner, id), n = Math.max(1, Math.min(8, Math.trunc(count) || 1));
      if (s.video && !s.video.secure) { s.video.inflight = Math.max(0, s.video.inflight - n); return; }
      await command(s, { type: 'stream-credit', count: Math.min(4, n) });
    },
    /** Stop pushing frames; tolerant of an already closed session. */
    /** Server-side counters for the page's diagnostics line; resets the window on every read. */
    streamStats(owner, id) {
      const s = own(owner, id), st = s.stats;
      if (!st) return null;
      const seconds = Math.max(0.001, (now() - st.since) / 1000);
      const out = { format: st.format, encoder: st.encoder, sentFps: st.sent / seconds, kbps: st.bytes * 8 / 1000 / seconds };
      if (st.state) {
        Object.assign(out, { producedFps: st.state.produced / seconds, dropped: st.state.dropped });
        st.state.produced = 0; st.state.dropped = 0;
      } else Object.assign(out, { grabMs: st.grabMs, encodeMs: st.encodeMs });
      st.sent = 0; st.bytes = 0; st.since = now();
      return out;
    },
    /**
     * Read-only picture of the running AGENT session for the signed-in owner. It adds a receiver beside the
     * session: no second helper, no input, no monitor or setting change and no lease renewal. Closing it never
     * touches the agent.
     * @param {DesktopSink} sink
     * @param {any} [settings] Wished frame rate, JPEG quality and size, clamped to the watcher limits.
     * @returns {{ stop: () => void }}
     */
    observe(sink, settings) {
      const s = session;
      if (!s || s.agent !== true) throw failure('desktop-no-agent', 404);
      s.observers = s.observers || new Set();
      if (s.observers.size >= MAX_OBSERVERS) throw failure('desktop-busy', 409);
      const watcher = { sink, options: observeOptions(settings), mark: null };
      s.observers.add(watcher);
      if (linuxMode && sink.monitors) {
        // Reads the layout only. The picture works without it, so a failure is not reported.
        s.helper.call({ type: 'display-list' }).then((reply) => {
          const regions = monitorRegions(reply?.display);
          if (session === s && s.observers.has(watcher) && regions.length) sink.monitors?.(regions);
        }).catch(() => {});
      }
      if (!s.observeTimer) { s.observeTimer = setTimeout(() => { void observePass(s); }, 0); s.observeTimer.unref?.(); }
      return { stop() { s.observers.delete(watcher); if (!s.observers.size) { clearTimeout(s.observeTimer); s.observeTimer = null; } } };
    },
    async streamStop(owner, id, sink) {
      if (!session || session.owner !== owner || session.id !== id) return;
      const s = session;
      if (sink && s.sink !== sink) return;
      s.sink = null;
      s.generation++;
      await haltStream(s);
    },
    async control(owner, id, enabled) {
      const s = own(owner, id);
      if (typeof enabled !== 'boolean') throw failure('invalid-input');
      await command(s, { type: 'release' });
      s.control = enabled;
    },
    /**
     * Windows: executable name (lower case, no path or title) of the foreground window's process. The
     * Linux helper cannot tell, so it is not asked.
     */
    async foreground(owner, id) {
      if (linuxMode) throw failure('desktop-apps-unsupported', 400);
      const reply = await command(own(owner, id), { type: 'foreground' });
      const name = typeof reply.process === 'string' ? reply.process.trim().toLowerCase().slice(0, 128) : '';
      if (!name) throw failure('desktop-unavailable', 423);
      return name;
    },
    async input(owner, id, event) {
      const s = own(owner, id), clean = validateInput(event);
      if (!s.control && clean.type !== 'release') throw failure('control-disabled', 403);
      return command(s, clean);
    },
    /** Put text on the computer's clipboard and optionally paste it with Ctrl+V. Requires control. */
    async clipboardSet(owner, id, text, paste = false) {
      const s = own(owner, id);
      if (!s.control) throw failure('control-disabled', 403);
      if (typeof text !== 'string' || !text.length || text.length > MAX_CLIPBOARD) throw failure('invalid-input');
      await command(s, { type: 'clipboard-set', text, down: paste === true });
    },
    /** Read the computer's clipboard text. Requires control, like any other write-capable action. */
    async clipboardGet(owner, id) {
      const s = own(owner, id);
      if (!s.control) throw failure('control-disabled', 403);
      const reply = await command(s, { type: 'clipboard-get' });
      return { text: typeof reply.text === 'string' ? reply.text.slice(0, MAX_CLIPBOARD) : '' };
    },
    stop(owner, id) { own(owner, id); stop(); },
    /**
     * Ends the session of `owner` without its id (consent end, takeover, logout). The promise resolves
     * when the helper process is gone; with no session it resolves at once.
     * @param {string} owner
     * @param {string} [reason]
     * @returns {Promise<void>}
     */
    async stopOwner(owner, reason = 'stopped') {
      if (session && session.owner === owner) stop(reason);
      if (closing) await closing;
    },
    /** Whether `owner` still holds the session `id` (no side effects, no lease renewal). */
    holds(owner, id) { return !!session && session.owner === owner && session.id === id; },
    /** Subscribes to session ends (any cause). Returns an unsubscribe function. */
    /** Subscribes to display layout changes made through this service (monitor, resolution, restore). */
    onDisplayChange(listener) { displayListeners.add(listener); return () => displayListeners.delete(listener); },
    onSessionEnd(listener) { endListeners.add(listener); return () => endListeners.delete(listener); },
    dispose: () => stop('disposed'),
  };
}

/** @type {ReturnType<typeof createDesktopService> | null} */
let shared = null;
/** The one host-wide desktop service shared by the HTTP routes and the stream socket. */
export function getDesktopService() {
  if (!shared) shared = createDesktopService({ platform: linuxPlatform() });
  return shared;
}
