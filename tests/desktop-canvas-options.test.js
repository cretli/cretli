import test from 'node:test';
import assert from 'node:assert/strict';
import { canvasOptions } from '../app_front/features/devices/desktopPanelConstants.js';

test('Android draws the desktop picture through the regular compositor', () => {
  const webView = 'Mozilla/5.0 (Linux; Android 16; Phone; wv) AppleWebKit/537.36 Version/4.0 Chrome/140.0 Mobile Safari/537.36';
  assert.deepEqual(canvasOptions(webView), { alpha: false, desynchronized: false });
});

test('other platforms keep the low-latency canvas', () => {
  assert.deepEqual(canvasOptions('Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0'), { alpha: false, desynchronized: true });
});
