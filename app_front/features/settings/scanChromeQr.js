// The camera is only active while this settings panel is visible.
export async function scanChromeQr(video, signal) {
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } } });
  const canvas = document.createElement('canvas');
  const stop = () => {
    stream.getTracks().forEach(track => track.stop());
    if (video.srcObject === stream) video.srcObject = null;
  };
  signal.addEventListener('abort', stop);
  try {
    signal.throwIfAborted();
    video.hidden = false;
    video.srcObject = stream;
    await video.play();
    const { default: jsQR } = await import('jsqr');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    while (!signal.aborted && video.getClientRects().length && !document.hidden) {
      if (video.readyState >= 2 && video.videoWidth && ctx) {
        const scale = Math.min(1, 960 / Math.max(video.videoWidth, video.videoHeight));
        canvas.width = Math.round(video.videoWidth * scale);
        canvas.height = Math.round(video.videoHeight * scale);
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const qr = jsQR(frame.data, frame.width, frame.height);
        if (qr) return /^(?:cretli:\/\/pair-chrome\/|CRETLI:PHONE:1:)([a-f0-9]{48})$/.exec(qr.data)?.[1] || '';
      }
      await new Promise(resolve => setTimeout(resolve, 180));
    }
    return null;
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
  }
}
