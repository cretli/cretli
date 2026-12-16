import { spawn, execFileSync, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import { windowsHelperEnv } from './windows-env.js';
import { detectVideo, videoStatus, startVideo, videoSize, videoBitrate } from './video.js';
import { secureStatus, secureToken } from './secure.js';

const DISPLAY_ERRORS = new Set(['unsupported-resolution', 'display-change-failed', 'invalid-display', 'display-unavailable', 'virtual-display-required', 'display-recovery-unavailable']);
/** Helper replies that leave the helper healthy, so the session survives them. */
const RECOVERABLE_ERRORS = new Set([...DISPLAY_ERRORS, 'desktop-unavailable', 'clipboard-failed', 'input-failed', 'invalid-input', 'control-disabled']);
const HELPER_CODES = new Set([...RECOVERABLE_ERRORS]);
const STARTUP_TIMEOUT_MS = 30000;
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

/** Bounded capture settings: JPEG quality and the longest edge of the scaled frame. */
export function validateFrameOptions(value = {}) {
  const quality = Number.isInteger(value?.quality) ? Math.max(20, Math.min(95, value.quality)) : 70;
  const maxSize = Number.isInteger(value?.maxSize) ? Math.max(480, Math.min(2560, value.maxSize)) : 1280;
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

/** Reject arbitrary device paths and unsupported-size requests before reaching Windows. */
export function validateDisplaySelection(value) {
  if (!value || !['primary', 'virtual'].includes(value.target) || typeof value.device !== 'string' || !/^\\\\\.\\DISPLAY\d+$/.test(value.device)
      || !Number.isInteger(value.width) || !Number.isInteger(value.height) || value.width < 320 || value.height < 320
      || value.width > 7680 || value.height > 7680 || value.width * value.height > 16777216) throw failure('invalid-display');
  return { target: value.target, device: value.device, width: value.width, height: value.height };
}

/**
 * A single private stdio channel; the helper never opens a network listener.
 * Commands are pipelined: the helper answers strictly in order, so replies are matched FIFO.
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
  const queue = [];
  let buffer = '', stderr = '', closed = null, replied = false;
  /** @type {((event: any) => void) | null} */
  let onEvent = null;
  // Keep the end of stderr so a failed start explains itself in the server log.
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  const fail = (code, detail) => {
    if (closed) return;
    closed = code;
    const tail = stderr.trim().split(/\r?\n/).slice(-6).join(' | ');
    log.warn?.(`[desktop] ${relay ? 'service helper' : 'helper'} ${code}${detail ? ` (${detail})` : ''}${replied ? '' : ' before its first reply'}${tail ? `: ${tail}` : ''}`);
    for (const job of queue.splice(0)) { clearTimeout(job.timer); job.reject(failure(code, 502)); }
  };
  child.on('error', (/** @type {NodeJS.ErrnoException} */ err) => fail(err.code === 'ENOENT' ? 'helper-missing' : 'helper-unavailable', err.code || err.message));
  child.on('exit', (code, signal) => fail(replied ? 'helper-exited' : 'helper-unavailable', signal || `exit ${code}`));
  child.stdin.on('error', () => fail('helper-unavailable', 'stdin closed'));
  if (relay && token) child.stdin.write(`${token}\n`);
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
      if (reply && typeof reply.ev === 'string') { try { onEvent?.(reply); } catch { /* A listener failure must not break the channel. */ } continue; }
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
          job.reject(failure(code, DISPLAY_ERRORS.has(code) ? 400 : code === 'desktop-unavailable' ? 423 : 502));
        } else job.resolve(reply);
      } catch { job.reject(failure('helper-response', 502)); }
    }
  });
  function armTimeout(job) {
    clearTimeout(job.timer);
    job.timer = setTimeout(() => { fail('helper-timeout', `${job.type} took over ${job.limit / 1000}s`); child.kill(); }, job.limit);
    job.timer.unref?.();
  }
  return {
    /** @param {((event: any) => void) | null} listener */
    onEvent(listener) { onEvent = listener; },
    call(command) {
      if (closed) return Promise.reject(failure(closed === 'helper-missing' ? closed : 'helper-unavailable', 502));
      if (queue.length >= MAX_QUEUED) return Promise.reject(failure('desktop-busy', 409));
      return new Promise((resolve, reject) => {
        const job = { resolve, reject, timer: null, type: command.type, limit: replied ? COMMAND_TIMEOUT_MS : STARTUP_TIMEOUT_MS };
        queue.push(job);
        if (queue.length === 1) armTimeout(job);
        child.stdin.write(JSON.stringify(command) + '\n', (err) => { if (err) fail('helper-unavailable', 'write failed'); });
      });
    },
    close() {
      return new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode) { resolve(undefined); return; }
        child.once('close', () => { clearTimeout(timer); resolve(undefined); });
        const timer = setTimeout(() => child.kill(), 8000); timer.unref();
        closed = closed || 'closed';
        child.stdin.end();
      });
    },
  };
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
 *   cursor?: (x: number, y: number) => void, backlog?: () => number, desktop?: (name: string) => void }} DesktopSink
 */

