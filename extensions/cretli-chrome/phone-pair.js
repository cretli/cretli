import qrcode from './qrcode.min.js';
import { askWorker, DEFAULT_URL } from './messaging.js';
import { releaseOrigin, updatePermission } from './updates.js';

const el = id => document.getElementById(id);
const button = el('phone');
const image = el('phone-qr');
const status = el('phone-status');
let pending;

function cancel(text = '') {
  clearTimeout(pending?.timer);
  pending?.socket?.close();
  pending = null;
  image.hidden = true;
  image.removeAttribute('src');
  status.textContent = text;
  button.textContent = 'Show QR code for phone';
}

button.onclick = async () => {
  if (pending) return cancel();
  if (el('pair').disabled) return;
  if (!el('preview').hidden) el('scan').click();
  const serverUrl = el('url').value.trim() || DEFAULT_URL;
  const attempt = {};
  pending = attempt;
  button.textContent = 'Cancel QR pairing';
  status.textContent = 'Connecting to Cretli…';
  try {
    const origin = releaseOrigin(serverUrl);
    const granted = await chrome.permissions.request({ origins: [updatePermission(serverUrl)] });
    if (pending !== attempt) return;
    if (!granted) return cancel('Allow access to your Cretli server to continue.');
    const response = await fetch(origin + '/api/health', {
      credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10000),
    });
    if (pending !== attempt) return;
    if (!response.ok) return cancel('Check your Cretli server address.');
    const socket = attempt.socket = new WebSocket(serverUrl);
    attempt.timer = setTimeout(() => cancel('QR expired. Show a new code.'), 120000);
    socket.onopen = () => {
      if (pending === attempt) socket.send(JSON.stringify({ type: 'qr-wait' }));
    };
    socket.onclose = () => {
      if (pending === attempt) cancel('QR session ended. Check your server version or use a manual code.');
    };
    socket.onmessage = async event => {
      if (pending !== attempt) return;
      let msg;
      try { msg = JSON.parse(event.data); } catch { return cancel('Invalid response.'); }
      if (msg?.type === 'qr-ticket' && /^[a-f0-9]{48}$/.test(msg.ticket)) {
        const qr = qrcode(0, 'M');
        qr.addData('cretli://pair-chrome/' + msg.ticket);
        qr.make();
        image.src = qr.createDataURL(6, 24);
        image.hidden = false;
        status.textContent = 'Scan with your phone camera or in Cretli → Settings → Interface → Browser → Scan QR from computer. Confirm ' + msg.ticket.slice(-6).toUpperCase() + '.';
        return;
      }
      if (image.hidden || msg?.type !== 'qr-approved' || !/^[A-Z2-9]{8}$/.test(msg.code)) return cancel('Invalid response.');
      cancel();
      button.disabled = el('pair').disabled = true;
      status.textContent = 'Pairing…';
      try {
        const result = await askWorker({ type: 'pair', serverUrl, code: msg.code });
        status.textContent = result.connectionError || (result.paired ? 'Paired.' : 'Pairing failed. Try again.');
      } catch {
        status.textContent = 'Pairing failed. Try again.';
      } finally {
        button.disabled = el('pair').disabled = false;
      }
    };
  } catch {
    if (pending === attempt) cancel('Cannot connect. Check the server address and access permissions.');
  }
};
for (const [id, event] of [['url', 'input'], ['pair', 'click'], ['scan', 'click'], ['image', 'click']]) {
  el(id).addEventListener(event, () => cancel(), true);
}
window.addEventListener('pagehide', () => cancel());
