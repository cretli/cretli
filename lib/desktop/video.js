import { spawn, execFile } from 'node:child_process';
import { windowsHelperEnv } from './windows-env.js';

/**
 * Hardware H.264 mode: ffmpeg captures the desktop with Desktop Duplication (`ddagrab`), encodes
 * it on the GPU and writes FLV to stdout. FLV is used only as framing: every tag is exactly one
 * encoded frame, written as soon as it exists, and the sequence header is the
 * AVCDecoderConfigurationRecord that WebCodecs takes as `description`.
 */

/** Encoder preference: GPU encoders first, software x264 as the last resort. */
export const ENCODERS = Object.freeze(['h264_nvenc', 'h264_amf', 'h264_qsv', 'h264_mf', 'libx264']);

const PROBE_TIMEOUT_MS = 20000;

const run = (file, args, timeout = PROBE_TIMEOUT_MS) => new Promise((resolve) => {
  execFile(file, args, { env: windowsHelperEnv(), windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
    (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
});

/** Windows ffmpeg candidates: env override, the winget Gyan package, then everything on PATH. */
async function candidates() {
  const list = [];
  if (process.env.CRETLI_DESKTOP_FFMPEG) list.push(process.env.CRETLI_DESKTOP_FFMPEG);
  const script = [
    "$c = @()",
    "$c += Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Microsoft\\WinGet\\Packages\\Gyan.FFmpeg*\\*\\bin\\ffmpeg.exe') -ErrorAction SilentlyContinue | ForEach-Object FullName",
    "$c += Get-ChildItem (Join-Path $env:ProgramFiles 'ffmpeg\\bin\\ffmpeg.exe') -ErrorAction SilentlyContinue | ForEach-Object FullName",
    "$c += Get-Command ffmpeg -All -ErrorAction SilentlyContinue | ForEach-Object Source",
    "$c | Select-Object -Unique",
  ].join('; ');
  const found = await run('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script]);
  for (const line of found.stdout.split(/\r?\n/).map((v) => v.trim()).filter(Boolean)) {
    if (process.platform === 'win32') { list.push(line); continue; }
    const unix = await new Promise((resolve) => execFile('wslpath', ['-u', line], { timeout: 3000 }, (err, out) => resolve(err ? '' : String(out).trim())));
    if (unix) list.push(unix);
  }
  return [...new Set(list)];
}

/** Arguments for one encoder; bitrate in kbit/s. All of them: no B-frames, low latency, GOP = 1 s (after a congestion drop the picture resumes within a second). */
export function encoderArgs(encoder, { bitrate, fps }) {
  const rate = `${bitrate}k`, gop = String(Math.max(15, fps));
  // A VBV of about a quarter second keeps keyframes from turning into latency spikes.
  const common = ['-b:v', rate, '-maxrate', rate, '-bufsize', `${Math.max(200, Math.round(bitrate / 4))}k`, '-bf', '0', '-g', gop];
  switch (encoder) {
    // VBR with a cap: a still screen encodes to tiny skip frames instead of CBR padding.
    // -delay 0 and no lookahead: every frame leaves the encoder as soon as it is encoded.
    case 'h264_nvenc': return ['-c:v', 'h264_nvenc', '-preset', 'p1', '-tune', 'ull', '-zerolatency', '1', '-delay', '0', '-rc-lookahead', '0', '-no-scenecut', '1', '-forced-idr', '1', '-rc', 'vbr', '-cq', '23', '-profile:v', 'high', ...common];
    case 'h264_amf': return ['-c:v', 'h264_amf', '-usage', 'ultralowlatency', '-rc', 'cbr', ...common];
    case 'h264_qsv': return ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-look_ahead', '0', ...common];
    case 'h264_mf': return ['-c:v', 'h264_mf', '-hw_encoding', '1', '-scenario', 'display_remoting', '-rate_control', 'cbr', ...common];
    default: return ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', ...common];
  }
}

/**
 * Full ffmpeg command line. NVENC takes the D3D11 frames directly at native size; any scaling or
 * another encoder downloads the frame once and scales on the CPU (scale_d3d11 is unreliable).
 * @param {{ encoder: string, fps: number, bitrate: number, width: number, height: number, native: boolean, outputIndex?: number }} o
 */
export function videoArgs(o) {
  // dup_frames=0 would send nothing (not even a first frame) on a still screen.
  const grab = `ddagrab=output_idx=${o.outputIndex || 0}:framerate=${o.fps}:draw_mouse=1:dup_frames=1`;
  const zeroCopy = o.encoder === 'h264_nvenc' && o.native;
  const filter = zeroCopy ? [] : ['-vf', `hwdownload,format=bgra,scale=${o.width}:${o.height}:flags=bilinear,format=${o.encoder === 'libx264' ? 'yuv420p' : 'nv12'}`];
  return ['-hide_banner', '-loglevel', 'error', '-nostdin', '-fflags', 'nobuffer', '-flags', 'low_delay', '-f', 'lavfi', '-i', grab, ...filter,
    ...encoderArgs(o.encoder, o), '-an', '-flush_packets', '1', '-f', 'flv', '-'];
}

/** @type {Promise<{ available: boolean, ffmpeg?: string, encoder?: string, reason?: string }> | null} */
let detection = null;
/** @type {{ available: boolean, ffmpeg?: string, encoder?: string, reason?: string } | null} */
let detected = null;

/** Find an ffmpeg with ddagrab and the first H.264 encoder that really works on this PC (cached). */
export function detectVideo({ force = false } = {}) {
  if (detection && !force) return detection;
  detection = (async () => {
    for (const file of await candidates()) {
      const filters = await run(file, ['-hide_banner', '-filters']);
      if (!/\bddagrab\b/.test(filters.stdout)) continue;
      const wanted = process.env.CRETLI_DESKTOP_ENCODER;
      for (const encoder of wanted ? [wanted] : ENCODERS) {
        // A real 3-frame encode: a listed encoder may still lack the matching GPU or driver.
        const probe = ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'ddagrab=framerate=10:dup_frames=1', '-frames:v', '3',
          '-vf', `hwdownload,format=bgra,scale=320:320,format=${encoder === 'libx264' ? 'yuv420p' : 'nv12'}`, ...encoderArgs(encoder, { bitrate: 1000, fps: 10 }), '-f', 'null', '-'];
        if ((await run(file, probe)).ok) return (detected = { available: true, ffmpeg: file, encoder });
      }
      return (detected = { available: false, ffmpeg: file, reason: 'no-encoder' });
    }
    return (detected = { available: false, reason: 'ffmpeg-missing' });
  })().catch(() => (detected = { available: false, reason: 'probe-failed' }));
  return detection;
}

/** Last detection result without waiting; null while the probe still runs or never started. */
export const videoStatus = () => detected;

/** Codec string for WebCodecs from an AVCDecoderConfigurationRecord (avc1.PPCCLL). */
export function codecString(record) {
  const hex = (n) => n.toString(16).padStart(2, '0');
  return `avc1.${hex(record[1])}${hex(record[2])}${hex(record[3])}`;
}

/**
 * Incremental FLV demuxer for the video track.
 * @param {{ config: (c: { codec: string, description: Buffer }) => void, frame: (f: { key: boolean, timestamp: number, data: Buffer }) => void }} on
 */
export function createFlvParser(on) {
  let buffer = Buffer.alloc(0);
  let headerDone = false;
  return (chunk) => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    if (!headerDone) {
      if (buffer.length < 13) return;
      if (buffer.toString('latin1', 0, 3) !== 'FLV') throw new Error('video-stream-invalid');
      buffer = buffer.subarray(buffer.readUInt32BE(5) + 4);
      headerDone = true;
    }
    while (buffer.length >= 11) {
      const type = buffer[0];
      const size = buffer.readUIntBE(1, 3);
      if (buffer.length < 11 + size + 4) return;
      const timestamp = buffer.readUIntBE(4, 3) | (buffer[7] << 24);
      const body = buffer.subarray(11, 11 + size);
      buffer = buffer.subarray(11 + size + 4);
      // Only AVC video tags (codec id 7); script data and others are skipped.
      if (type !== 9 || body.length < 5 || (body[0] & 0x0f) !== 7) continue;
      const packet = body[1];
      const payload = Buffer.from(body.subarray(5));
      if (packet === 0) on.config({ codec: codecString(payload), description: payload });
      else if (packet === 1 && payload.length) on.frame({ key: (body[0] >> 4) === 1, timestamp, data: payload });
    }
  };
}

/**
 * Start one encoder process.
 * @param {{ ffmpeg: string, encoder: string, fps: number, bitrate: number, width: number, height: number, native: boolean }} options
 * @param {{ config: (c: { codec: string, description: Buffer }) => void, frame: (f: { key: boolean, timestamp: number, data: Buffer }) => void, exit: (code: string, detail: string) => void }} on
 */
export function startVideo(options, on, { log = console } = {}) {
  const child = spawn(options.ffmpeg, videoArgs(options), { env: windowsHelperEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '', stopped = false, frames = 0;
  const parse = createFlvParser({ config: on.config, frame: (f) => { frames++; on.frame(f); } });
  child.stdout.on('data', (chunk) => {
    try { parse(chunk); } catch { child.kill(); }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text) => { stderr = (stderr + text).slice(-2000); });
  child.on('error', (err) => { if (!stopped) { stopped = true; on.exit('video-failed', err.message); } });
  child.on('exit', (code, signal) => {
    if (stopped) return;
    stopped = true;
    const detail = stderr.trim().split(/\r?\n/).slice(-4).join(' | ');
    log.warn?.(`[desktop] ffmpeg (${options.encoder}) exited ${signal || code} after ${frames} frames${detail ? `: ${detail}` : ''}`);
    on.exit('video-failed', detail);
  });
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      child.kill();
    },
  };
}

/** Even output size for the scaled stream (H.264 needs even dimensions). */
export function videoSize(width, height, maxSize) {
  const scale = Math.min(1, maxSize / Math.max(width, height));
  const even = (n) => Math.max(2, Math.floor(n / 2) * 2);
  return { width: even(width * scale), height: even(height * scale), native: scale >= 1 && width % 2 === 0 && height % 2 === 0 };
}

/** Bitrate (kbit/s) for the shared quality presets. */
export const videoBitrate = (quality) => (quality <= 50 ? 2500 : quality <= 70 ? 4500 : 8000);
