// Offscreen canvas encoder: only extension-origin messages can feed bounded JPEG frames.
let recording;
let tail = Promise.resolve();
const MAX_BYTES = 18 * 1024 * 1024;

async function command(message) {
  if (message.action === 'start') {
    if (recording) throw new Error('E_BUSY');
    const canvas = document.getElementById('video');
    canvas.width = message.width;
    canvas.height = message.height;
    const stream = canvas.captureStream(15);
    const mimeType = ['video/webm;codecs=vp8', 'video/webm'].find((type) => MediaRecorder.isTypeSupported(type));
    if (!mimeType) { stream.getTracks().forEach((track) => track.stop()); throw new Error('E_TYPE'); }
    const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 1_500_000 });
    const state = { id: message.id, canvas, stream, recorder, chunks: [], bytes: 0, failed: false, frames: 0 };
    recording = state;
    recorder.ondataavailable = ({ data }) => {
      state.bytes += data.size;
      if (state.bytes > MAX_BYTES) { state.failed = true; state.chunks = []; }
      if (!state.failed) state.chunks.push(data);
    };
    recorder.onerror = () => { state.failed = true; };
    state.heartbeat = setInterval(() => { canvas.getContext('2d').drawImage(canvas, 0, 0); }, 100);
    recorder.start(500);
    return { ok: true };
  }
  const state = recording;
  if (!state || state.id !== message.id) throw new Error('E_NO_TAB');
  if (message.action === 'frame') {
    if (state.failed) throw new Error('E_LIMIT');
    if (typeof message.data !== 'string' || message.data.length > 2_000_000) throw new Error('E_LIMIT');
    const bytes = Uint8Array.from(atob(message.data), (char) => char.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    try {
      const ctx = state.canvas.getContext('2d');
      const scale = Math.min(state.canvas.width / image.width, state.canvas.height / image.height);
      ctx.fillStyle = '#111'; ctx.fillRect(0, 0, state.canvas.width, state.canvas.height);
      ctx.drawImage(image, (state.canvas.width - image.width * scale) / 2, (state.canvas.height - image.height * scale) / 2, image.width * scale, image.height * scale);
    }
    finally { image.close(); }
    state.frames++;
    return { ok: true };
  }
  if (message.action === 'stop') {
    clearInterval(state.heartbeat);
    if (state.recorder.state !== 'inactive') {
      await new Promise((resolve) => { state.recorder.onstop = resolve; state.recorder.stop(); });
      state.stream.getTracks().forEach((track) => track.stop());
      state.blob = new Blob(state.chunks, { type: 'video/webm' });
      state.chunks = [];
    }
    if (state.failed || !state.frames || !state.blob?.size) throw new Error(state.failed ? 'E_LIMIT' : 'E_TYPE');
    return { ok: true, size: state.blob.size, frames: state.frames };
  }
  if (message.action === 'chunk') {
    const bytes = new Uint8Array(await state.blob.slice(message.offset, message.offset + 192 * 1024).arrayBuffer());
    let value = '';
    for (const byte of bytes) value += String.fromCharCode(byte);
    return { ok: true, data: btoa(value) };
  }
  if (message.action === 'discard') {
    clearInterval(state.heartbeat);
    if (state.recorder.state !== 'inactive') state.recorder.stop();
    state.stream.getTracks().forEach((track) => track.stop());
    recording = null;
    return { ok: true };
  }
  throw new Error('E_INVALID_ARGS');
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.target !== 'cretli-recorder' || sender.id !== chrome.runtime.id || sender.tab) return false;
  const next = tail.then(() => command(message));
  tail = next.catch(() => {});
  next.then(reply, (error) => reply({ ok: false, error: error.message }));
  return true;
});
