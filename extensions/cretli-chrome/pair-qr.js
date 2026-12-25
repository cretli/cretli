// jsQR 1.4.0, bundled locally from dist/jsQR.js (minified with terser -cm).
import './jsQR.min.js';

const byId = id => document.getElementById(id);
const video = byId('preview');
const scan = byId('scan');
const file = byId('file');
const message = byId('scan-status');
const canvas = document.createElement('canvas');
const context = canvas.getContext('2d', { willReadFrequently: true });
let generation = 0;
let timeout;

function stop() {
  generation++;
  clearTimeout(timeout);
  timeout = undefined;
  video.srcObject?.getTracks().forEach(track => track.stop());
  video.srcObject = null;
  video.hidden = true;
  canvas.width = 0;
  scan.textContent = 'Scan QR code';
  message.textContent = '';
}

function decode(source, width, height) {
  const scale = Math.min(1, 960 / Math.max(width, height));
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  const frame = context.getImageData(0, 0, canvas.width, canvas.height);
  const result = globalThis.jsQR(frame.data, frame.width, frame.height);
  if (!result) return false;
  stop();
  // A QR must never select a server, grant permissions or submit the form.
  const match = /^CRETLI:CHROME:1:([A-HJ-NP-Z2-9]{8})$/.exec(result.data);
  if (!match) {
    message.textContent = 'This is not a Cretli Chrome pairing QR code.';
    return true;
  }
  byId('code').value = match[1];
  message.textContent = 'Code scanned. Verify the server address and click Pair.';
  byId('pair').focus();
  return true;
}

scan.onclick = async () => {
  if (timeout) { stop(); return; }
  stop();
  const id = generation;
  scan.textContent = 'Stop scanning';
  message.textContent = 'Show the QR code from Cretli settings to the camera.';
  timeout = setTimeout(() => {
    stop();
    message.textContent = 'Scan timed out. Generate a fresh code and try again.';
  }, 120000);
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true });
    if (generation !== id) { stream.getTracks().forEach(track => track.stop()); return; }
    video.srcObject = stream;
    video.hidden = false;
    await video.play();
    while (generation === id) {
      if (video.readyState >= 2 && decode(video, video.videoWidth, video.videoHeight)) return;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  } catch {
    if (generation !== id) return;
    stop();
    message.textContent = 'Camera unavailable. Allow camera access, open a QR image or enter the code manually.';
  }
};

byId('image').onclick = () => { stop(); file.click(); };
file.onchange = async () => {
  const image = file.files[0];
  file.value = '';
  if (!image) return;
  stop();
  const id = generation;
  let bitmap;
  try {
    if (image.size > 10 * 1024 * 1024 || !/^image\/(png|jpeg|webp|gif)$/.test(image.type)) throw new Error();
    bitmap = await createImageBitmap(image);
    if (generation === id && !decode(bitmap, bitmap.width, bitmap.height)) throw new Error();
  } catch {
    if (generation === id) {
      stop();
      message.textContent = 'No readable QR code. Choose a clear PNG, JPEG, GIF or WebP under 10 MB.';
    }
  } finally {
    bitmap?.close();
  }
};
byId('pair').addEventListener('click', stop, true);
window.addEventListener('pagehide', stop);
document.addEventListener('visibilitychange', () => { if (document.hidden && timeout) stop(); });
