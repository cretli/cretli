/**
 * Read-only view of the screen an agent is using. It opens `/ws-desktop` with `hello { observe: true }`, which
 * attaches a receiver to the agent's session on the server: no input, no settings, no lease renewal. Closing the
 * socket only drops the receiver; the agent keeps working.
 */

import { STREAM_HEADER_BYTES } from './desktopPanelConstants.js';

/** Statuses the view reports to its owner. */
export const OBSERVER_STATES = Object.freeze(['connecting', 'live', 'locked', 'ended', 'error']);

/**
 * @param {{ onFrame: (url: string, cursor: {x:number,y:number}|null, bytes: number) => void, onState: (state: string, detail?: string) => void, onMonitors?: (monitors: any[]) => void, onAction?: (action: any) => void, settings?: { fps: number, quality: number, maxSize: number }, WebSocketImpl?: any, urlFactory?: typeof URL.createObjectURL, revoke?: typeof URL.revokeObjectURL }} handlers
 * @returns {{ close: () => void }}
 */
export function openAgentObserver({ onFrame, onState, onMonitors, onAction, settings, WebSocketImpl, urlFactory, revoke }) {
  const Socket = WebSocketImpl || (typeof WebSocket === 'undefined' ? null : WebSocket);
  if (!Socket) { onState('error', 'unsupported'); return { close() {} }; }
  const makeUrl = urlFactory || ((blob) => URL.createObjectURL(blob));
  const dropUrl = revoke || ((url) => URL.revokeObjectURL(url));
  const protocol = typeof location !== 'undefined' && location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new Socket(`${protocol}//${typeof location !== 'undefined' ? location.host : 'localhost'}/ws-desktop`);
  ws.binaryType = 'arraybuffer';
  let closed = false;
  let last = '';
  onState('connecting');
  ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', observe: true, ...(settings ? { settings } : {}) }));
  ws.onmessage = (event) => {
    if (closed) return;
    if (typeof event.data !== 'string') {
      const buffer = /** @type {ArrayBuffer} */ (event.data);
      // Header byte 0: 1 = JPEG. The observer only ever receives JPEG.
      if (buffer.byteLength <= STREAM_HEADER_BYTES || new DataView(buffer).getUint8(0) !== 1) return;
      const url = makeUrl(new Blob([buffer.slice(STREAM_HEADER_BYTES)], { type: 'image/jpeg' }));
      if (last) dropUrl(last);
      last = url;
      const header = new DataView(buffer);
      const x = header.getFloat32(8, true), y = header.getFloat32(12, true);
      onFrame(url, x >= 0 && x <= 1 && y >= 0 && y <= 1 ? { x, y } : null, buffer.byteLength);
      onState('live');
      return;
    }
    let msg = null;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (msg?.type === 'error') onState('error', String(msg.code || 'desktop-failed'));
    else if (msg?.type === 'monitors' && Array.isArray(msg.monitors)) onMonitors?.(msg.monitors);
    else if (msg?.type === 'action' && msg.action) onAction?.(msg.action);
    else if (msg?.type === 'state' && msg.state === 'locked') onState('locked');
    else if (msg?.type === 'state' && msg.state === 'closed') onState('ended');
  };
  ws.onclose = (event) => { if (!closed) onState(event?.code === 4410 ? 'ended' : event?.code === 4404 ? 'ended' : 'error', event?.code === 4404 ? 'desktop-no-agent' : undefined); };
  const heartbeat = setInterval(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'ping', t: Date.now() })); }, 15000);
  return {
    close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      if (last) dropUrl(last);
      last = '';
      try { ws.close(); } catch { /* Already closed. */ }
    },
  };
}
