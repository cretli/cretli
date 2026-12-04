import './helpers/isolated-data-dir.js';
import { removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { registerFilesRoutes } from '../lib/routes/files-routes.js';

test('media previews bypass the text limit, stream ranges and stay inside the selected folder', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cretli-media-'));
  const project = path.join(root, 'project');
  const other = path.join(root, 'other');
  mkdirSync(project);
  mkdirSync(other);
  const bytes = Buffer.alloc(2 * 1024 * 1024, 42);
  for (const name of ['clip.MP4', 'photo.png', 'song.mp3', 'vector.svg', 'manual.pdf', '.hidden.png', 'large.txt']) {
    writeFileSync(path.join(project, name), bytes);
  }
  writeFileSync(path.join(other, 'photo.png'), 'other folder');
  writeFileSync(path.join(project, 'report.txt'), 'report');
  symlinkSync(path.join(other, 'photo.png'), path.join(project, 'escape.png'));
  symlinkSync(other, path.join(project, 'escape-dir'));
  symlinkSync(path.join(project, 'photo.png'), path.join(project, 'local.png'));
  const app = express();
  app.use((req, res, next) => {
    if (req.headers['x-test-widget']) req.widgetAccess = {};
    if (req.headers['x-test-mcp']) req.mcpIntegration = {};
    next();
  });
  registerFilesRoutes(app, { getCurrentCwd: () => project });
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const url = (route, name, extra = {}) => `http://127.0.0.1:${server.address().port}/api/files/${route}?${new URLSearchParams({ path: name, ...extra })}`;
  try {
    for (const [name, type, mime] of [['clip.MP4', 'video', 'video/mp4'], ['photo.png', 'image', 'image/png'], ['song.mp3', 'audio', 'audio/mpeg'], ['manual.pdf', 'pdf', 'application/pdf']]) {
      const response = await fetch(url('read', name));
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true, path: name, mediaType: type, mimeType: mime });
      const range = await fetch(url('media', name), { headers: { Range: 'bytes=100-199' } });
      assert.equal(range.status, 206);
      assert.equal(range.headers.get('content-type'), mime);
      assert.equal(range.headers.get('content-range'), `bytes 100-199/${bytes.length}`);
      assert.equal(range.headers.get('accept-ranges'), 'bytes');
      assert.equal(range.headers.get('cache-control'), 'no-store');
      assert.deepEqual(Buffer.from(await range.arrayBuffer()), bytes.subarray(100, 200));
    }
    const pdfHead = await fetch(url('media', 'manual.pdf'), { method: 'HEAD' });
    assert.equal(pdfHead.headers.get('x-content-type-options'), 'nosniff');
    assert.match(pdfHead.headers.get('content-security-policy'), /frame-ancestors 'self'/);
    assert.doesNotMatch(pdfHead.headers.get('content-security-policy'), /sandbox/);
    const full = await fetch(url('media', 'photo.png'));
    assert.equal(full.status, 200);
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), bytes);
    const head = await fetch(url('media', 'clip.MP4'), { method: 'HEAD' });
    assert.equal(head.headers.get('content-length'), String(bytes.length));
    const invalid = await fetch(url('media', 'clip.MP4'), { headers: { Range: `bytes=${bytes.length}-` } });
    assert.equal(invalid.status, 416);
    assert.equal(invalid.headers.get('content-range'), `bytes */${bytes.length}`);
    assert.equal((await fetch(url('read', 'large.txt'))).status, 413);
    assert.equal((await (await fetch(url('read', 'report.txt'))).json()).content, 'report');
    for (const route of ['read', 'media']) {
      for (const name of ['../other/photo.png', 'escape.png', 'escape-dir/photo.png']) {
        assert.equal((await fetch(url(route, name))).status, 400, `${route}: ${name}`);
      }
      assert.equal((await fetch(url(route, 'missing.png'))).status, 404);
      assert.equal((await fetch(url(route, ''))).status, 400);
    }
    assert.equal((await fetch(url('media', 'report.txt'))).status, 415);
    for (const name of ['.hidden.png', 'local.png']) {
      const response = await fetch(url('media', name), { headers: { Range: 'bytes=0-9' } });
      assert.equal(response.status, 206);
      await response.arrayBuffer();
    }
    const selected = await fetch(url('media', 'photo.png', { workspaceFolder: other, workspaceFile: 'cretli:ws:other' }));
    assert.equal(await selected.text(), 'other folder');
    const unresolved = await fetch(url('media', 'photo.png', { workspaceFile: 'cretli:ws:other' }));
    assert.equal(unresolved.status, 500);
    const download = await fetch(url('media', 'photo.png', { download: '1' }));
    assert.match(download.headers.get('content-disposition'), /^attachment;.*photo.png/);
    await download.arrayBuffer();
    const svg = await fetch(url('media', 'vector.svg'), { method: 'HEAD' });
    assert.match(svg.headers.get('content-security-policy'), /sandbox/);
    assert.equal(svg.headers.get('x-content-type-options'), 'nosniff');
    for (const header of ['x-test-widget', 'x-test-mcp']) {
      assert.equal((await fetch(url('media', 'photo.png'), { headers: { [header]: '1' } })).status, 403);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
    removeIsolatedDataDir();
  }
});

