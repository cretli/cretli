import { isBrowserOwnerSessionActive } from '../auth.js';
import { getDesktopService } from './service.js';

export const DESKTOP_STREAM_PATH = '/ws-desktop';
/**
 * Binary frame header (little endian), then the payload:
 * u8 kind (1 JPEG, 2 H.264 access unit in AVCC form), u8 flags (bit 0: keyframe), u16 reserved,
 * u32 sequence, f32 cursor x, f32 cursor y (-1 when unknown), u32 timestamp in ms.
 */
export const FRAME_HEADER_BYTES = 20;
const MAX_MESSAGE = 64 * 1024;
const KINDS = { jpeg: 1, h264: 2 };

export function isDesktopStreamPath(urlPath) {
  return urlPath === DESKTOP_STREAM_PATH || urlPath.endsWith(DESKTOP_STREAM_PATH);
}

/** @param {import('./service.js').DesktopFrame} frame */
export function encodeFrame({ kind = 'jpeg', key = true, seq, timestamp = 0, data, cursorX, cursorY }) {
  const header = Buffer.alloc(FRAME_HEADER_BYTES);
  header.writeUInt8(KINDS[kind] || 1, 0);
  header.writeUInt8(key ? 1 : 0, 1);
  header.writeUInt32LE(seq >>> 0, 4);
  header.writeFloatLE(Number.isFinite(cursorX) ? cursorX : -1, 8);
  header.writeFloatLE(Number.isFinite(cursorY) ? cursorY : -1, 12);
  header.writeUInt32LE(Math.max(0, Math.trunc(timestamp) || 0) >>> 0, 16);
  return Buffer.concat([header, data]);
}

/**
 * One socket per desktop session. The session itself is created over the CSRF-protected HTTP
 * route; the socket only proves ownership with the same cookie and the random session id.
 * Input sent here is fire-and-forget (ordered by the helper queue), so typing and pointer moves
 * never wait for a network round trip.
 * @param {import('ws').WebSocket} ws
 * @param {{ owner: string, service?: ReturnType<typeof getDesktopService> }} options
 */
export function handleDesktopStream(ws, { owner, service = getDesktopService() }) {
  /** @type {string | null} */
  let id = null;
  /** Read-only watcher of the agent session: the only message types it may send. */
  let observer = null;
  let closed = false;
  const send = (message) => { if (!closed && ws.readyState === 1) ws.send(JSON.stringify(message)); };
  const fail = (err) => send({ type: 'error', code: typeof err?.code === 'string' ? err.code : 'desktop-failed' });
  const sink = {
    frame(frame) { if (!closed && ws.readyState === 1) ws.send(encodeFrame(frame), { binary: true }); },
    state(state) {
      send({ type: 'state', state });
      if (state === 'closed') ws.close(4410, 'session-closed');
    },
    video(config) { send({ type: 'video', ...config }); },
    cursor(x, y) { send({ type: 'cursor', x, y }); },
    /** Watcher only: where each monitor lies in a picture of the whole workspace. */
    monitors(monitors) { send({ type: 'monitors', monitors }); },
    /** Watcher only: what the agent does and where (fractions of the picture); never typed text or keys. */
    action({ op, x, y, x2, y2, button, double, name, box }) { send({ type: 'action', action: { op, x, y, x2, y2, button, double, name, box } }); },
    /** Input desktop name: "Default", or "Winlogon" while a UAC prompt or the lock screen is shown. */
    desktop(name) { send({ type: 'desktop', name }); },
    /** Bytes queued in this socket but not yet written to the network. */
    backlog() { return ws.bufferedAmount || 0; },
  };
  ws.on('error', () => {});
  ws.on('close', () => {
    closed = true;
    observer?.stop();
    observer = null;
    if (id) void service.streamStop(owner, id, sink);
  });
  ws.on('message', (data, isBinary) => {
    const text = isBinary ? '' : String(data);
    if (isBinary || text.length > MAX_MESSAGE) { ws.close(1009, 'invalid'); return; }
    if (!isBrowserOwnerSessionActive(owner)) { ws.close(4401, 'login-required'); return; }
    let msg;
    try { msg = JSON.parse(text); } catch { ws.close(1007, 'invalid'); return; }
    if (msg?.type === 'hello' && msg.observe === true) {
      // Observe: a read-only picture of the agent's session. It has no session id and cannot start or steer anything.
      if (id || observer) { ws.close(1008, 'invalid'); return; }
      try { observer = service.observe(sink, msg.settings); } catch (err) { fail(err); ws.close(err?.code === 'desktop-no-agent' ? 4404 : 1011, 'observe-failed'); return; }
      send({ type: 'ready', observe: true });
      return;
    }
    if (observer) {
      // Observer sockets accept only a heartbeat and the (ignored) frame credit; anything that could act is refused.
      if (msg?.type === 'ping') send({ type: 'pong', t: msg.t, server: null });
      else if (msg?.type !== 'ack') send({ type: 'error', code: 'observer-read-only' });
      return;
    }
    switch (msg?.type) {
      case 'hello':
        if (id || typeof msg.id !== 'string') { ws.close(1008, 'invalid'); return; }
        id = msg.id;
        service.streamStart(owner, id, msg.settings || {}, sink, Number(msg.window) || 2)
          .then(() => send({ type: 'ready' }))
          .catch((err) => { fail(err); ws.close(err?.code === 'session-expired' ? 4410 : 1011, 'stream-failed'); });
        return;
      case 'ack':
        if (id) service.streamAck(owner, id, Number(msg.count) || 1).catch(fail);
        return;
      case 'settings':
        if (id) service.streamConfig(owner, id, msg.settings || {}).catch(fail);
        return;
      case 'ping':
        // Heartbeat: renews the session lease on a still screen (no frames, no acks) and gives the
        // client a real round-trip time through the helper.
        // Answer at once so the page sees the network round trip; renew the lease in the background.
        if (id) {
          let server = null;
          try { server = service.streamStats(owner, id); } catch (err) { fail(err); return; }
          send({ type: 'pong', t: msg.t, server });
          service.keepalive(owner, id).catch(fail);
        }
        return;
      case 'input':
        if (id) service.input(owner, id, msg.event).catch(fail);
        return;
      default:
        ws.close(1008, 'invalid');
    }
  });
}
