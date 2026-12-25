import { spawn, execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { Transform } from 'node:stream';
import { createFlvParser, encoderArgs, ENCODERS } from './video.js';

/**
 * Hardware H.264 on native Linux. ffmpeg has no PipeWire source, so the portal helper writes raw
 * NV12 frames to a private Unix socket and Node feeds them to ffmpeg's stdin. The output is the
 * same FLV framing as on Windows.
 */

/** Encoder preference: NVIDIA, then VA-API (Intel/AMD), software x264 as the last resort. */
export const LINUX_ENCODERS = Object.freeze(['h264_nvenc', 'h264_vaapi', 'libx264']);

const VAAPI_DEVICE = '/dev/dri/renderD128';
const PROBE_TIMEOUT_MS = 20000;
/** A source that never delivers a frame must not leave the page waiting for video forever. */
const FIRST_FRAME_TIMEOUT_MS = 10000;

/** Encoder arguments; VA-API additionally needs the frames uploaded to the GPU. */
function outputArgs(encoder, { bitrate, fps }) {
  if (encoder !== 'h264_vaapi') return encoderArgs(encoder, { bitrate, fps });
  const rate = `${bitrate}k`;
  return ['-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi', '-profile:v', 'high', '-rc_mode', 'VBR', '-b:v', rate, '-maxrate', rate,
    '-bufsize', `${Math.max(200, Math.round(bitrate / 4))}k`, '-bf', '0', '-g', String(Math.max(15, fps))];
}

const deviceArgs = (encoder) => (encoder === 'h264_vaapi' ? ['-vaapi_device', VAAPI_DEVICE] : []);

/**
 * Full ffmpeg command line: packed NV12 frames of exactly width x height on stdin, FLV on stdout.
 * @param {{ encoder: string, fps: number, bitrate: number, width: number, height: number }} o
 */
export function linuxVideoArgs(o) {
  return ['-hide_banner', '-loglevel', 'error', ...deviceArgs(o.encoder),
    '-fflags', 'nobuffer', '-flags', 'low_delay', '-probesize', '32', '-analyzeduration', '0',
    // The helper converts with BT.709 in limited range; the stream has to say so.
    '-f', 'rawvideo', '-pix_fmt', 'nv12', '-s', `${o.width}x${o.height}`, '-r', String(o.fps),
    '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-i', 'pipe:0',
    ...outputArgs(o.encoder, o), '-fps_mode', 'passthrough', '-an', '-flush_packets', '1', '-f', 'flv', '-'];
}

const runFile = (file, args, env) => new Promise((resolve) => {
  execFile(file, args, { env, timeout: PROBE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
    (/** @type {any} */ err) => resolve({ ok: !err, missing: err?.code === 'ENOENT' }));
});

/**
 * Passes on complete NV12 frames only: a tail cut off by a closing helper is dropped, never encoded.
 * @param {number} size bytes of one frame
 */
function wholeFrames(size) {
  let parts = [], held = 0;
  return new Transform({
    transform(chunk, _encoding, done) {
      while (held + chunk.length >= size) {
        parts.push(chunk.subarray(0, size - held));
        chunk = chunk.subarray(size - held);
        this.push(parts.length === 1 ? parts[0] : Buffer.concat(parts, size));
        parts = [];
        held = 0;
      }
      if (chunk.length) { parts.push(chunk); held += chunk.length; }
      done();
    },
  });
}

/**
 * The same `{ detect, status, start }` contract as the Windows video module.
 * @param {{ env?: NodeJS.ProcessEnv, run?: (file: string, args: string[], env: NodeJS.ProcessEnv) => Promise<{ ok: boolean, missing?: boolean }>,
 *   spawnImpl?: typeof spawn, runtimeDir?: string, firstFrameTimeoutMs?: number, fsImpl?: Pick<typeof fs, 'statSync' | 'chmodSync' | 'rmSync'>, log?: any }} [options]
 */
export function createLinuxVideo({ env = process.env, run = runFile, spawnImpl = spawn, runtimeDir = undefined, firstFrameTimeoutMs = FIRST_FRAME_TIMEOUT_MS, fsImpl = fs, log = console } = {}) {
  /** @type {Promise<{ available: boolean, ffmpeg?: string, encoder?: string, reason?: string }> | null} */
  let detection = null;
  /** @type {{ available: boolean, ffmpeg?: string, encoder?: string, reason?: string } | null} */
  let detected = null;

  /** Find the first encoder that really works on this computer (cached). */
  function detect({ force = false } = {}) {
    if (detection && !force) return detection;
    detection = (async () => {
      const ffmpeg = env.CRETLI_DESKTOP_FFMPEG || 'ffmpeg';
      if (!(await run(ffmpeg, ['-hide_banner', '-version'], env)).ok) return (detected = { available: false, reason: 'ffmpeg-missing' });
      const wanted = env.CRETLI_DESKTOP_ENCODER;
      // An unknown forced name would silently get x264 arguments under the wrong label.
      const list = !wanted ? LINUX_ENCODERS : [wanted].filter((name) => LINUX_ENCODERS.includes(name) || ENCODERS.includes(name));
      for (const encoder of list) {
        // A real 3-frame encode: a listed encoder may still lack the matching GPU or driver.
        const probe = ['-hide_banner', '-loglevel', 'error', ...deviceArgs(encoder), '-f', 'lavfi', '-i', 'testsrc=size=320x320:rate=10', '-frames:v', '3',
          ...outputArgs(encoder, { bitrate: 1000, fps: 10 }), '-f', 'null', '-'];
        if ((await run(ffmpeg, probe, env)).ok) return (detected = { available: true, ffmpeg, encoder });
      }
      return (detected = { available: false, ffmpeg, reason: 'no-encoder' });
    })().catch(() => (detected = { available: false, reason: 'probe-failed' }));
    return detection;
  }

  /** The runtime directory must be private: whoever can connect first provides the picture. */
  function socketPath() {
    const directory = runtimeDir || env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`;
    const stat = fsImpl.statSync(directory);
    if (!stat.isDirectory() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) throw new Error(`${directory} is not private`);
    return path.join(directory, `cretli-video-${randomBytes(16).toString('hex')}.sock`);
  }

  /**
   * One encoder with its own socket. `options.helper` is told to connect to it and to stop.
   * @param {{ ffmpeg: string, encoder: string, fps: number, bitrate: number, width: number, height: number,
   *   helper: { call: (command: any) => Promise<any> } }} options
   * @param {{ config: (c: { codec: string, description: Buffer }) => void, frame: (f: { key: boolean, timestamp: number, data: Buffer }) => void, exit: (code: string, detail: string) => void }} on
   */
  function start(options, on) {
    const { helper, width, height, fps } = options;
    // Names this encoder in video-start/video-stop, so a late stop cannot end a successor.
    const channel = randomBytes(8).toString('hex');
    /** @type {any} */
    let server = null, source = null, framer = null, child = null, timer = null;
    let file = '', stderr = '', stopped = false, requested = false, frames = 0;

    /** Cleanup runs inside event callbacks: one failing step must not skip the others. */
    function attempt(step) {
      try { step(); } catch (err) { log.warn?.(`[desktop] video cleanup failed: ${err?.message || err}`); }
    }
    function removeSocket() {
      const closing = server, leftover = file;
      server = null;
      file = '';
      if (closing) attempt(() => closing.close());
      if (leftover) attempt(() => fsImpl.rmSync(leftover, { force: true }));
    }
    function teardown() {
      stopped = true;
      clearTimeout(timer);
      attempt(() => child?.kill('SIGKILL'));
      attempt(() => source?.destroy());
      attempt(() => framer?.destroy());
      removeSocket();
      // Queued behind video-start, so a following encoder always starts after this stop.
      if (requested) attempt(() => { helper.call({ type: 'video-stop', channel }).catch(() => {}); });
    }
    function fail(detail) {
      if (stopped) return;
      teardown();
      log.warn?.(`[desktop] ffmpeg (${options.encoder}) stopped after ${frames} frames${detail ? `: ${detail}` : ''}`);
      on.exit('video-failed', detail);
    }
    function encode() {
      child = spawnImpl(options.ffmpeg, linuxVideoArgs(options), { env, stdio: ['pipe', 'pipe', 'pipe'] });
      const parse = createFlvParser({ config: on.config, frame: (f) => { if (!frames++) clearTimeout(timer); on.frame(f); } });
      child.stdout.on('data', (chunk) => {
        if (stopped) return;
        try { parse(chunk); } catch (err) { fail(err.message); }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (text) => { stderr = (stderr + text).slice(-2000); });
      child.on('error', (err) => fail(err.message));
      child.on('exit', (code, signal) => fail(stderr.trim().split(/\r?\n/).slice(-4).join(' | ') || `exit ${signal || code}`));
      child.stdin.on('error', () => fail('ffmpeg input closed'));
      // pipe() pauses the socket while ffmpeg is busy; the helper then skips whole frames.
      framer = wholeFrames(width * height * 3 / 2);
      source.pipe(framer).pipe(child.stdin);
    }
    function listen() {
      file = socketPath();
      server = net.createServer((socket) => {
        if (source || stopped) { socket.destroy(); return; }
        source = socket;
        // One connection per session: nothing else can reach the socket afterwards.
        removeSocket();
        socket.on('error', () => fail('frame socket failed'));
        socket.on('close', () => fail('frame socket closed'));
        try { encode(); } catch (err) { fail(err.message); }
      });
      server.on('error', (err) => fail(err.message));
      server.listen(file, () => {
        if (stopped) { removeSocket(); return; }
        try {
          fsImpl.chmodSync(file, 0o600);
          requested = true;
          helper.call({ type: 'video-start', socket: file, width, height, fps, format: 'nv12', channel }).catch((err) => fail(err?.code || err?.message));
        } catch (err) { fail(err.message); }
      });
    }

    timer = setTimeout(() => fail('no frames from the screen'), firstFrameTimeoutMs);
    timer.unref?.();
    // Failures are reported after start() returned, like a child process that dies.
    queueMicrotask(() => {
      if (stopped) return;
      try { listen(); } catch (err) { fail(err.message); }
    });
    return {
      stop() {
        if (!stopped) teardown();
      },
    };
  }

  return { detect, status: () => detected, start };
}