function previewHarness() {
  const requests = [];
  const frames = [];
  const state = { generation: 0, previewPath: '', previewContent: '', previewMedia: null, previewMessage: '' };
  const dom = Object.fromEntries(['previewWrap', 'previewPath', 'previewContent', 'mdToggleWrap', 'mdToggle', 'diffToggleWrap', 'diffToggle'].map((key) => [key, {}]));
  const playbackEvents = [];
  dom.previewContent.querySelectorAll = () => [{
    pause: () => playbackEvents.push('pause'),
    removeAttribute: (name) => playbackEvents.push(`remove:${name}`),
    load: () => playbackEvents.push('load'),
  }];
  let scope = 'acme';
  const source = readFileSync(new URL('../app_front/features/files/components/filesPreview.js', import.meta.url), 'utf8')
    .replace(/^import\b[\s\S]*?;\s*/gm, '').replace(/^export /gm, '');
  const context = vm.createContext({
    dom, filesState: state,
    api: {
      getFileMediaUrl: (name, download) => `${scope}/${name}${download ? '?download=1' : ''}`,
      getFileContent: (name) => new Promise((resolve, reject) => requests.push({ name, resolve, reject })),
    },
    render: (view) => frames.push(view),
    codeView: (content) => ({ code: content }),
    mediaView: (media, name, onError) => ({ media, name, onError }),
    previewMessageView: (message) => ({ message }),
    markdownView: (content) => ({ markdown: content }),
    structuredView: (content, filePath) => ({ structured: content, filePath }),
    t: (key) => key,
    fileHasGitChanges: () => true,
    isMarkdownFilePath: (name) => name.endsWith('.md'),
    isStructuredPreviewPath: (name) => /\.(?:csv|tsv|json|jsonl)$/i.test(name),
    ensurePreviewResizeDrag() {}, setPreviewHeightPx() {}, getSavedPreviewHeight() {},
    requestAnimationFrame: (callback) => callback(),
  });
  vm.runInContext(source, context);
  return { controller: context, state, dom, requests, frames, playbackEvents, setScope: (value) => { scope = value; } };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('media keeps its read scope, hides text toggles and closing removes playback', async () => {
  const h = previewHarness();
  h.controller.openFile('clip.mp4');
  assert.deepEqual(h.playbackEvents, ['pause', 'remove:src', 'load']);
  h.setScope('other');
  h.requests[0].resolve({ ok: true, mediaType: 'video' });
  await settle();
  assert.equal(h.frames.at(-1).media.url, 'acme/clip.mp4');
  assert.equal(h.dom.mdToggleWrap.hidden, true);
  assert.equal(h.dom.diffToggleWrap.hidden, true);
  h.frames.at(-1).onError();
  assert.equal(h.frames.at(-1).media.failed, true);
  h.controller.closePreview();
  assert.deepEqual(h.playbackEvents.slice(-3), ['pause', 'remove:src', 'load']);
  assert.equal(h.frames.at(-1), '');
  assert.equal(h.state.previewPath, '');
  assert.equal(h.state.previewMedia, null);
  assert.equal(h.dom.previewWrap.hidden, true);
});

test('late responses cannot replace another file or reopen a closed preview', async () => {
  const h = previewHarness();
  h.controller.openFile('first.png');
  h.controller.openFile('report.md');
  h.requests[1].resolve({ ok: true, content: 'report' });
  await settle();
  h.requests[0].resolve({ ok: true, mediaType: 'image' });
  await settle();
  assert.equal(h.state.previewPath, 'report.md');
  assert.equal(h.frames.at(-1).code, 'report');
  assert.equal(h.dom.mdToggleWrap.hidden, false);
  h.controller.openFile('clip.mp4');
  h.controller.closePreview();
  h.requests[2].resolve({ ok: true, mediaType: 'video' });
  await settle();
  assert.equal(h.frames.at(-1), '');
  assert.equal(h.state.previewMedia, null);
});

test('CSV files default to structured preview and PDF files render as media preview', async () => {
  const h = previewHarness();
  h.controller.openFile('data.csv');
  h.requests[0].resolve({ ok: true, content: 'a;b\n1;2' });
  await settle();
  assert.equal(h.dom.mdToggleWrap.hidden, false);
  assert.equal(h.dom.mdToggle.checked, true);
  assert.deepEqual(h.frames.at(-1), { structured: 'a;b\n1;2', filePath: 'data.csv' });

  h.controller.openFile('doc.pdf');
  h.requests[1].resolve({ ok: true, mediaType: 'pdf' });
  await settle();
  assert.equal(h.dom.mdToggleWrap.hidden, true);
  assert.equal(h.frames.at(-1).media.type, 'pdf');
  assert.equal(h.frames.at(-1).media.url, 'acme/doc.pdf');
});