/**
 * One controller at a time, with a short renewable lease and a hard session limit.
 * A client that goes to the background may ask for a longer lease; the server then keeps the
 * helper alive itself, because hidden mobile tabs are throttled or frozen.
 */
export function createDesktopService({
  enabled = process.env.CRETLI_DESKTOP_ENABLED === '1',
  supported = process.platform === 'win32' || /microsoft/i.test(os.release()),
  launch = launchDesktopHelper, setup = launchVirtualDisplaySetup, now = Date.now,
  leaseMs = 15000, maxSessionMs = 30 * 60 * 1000, maxBackgroundMs = 15 * 60 * 1000, helperPingMs = 10000,
  video = { detect: detectVideo, status: videoStatus, start: startVideo },
  // A fake launcher (tests) never looks at the real Windows service.
  secure = launch === launchDesktopHelper ? { status: secureStatus, token: secureToken } : { status: () => ({ installed: false, current: null, outdated: [], enabled: false }), token: () => null },
  log = console,
} = {}) {
  let session = null, closing = null;
  let startSeq = 0, reservation = null;
  let setupStartedAt = -Infinity;
  /** Video availability is probed once in the background; null means "not known yet". */
  function videoInfo() {
    const v = video.status();
    if (!v && enabled && supported) void video.detect();
    return v ? { available: v.available, encoder: v.encoder || null, reason: v.reason || null } : { available: null, encoder: null, reason: null };
  }
  function secureInfo(owner) {
    if (!enabled || !supported) return { installed: false, current: null, enabled: false, active: false };
    const st = secure.status();
    return { installed: st.installed, current: st.current, enabled: st.enabled === true, active: session?.owner === owner && session?.system === true };
  }
  const status = (owner) => ({ session: session || reservation ? (session?.owner === owner || reservation?.owner === owner ? 'own' : 'other') : 'none', enabled, supported, stream: true, video: videoInfo(), secure: secureInfo(owner), maxBackgroundMinutes: Math.floor(maxBackgroundMs / 60000), maxSessionMinutes: Math.floor(maxSessionMs / 60000) });
  function stopVideo(s) {
    const state = s?.video;
    if (!state) return;
    s.video = null;
    clearInterval(state.cursorTimer);
    state.process?.stop();
  }
  function stop() {
    const previous = session; session = null;
    if (previous) {
      clearTimeout(previous.timer); clearInterval(previous.pinger);
      stopVideo(previous);
      try { previous.sink?.state('closed'); } catch { /* The socket may already be gone. */ }
      previous.sink = null;
      const result = previous.helper?.close();
      if (result?.then) { const pending = Promise.resolve(result); closing = pending; pending.finally(() => { if (closing === pending) closing = null; }); }
    }
  }
  function arm(s, ms = leaseMs) { clearTimeout(s.timer); s.timer = setTimeout(stop, ms); s.timer.unref?.(); }
  function foreground(s) { if (s.pinger) { clearInterval(s.pinger); s.pinger = null; } s.background = false; }
  function own(owner, id) {
    if (!session || session.owner !== owner || session.id !== id) throw failure('session-expired', 410);
    if (now() - session.started > maxSessionMs) { stop(); throw failure('session-expired', 410); }
    foreground(session); arm(session); return session;
  }
  async function command(s, value) {
    try {
      const reply = await s.helper.call(value);
      if (session !== s) throw failure('session-expired', 410);
      return reply;
    } catch (err) {
      if (session === s && !RECOVERABLE_ERRORS.has(err.code) && err.code !== 'desktop-busy') stop();
      throw err;
    }
  }
  async function haltStream(s) {
    stopVideo(s);
    s.helper.onEvent?.(null);
    await command(s, { type: 'stream-stop' }).catch(() => {});
  }
  async function startStream(s, clean, sink) {
    if (clean.format === 'h264') { await startVideoStream(s, clean, sink); return; }
    s.stats = { format: 'jpeg', encoder: 'wic', sent: 0, bytes: 0, since: now(), grabMs: 0, encodeMs: 0 };
    s.helper.onEvent?.((event) => {
      if (session !== s || s.sink !== sink) return;
      if (!forwardJpeg(s, sink, event) && event.ev === 'desktop') sink.desktop?.(String(event.name));
    });
    await command(s, { type: 'stream-start', fps: clean.fps, quality: clean.quality, maxSize: clean.maxSize, credits: s.window || 2 });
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
    try { await startVideoStream(s, state.clean, state.sink); } catch { if (session === s && s.sink === state.sink) state.sink.state('video-failed'); }
  }
  async function startVideoStream(s, clean, sink) {
    const v = await video.detect();
    if (!v?.available) throw failure('video-unavailable', 400);
    const catalog = (await command(s, { type: 'display-list' })).display;
    const displays = Array.isArray(catalog?.displays) ? catalog.displays : [];
    const target = catalog?.selected ? displays.find((d) => d.id === catalog.selected) : displays.find((d) => d.primary);
    // ddagrab captures DXGI output 0 of the default adapter, i.e. the main monitor.
    if (!target?.primary) throw failure('video-display-unsupported', 400);
    const fps = clean.fps || 60;
    const size = videoSize(target.width, target.height, clean.maxSize);
    const bitrate = videoBitrate(clean.quality);
    const backlogLimit = Math.max(VIDEO_BACKLOG_MIN_BYTES, Math.round(bitrate * 1000 / 8 * VIDEO_BACKLOG_MS / 1000));
    /** @type {{ inflight: number, waitKey: boolean, seq: number, process: any, cursorTimer: any, cursor: string, produced: number, dropped: number, secure: boolean, resuming: boolean, clean: any, sink: DesktopSink }} */
    const state = { inflight: 0, waitKey: true, seq: 0, process: null, cursorTimer: null, cursor: '', produced: 0, dropped: 0, secure: false, resuming: false, clean, sink };
    s.video = state;
    s.stats = { format: 'h264', encoder: v.encoder, sent: 0, bytes: 0, since: now(), state };
    state.process = video.start({ ffmpeg: v.ffmpeg, encoder: v.encoder, fps, bitrate, ...size }, {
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
      if (!enabled || !supported) throw failure('desktop-disabled', 403);
      validateDisplaySelection({ target: 'virtual', device: '\\\\.\\DISPLAY1', width, height });
      if (now() - setupStartedAt < 60000) throw failure('desktop-busy', 409);
      setupStartedAt = now();
      try { return await setup(width, height); } catch (err) { setupStartedAt = -Infinity; throw err; }
    },
    /**
     * @param {string} owner
     * @param {{ client?: string, resume?: boolean }} [options]
     */
    async start(owner, { client, resume = false } = {}) {
      if (client !== undefined && (typeof client !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(client))) throw failure('invalid-input');
      if (typeof resume !== 'boolean') throw failure('invalid-input');
      if (!enabled) throw failure('desktop-disabled', 403);
      if (!supported) throw failure('windows-required', 400);
      // Anonymous callers retain manual replacement semantics and never share an identity.
      if (client === undefined) { client = randomBytes(16).toString('hex'); resume = false; }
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
        s = { owner, client, id: randomBytes(24).toString('hex'), started: now(), helper: null, system: false, control: false, background: false, pinger: null, sink: null, video: null, window: 2, stats: null };
        session = s; arm(s, 40000);
        let reply = null;
        const sec = secure.status();
        const token = sec.installed && sec.current === true && sec.enabled ? secure.token() : null;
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
        if (!s.helper) { s.helper = launch(); reply = await command(s, { type: 'ping' }); }
        current();
        if (session !== s) throw failure('session-expired', 410);
        s.system = reply?.system === true;
        arm(s);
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
      return (await command(own(owner, id), { type: 'display-set', text: JSON.stringify(selection) })).display;
    },
    async restoreDisplay(owner, id) { return (await command(own(owner, id), { type: 'display-restore' })).display; },
    async frame(owner, id, options) {
      const s = own(owner, id);
      const reply = await command(s, { type: 'frame', ...validateFrameOptions(options) });
      return { jpeg: reply.same ? null : Buffer.from(reply.jpeg || '', 'base64'), cursorX: reply.cursorX, cursorY: reply.cursorY };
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
      await startStream(s, validateStreamSettings(settings), sink);
    },
    async streamConfig(owner, id, settings) {
      const s = own(owner, id), clean = validateStreamSettings(settings);
      if (!s.sink) return;
      if (clean.format === 'jpeg' && !s.video) { await command(s, { type: 'stream-config', ...clean }); return; }
      // A format or video setting change needs a new encoder (and a new decoder config).
      await haltStream(s);
      await startStream(s, clean, s.sink);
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
    async streamStop(owner, id, sink) {
      if (!session || session.owner !== owner || session.id !== id) return;
      const s = session;
      if (sink && s.sink !== sink) return;
      s.sink = null;
      await haltStream(s);
    },
    async control(owner, id, enabled) {
      const s = own(owner, id);
      if (typeof enabled !== 'boolean') throw failure('invalid-input');
      await command(s, { type: 'release' });
      s.control = enabled;
    },
    async input(owner, id, event) {
      const s = own(owner, id), clean = validateInput(event);
      if (!s.control && clean.type !== 'release') throw failure('control-disabled', 403);
      return command(s, clean);
    },
    /** Put text on the Windows clipboard and optionally paste it with Ctrl+V. Requires control. */
    async clipboardSet(owner, id, text, paste = false) {
      const s = own(owner, id);
      if (!s.control) throw failure('control-disabled', 403);
      if (typeof text !== 'string' || !text.length || text.length > MAX_CLIPBOARD) throw failure('invalid-input');
      await command(s, { type: 'clipboard-set', text, down: paste === true });
    },
    /** Read the Windows clipboard text. Requires control, like any other write-capable action. */
    async clipboardGet(owner, id) {
      const s = own(owner, id);
      if (!s.control) throw failure('control-disabled', 403);
      const reply = await command(s, { type: 'clipboard-get' });
      return { text: typeof reply.text === 'string' ? reply.text.slice(0, MAX_CLIPBOARD) : '' };
    },
    stop(owner, id) { own(owner, id); stop(); },
    dispose: stop,
  };
}

/** @type {ReturnType<typeof createDesktopService> | null} */
let shared = null;
/** The one host-wide desktop service shared by the HTTP routes and the stream socket. */
export function getDesktopService() {
  if (!shared) shared = createDesktopService();
  return shared;
}
