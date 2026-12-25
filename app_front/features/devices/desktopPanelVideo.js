/** Desktop panel: H.264 decoding of the video stream into the canvas. */

import { STREAM_HEADER_BYTES } from './desktopPanelConstants.js';

/** @typedef {import("./desktopPanel.js").CrDesktopPanel} Panel */

/**
 * @param {Panel} p
 */
export function closeDecoder(p) {
  const decoder = p.decoder;
  p.decoder = null;
  if (decoder && decoder.state !== 'closed') { try { decoder.close(); } catch { /* Already closed. */ } }
}

/**
 * @param {Panel} p
 * @param {any} msg
 * @param {any} ws
 * @param {any} epoch
 */
export async function configureDecoder(p, msg, ws, epoch) {
  closeDecoder(p);
  // Chunks that arrive while the config is checked (the first keyframe) are held, not lost.
  p.configuring = true;
  p.heldChunks = [];
  const VideoDecoderClass = /** @type {any} */ (window).VideoDecoder;
  const description = Uint8Array.from(atob(String(msg.description || '')), (c) => c.charCodeAt(0));
  const config = { codec: String(msg.codec), description, codedWidth: msg.width, codedHeight: msg.height, optimizeForLatency: true };
  try {
    const support = await VideoDecoderClass.isConfigSupported(config);
    if (!support?.supported) throw new Error('unsupported');
  } catch {
    p.configuring = false;
    p.heldChunks = [];
    if (p.stream === ws && epoch === p.epoch) p.fallbackToJpeg('video-decoder-unsupported');
    return;
  }
  if (p.stream !== ws || epoch !== p.epoch) { p.configuring = false; return; }
  const decoder = new VideoDecoderClass({
    output: (frame) => onVideoFrame(p, frame, ws, epoch),
    error: () => { if (p.decoder === decoder) p.fallbackToJpeg('video-decoder-failed'); },
  });
  decoder.configure(config);
  p.decoder = decoder;
  p.needKey = true;
  p.configuring = false;
  for (const chunk of p.heldChunks.splice(0)) decodeChunk(p, chunk, ws);
  p.videoEncoder = msg.encoder || '';
  p.videoActive = true;
  const aspect = msg.width / msg.height;
  if (Number.isFinite(aspect) && Math.abs(aspect - p.aspect) > 0.002) p.aspect = aspect;
  await p.updateComplete;
  const canvas = /** @type {HTMLCanvasElement | null} */ (p.querySelector('.desktop-canvas'));
  if (canvas) { canvas.width = msg.width; canvas.height = msg.height; }
  p.gestures.constrain();
}

/**
 * Feed one H.264 access unit (ArrayBuffer with the 20-byte header) to the decoder, synchronously.
 *
 * @param {Panel} p
 * @param {any} buffer
 * @param {any} ws
 */
export function decodeChunk(p, buffer, ws) {
  if (p.configuring) { p.heldChunks.push(buffer); return; }
  const ack = () => { if (p.stream === ws && ws.readyState === 1) ws.send('{"type":"ack"}'); };
  const view = new DataView(buffer);
  const key = (view.getUint8(1) & 1) === 1;
  const decoder = p.decoder;
  // Without a configured decoder or before the first keyframe a delta cannot be shown.
  if (!decoder || decoder.state !== 'configured' || (p.needKey && !key)) { ack(); return; }
  p.needKey = false;
  p.lastBytes = buffer.byteLength - STREAM_HEADER_BYTES;
  const ChunkClass = /** @type {any} */ (window).EncodedVideoChunk;
  decoder.decode(new ChunkClass({ type: key ? 'key' : 'delta', timestamp: view.getUint32(16, true) * 1000, data: new Uint8Array(buffer, STREAM_HEADER_BYTES) }));
  p.decodeQueue = decoder.decodeQueueSize;
  // The server paces H.264 by socket backlog; the ack only feeds its counters and lease.
  ack();
}

/**
 * Keep only the newest decoded frame and paint it on the next animation frame.
 *
 * @param {Panel} p
 * @param {any} frame
 * @param {any} ws
 * @param {any} epoch
 */
export function onVideoFrame(p, frame, ws, epoch) {
  if (p.stream !== ws || epoch !== p.epoch) { frame.close(); return; }
  if (p.pendingVideoFrame) { p.pendingVideoFrame.close(); p.skippedPaints = (p.skippedPaints || 0) + 1; }
  p.pendingVideoFrame = frame;
  p.recordStats(p.latency, p.lastBytes);
  if (p.connState !== 'live') p.connState = 'live';
  p.reconnectAttempts = 0;
  if (!p.paintHandle) p.paintHandle = requestAnimationFrame(() => { void paintVideo(p, epoch); });
}

/**
 * @param {Panel} p
 * @param {any} epoch
 */
export async function paintVideo(p, epoch) {
  p.paintHandle = 0;
  const frame = p.pendingVideoFrame;
  p.pendingVideoFrame = null;
  if (!frame) return;
  try {
    if (epoch !== p.epoch) return;
    const current = p.canvas();
    const canvas = current && p.hasPicture && current.width === frame.displayWidth && current.height === frame.displayHeight
      ? current : await p.prepareCanvas(frame.displayWidth, frame.displayHeight);
    if (epoch !== p.epoch) return;
    p.context(canvas)?.drawImage(frame, 0, 0);
    p.awaitingPicture = false;
  } finally {
    frame.close();
  }
}

/**
 * @param {Panel} p
 */
export function cancelVideoPaint(p) {
  if (p.paintHandle) cancelAnimationFrame(p.paintHandle);
  p.paintHandle = 0;
  p.pendingVideoFrame?.close();
  p.pendingVideoFrame = null;
}
