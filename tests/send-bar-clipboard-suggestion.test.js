import assert from 'node:assert/strict';
import {
  clipboardImageKey,
  hashImageBytes,
  isClipboardImageSeen,
  isClipboardReadGranted,
  markClipboardImageSeen,
  readClipboardImage,
  createSendBarClipboardSuggestion,
  runClipboardSuggestionCheck,
} from '../app_front/features/sendBar/sendBarClipboardSuggestion.js';

const store = new Map();
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => { store.set(key, String(value)); },
};

// Same bytes give the same key; different bytes differ.
const a = hashImageBytes(new Uint8Array([1, 2, 3]).buffer);
assert.equal(a, hashImageBytes(new Uint8Array([1, 2, 3]).buffer));
assert.notEqual(a, hashImageBytes(new Uint8Array([1, 2, 4]).buffer));
assert.match(a, /^3:[0-9a-f]+$/);

const blobKey = await clipboardImageKey(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }));
assert.equal(blobKey, a);
assert.equal(await clipboardImageKey(null), '');

// Seen list: dedupes and keeps only the newest 20 keys.
assert.equal(isClipboardImageSeen(a), false);
markClipboardImageSeen(a);
assert.equal(isClipboardImageSeen(a), true);
for (let i = 0; i < 25; i += 1) markClipboardImageSeen(`k${i}`);
assert.equal(isClipboardImageSeen(a), false);
assert.equal(JSON.parse(store.get('cretli-clipboard-suggestion-seen')).length, 20);
assert.equal(isClipboardImageSeen(''), false);

// Permission gate: only an explicit 'granted' allows a silent read.
const read = async () => [];
assert.equal(await isClipboardReadGranted({ clipboard: { read }, permissions: { query: async () => ({ state: 'granted' }) } }), true);
assert.equal(await isClipboardReadGranted({ clipboard: { read }, permissions: { query: async () => ({ state: 'prompt' }) } }), false);
assert.equal(await isClipboardReadGranted({ clipboard: { read }, permissions: { query: async () => { throw new TypeError('bad name'); } } }), false);
assert.equal(await isClipboardReadGranted({ clipboard: { read } }), false);
assert.equal(await isClipboardReadGranted({ permissions: { query: async () => ({ state: 'granted' }) } }), false);

// Reader returns the first image item and skips text-only items.
const image = new Blob(['x'], { type: 'image/png' });
const nav = {
  clipboard: {
    read: async () => [
      { types: ['text/plain'], getType: async () => new Blob(['t']) },
      { types: ['text/html', 'image/png'], getType: async (type) => (type === 'image/png' ? image : null) },
    ],
  },
};
assert.equal(await readClipboardImage(nav), image);
assert.equal(await readClipboardImage({ clipboard: { read: async () => [{ types: ['text/plain'] }] } }), null);

// Hand-over: an image already offered in the chat bar moves to the new-chat dialog
// (higher priority) once it opens, and back to the bar when the dialog closes.
function fakeNode() {
  return {
    hidden: true,
    childElementCount: 0,
    className: '',
    style: {},
    textContent: '',
    innerHTML: '',
    title: '',
    setAttribute() {},
    addEventListener() {},
    appendChild() { this.childElementCount += 1; },
    append(...nodes) { this.childElementCount += nodes.length; },
    replaceChildren(...nodes) { this.childElementCount = nodes.length; },
  };
}
globalThis.document = { visibilityState: 'visible', createElement: () => fakeNode() };
function fakeBar(priority) {
  const state = { visible: true };
  const root = { isConnected: true, addEventListener() {}, getClientRects: () => (state.visible ? [{}] : []) };
  const host = fakeNode();
  const bar = createSendBarClipboardSuggestion({
    host,
    root: /** @type {any} */ (root),
    getInputElement: () => /** @type {any} */ ({ readOnly: false }),
    onAccept: () => {},
    priority,
  });
  return { bar, host, state };
}
const chatBar = fakeBar(0);
const dialog = fakeBar(1);
dialog.state.visible = false;
chatBar.bar.instance.show(new Blob(['shot'], { type: 'image/png' }));
assert.equal(chatBar.bar.instance.pendingCount(), 1);
dialog.state.visible = true;
await runClipboardSuggestionCheck({ force: true, trigger: 'test-open' });
assert.equal(chatBar.bar.instance.pendingCount(), 0);
assert.equal(chatBar.host.hidden, true);
assert.equal(dialog.bar.instance.pendingCount(), 1);
assert.equal(dialog.host.hidden, false);
dialog.state.visible = false;
await runClipboardSuggestionCheck({ force: true, trigger: 'test-close' });
assert.equal(dialog.bar.instance.pendingCount(), 0);
assert.equal(chatBar.bar.instance.pendingCount(), 1);
chatBar.bar.destroy();
dialog.bar.destroy();

console.log('send-bar-clipboard-suggestion: ok');

// Android app: the native layer hands the clipboard image over as base64.
{
  const { readNativeClipboardImage } = await import('../app_front/features/sendBar/sendBarClipboardSuggestion.js');
  const bridge = { clipboardImages: async () => ({ images: [{ type: 'image/png', data: Buffer.from('abc').toString('base64') }] }) };
  const blob = await readNativeClipboardImage(bridge);
  assert.equal(blob.type, 'image/png');
  assert.equal(blob.size, 3);
  assert.equal(await readNativeClipboardImage({ clipboardImages: async () => ({ images: [] }) }), null);
  assert.equal(await readNativeClipboardImage({ clipboardImages: async () => { throw new Error('x'); } }), null);
  assert.equal(await readNativeClipboardImage(null), null);
}
