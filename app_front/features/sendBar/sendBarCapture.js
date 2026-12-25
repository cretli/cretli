import { getMobileBridge } from '../../core/mobileBridge.js';
import { t } from '../../i18n/index.js';
import { readNativeClipboardImage, rememberClipboardImage } from './sendBarClipboardSuggestion.js';

/** Capture-only uploader: the caller uploads the file itself. */
const keepFileOnly = async (file) => ({ ok: true, path: '', file });

/**
 * Clipboard image as a File for composers that upload on their own (new-chat dialog).
 * @returns {Promise<{ ok: boolean, file?: File, error?: string }>}
 */
export function captureClipboardImageFile() {
  return captureClipboardScreenshot(keepFileOnly);
}

/**
 * One frame of a shared screen/tab as a File (desktop browsers with getDisplayMedia).
 * @returns {Promise<{ ok: boolean, file?: File, error?: string }>}
 */
export function captureScreenImageFile() {
  return captureChromeScreenshot(keepFileOnly);
}

/** @returns {boolean} true where a screen/tab capture can be offered. */
export function canCaptureScreen() {
  return typeof navigator?.mediaDevices?.getDisplayMedia === 'function' && !isMobileLikeDevice();
}

export async function captureClipboardScreenshot(uploadScreenshot) {
  if (typeof window === 'undefined') {
    return {
      ok: false,
      error: t('sendBar.windowMissing'),
      debug: buildCaptureDebugInfo({ reason: 'window-missing' }),
    };
  }
  if (getMobileBridge()?.clipboardImages) {
    const blob = await readNativeClipboardImage();
    if (blob) {
      void rememberClipboardImage(blob);
      const file = new File([blob], `clipboard-${Date.now()}.png`, { type: blob.type || 'image/png' });
      return { ...(await uploadScreenshot(file)), file };
    }
    // An app found to have no native clipboard falls through to the browser path.
    if (getMobileBridge()?.clipboardImages) {
      return { ok: false, error: t('sendBar.clipboardNoImage'), debug: buildCaptureDebugInfo({ reason: 'clipboard-no-image' }) };
    }
  }
  if (!navigator?.clipboard?.read) {
    return {
      ok: false,
      error: t('sendBar.clipboardReadUnsupported'),
      debug: buildCaptureDebugInfo({ reason: 'clipboard-read-missing' }),
    };
  }

  try {
    const clipboardItems = await navigator.clipboard.read();
    if (!Array.isArray(clipboardItems) || clipboardItems.length === 0) {
      return {
        ok: false,
        error: t('sendBar.clipboardIsEmpty'),
        debug: buildCaptureDebugInfo({ reason: 'clipboard-empty' }),
      };
    }

    for (const item of clipboardItems) {
      const imageType = (item.types || []).find((type) => type.startsWith('image/'));
      if (!imageType) continue;
      const blob = await item.getType(imageType);
      void rememberClipboardImage(blob);
      const file = new File([blob], `clipboard-${Date.now()}.png`, {
        type: blob.type || imageType || 'image/png',
      });
      const result = await uploadScreenshot(file);
      return { ...result, file };
    }

    return {
      ok: false,
      error: t('sendBar.clipboardNoImage'),
      debug: buildCaptureDebugInfo({ reason: 'clipboard-no-image' }),
    };
  } catch (error) {
    const errorName =
      error && typeof error === 'object' && 'name' in error ? String(error.name || '') : '';
    const errorMessage =
      error && typeof error === 'object' && 'message' in error
        ? String(error.message || '')
        : String(error || '');
    if (
      errorName === 'NotAllowedError'
      || errorName === 'SecurityError'
      || /denied|notallowed|permission/i.test(errorMessage)
    ) {
      return {
        ok: false,
        error: t('sendBar.clipboardPermissionDenied'),
        debug: buildCaptureDebugInfo({
          reason: 'clipboard-permission-denied',
          errorName,
          errorMessage,
        }),
      };
    }
    return {
      ok: false,
      error: t('sendBar.clipboardReadFailed'),
      debug: buildCaptureDebugInfo({
        reason: 'clipboard-read-error',
        errorName,
        errorMessage,
      }),
    };
  }
}

