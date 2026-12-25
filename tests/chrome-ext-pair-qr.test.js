import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import sharp from 'sharp';
import { pairingQr } from '../app_front/features/settings/pairingQr.js';

const read = file => fs.readFileSync(new URL('../extensions/cretli-chrome/' + file, import.meta.url), 'utf8');

test('settings QR decodes offline, only fills code and stops camera', async () => {
  const gif = Buffer.from(pairingQr('ABCD2345').split(',')[1], 'base64');
  const { data, info } = await sharp(gif).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let stopped = false;
  const elements = {
    preview: { play: async () => {}, readyState: 2, videoWidth: info.width, videoHeight: info.height },
    pair: { addEventListener() {}, focus() {} }, code: {}, scan: {}, file: {}, image: {}, 'scan-status': {},
  };
  const ctx = vm.createContext({
    setTimeout, clearTimeout, window: { addEventListener() {} },
    navigator: { mediaDevices: { getUserMedia: async () => ({
      getTracks: () => [{ stop() { stopped = true; } }],
    }) } },
    document: {
      addEventListener() {}, getElementById: id => elements[id],
      createElement: () => ({ getContext: () => ({
        drawImage() {}, getImageData: () => ({ ...info, data: new Uint8ClampedArray(data) }),
      }) }),
    },
  });
  vm.runInContext(read('jsQR.min.js'), ctx);
  vm.runInContext(read('pair-qr.js').replace(/^import .*;$/m, ''), ctx);
  await elements.scan.onclick();
  assert.equal(elements.code.value, 'ABCD2345');
  assert.equal(stopped, true);
  assert.equal(elements.preview.srcObject, null);
  ctx.jsQR = () => ({ data: 'wss://example.com/ABCD2345' });
  elements.code.value = '';
  await elements.scan.onclick();
  assert.equal(elements.code.value, '');
  assert.match(elements['scan-status'].textContent, /not a Cretli/);
});

test('phone scanner decodes the desktop QR and closes the rear camera before confirmation', async t => {
  const { default: qrcode } = await import('../extensions/cretli-chrome/qrcode.min.js');
  const { scanChromeQr } = await import('../app_front/features/settings/scanChromeQr.js');
  const ticket = 'e3'.repeat(24);
  const qr = qrcode(0, 'M');
  qr.addData('cretli://pair-chrome/' + ticket);
  qr.make();
  const gif = Buffer.from(qr.createDataURL(6, 24).split(',')[1], 'base64');
  const { data, info } = await sharp(gif).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let stopped = false;
  const video = { play: async () => {}, getClientRects: () => [1], readyState: 2, videoWidth: info.width, videoHeight: info.height };
  const doc = globalThis.document;
  const devices = navigator.mediaDevices;
  t.after(() => { globalThis.document = doc; navigator.mediaDevices = devices; });
  globalThis.document = { createElement: () => ({ getContext: () => ({
    drawImage() {}, getImageData: () => ({ ...info, data: new Uint8ClampedArray(data) }),
  }) }) };
  navigator.mediaDevices = { getUserMedia: async constraints => {
    assert.equal(constraints.video.facingMode.ideal, 'environment');
    return { getTracks: () => [{ stop() { stopped = true; } }] };
  } };
  assert.equal(await scanChromeQr(video, AbortSignal.timeout(3000)), ticket);
  assert.equal(stopped, true);
  assert.equal(video.srcObject, null);
});