export async function captureChromeScreenshot(uploadScreenshot) {
  if (typeof window === 'undefined') {
    return {
      ok: false,
      error: t('sendBar.windowMissing'),
      debug: buildCaptureDebugInfo({ reason: 'window-missing' }),
    };
  }
  if (!navigator?.mediaDevices?.getDisplayMedia) {
    return {
      ok: false,
      error: t('sendBar.getDisplayMediaMissing'),
      debug: buildCaptureDebugInfo({ reason: 'getDisplayMedia-missing' }),
    };
  }

  let stream = null;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: isMobileLikeDevice() ? true : { displaySurface: 'browser' },
      audio: false,
    });
    const track = stream.getVideoTracks && stream.getVideoTracks()[0];
    if (!track) {
      return {
        ok: false,
        error: t('sendBar.videoTrackMissing'),
        debug: buildCaptureDebugInfo({ reason: 'video-track-missing' }),
      };
    }
    const bitmap = await grabFrameFromTrack(track);
    if (!bitmap) {
      return {
        ok: false,
        error: t('sendBar.frameGrabFailed'),
        debug: buildCaptureDebugInfo({ reason: 'frame-grab-failed' }),
      };
    }
    const file = await imageBitmapToPngFile(bitmap);
    if (typeof bitmap.close === 'function') bitmap.close();
    const result = await uploadScreenshot(file);
    return { ...result, file };
  } catch (error) {
    const errorName =
      error && typeof error === 'object' && 'name' in error ? String(error.name || '') : '';
    const message =
      error && typeof error === 'object' && 'message' in error
        ? String(error.message || '')
        : String(error || '');
    if (
      errorName === 'NotAllowedError'
      || errorName === 'PermissionDeniedError'
      || /denied|notallowed|cancel/i.test(message)
    ) {
      return {
        ok: false,
        error: t('sendBar.captureCancelled'),
        debug: buildCaptureDebugInfo({
          reason: 'permission-denied-or-cancelled',
          errorName,
          errorMessage: message,
        }),
      };
    }
    return {
      ok: false,
      error: message || t('sendBar.chromeCaptureFailed'),
      debug: buildCaptureDebugInfo({
        reason: 'getDisplayMedia-throw',
        errorName,
        errorMessage: message,
      }),
    };
  } finally {
    stream?.getTracks?.().forEach((track) => track.stop());
  }
}

function grabFrameFromTrack(track) {
  if (typeof ImageCapture === 'function') {
    try {
      const imageCapture = new ImageCapture(track);
      return imageCapture.grabFrame();
    } catch {}
  }
  return captureFrameWithVideo(track);
}

function captureFrameWithVideo(track) {
  return new Promise((resolve) => {
    const stream = new MediaStream([track]);
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    video.onloadeddata = async () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, video.videoWidth || 1);
        canvas.height = Math.max(1, video.videoHeight || 1);
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const bitmap = await createImageBitmap(canvas);
        resolve(bitmap);
      } catch {
        resolve(null);
      } finally {
        stream.getTracks().forEach((streamTrack) => streamTrack.stop());
      }
    };
    video.onerror = () => {
      stream.getTracks().forEach((streamTrack) => streamTrack.stop());
      resolve(null);
    };
    video.play().catch(() => {
      stream.getTracks().forEach((streamTrack) => streamTrack.stop());
      resolve(null);
    });
  });
}

function imageBitmapToPngFile(bitmap) {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width || 1;
    canvas.height = bitmap.height || 1;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      reject(new Error(t('sendBar.canvasContextMissing')));
      return;
    }
    ctx.drawImage(bitmap, 0, 0);
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error(t('sendBar.pngCreateFailed')));
        return;
      }
      resolve(new File([blob], `chrome-screen-${Date.now()}.png`, { type: 'image/png' }));
    }, 'image/png');
  });
}

export function isMobileLikeDevice() {
  if (typeof navigator === 'undefined') return false;
  return /Android|iPhone|iPad|iPod|Mobi/i.test(navigator.userAgent || '');
}

export function buildCaptureDebugInfo(extra = {}) {
  return {
    ...extra,
    isSecureContext: typeof window !== 'undefined' ? window.isSecureContext : false,
    protocol: typeof location !== 'undefined' ? location.protocol : '',
    origin: typeof location !== 'undefined' ? location.origin : '',
    host: typeof location !== 'undefined' ? location.host : '',
    hasMediaDevices: !!navigator?.mediaDevices,
    hasGetDisplayMedia: typeof navigator?.mediaDevices?.getDisplayMedia === 'function',
    documentHasFocus: typeof document !== 'undefined' ? document.hasFocus() : false,
    visibilityState: typeof document !== 'undefined' ? document.visibilityState : '',
  };
}
