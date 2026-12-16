import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import MarkdownIt from 'markdown-it';
import { installSdkEventApply } from '../app_front/features/chat/history/services/sdkEventApply.js';
import { readChatFilePreview } from '../lib/chat-file-preview.js';
import { resolveExecutionFolderForChat } from '../lib/execution-folder.js';
import { allowLocalFileLinks } from '../app_front/lib/render-markdown.js';
import { resolveWorkspaceImages, upgradeLocalImagesInBlock, workspaceFilePath } from '../app_front/features/chat/history/services/workspaceFileLinks.js';
import { appendInlineImageThumbs, collectInlineImageRefs, isLoadableInlineImageUrl, screenshotPathToPreviewUrl } from '../app_front/features/chat/history/services/inlineImages.js';

test('file links preserve workspace paths and local file:// URIs while leaving web and media URLs alone', () => {
  assert.equal(workspaceFilePath('docs/report.md'), 'docs/report.md');
  assert.equal(workspaceFilePath('./docs/my%20report.md#results'), './docs/my report.md');
  assert.equal(workspaceFilePath('/workspace/my-app/app.js:12:4'), '/workspace/my-app/app.js');
  assert.equal(workspaceFilePath('../README.md'), '../README.md');
  assert.equal(workspaceFilePath('file:///workspace/my-app/app.js'), '/workspace/my-app/app.js');
  assert.equal(workspaceFilePath('file:///workspace/my-app/app.js#L10-L20'), '/workspace/my-app/app.js');
  assert.equal(workspaceFilePath('file:///workspace/my-app/my%20plan.md:42:3'), '/workspace/my-app/my plan.md');
  assert.equal(workspaceFilePath('file://localhost/workspace/my-app/app.js'), '/workspace/my-app/app.js');
  assert.equal(workspaceFilePath('file:///C:/Users/dev/my-app/app.js#L5'), 'C:/Users/dev/my-app/app.js');
  for (const href of ['https://example.com/report.md', 'http://localhost:5173/', '//example.com', 'mailto:a@example.com', '#results', '?tab=chat', '/api/chats/id/media/a.png', '/uploads/a.png', 'javascript:alert(1)', 'file://remote-host/share/secret.txt', 'file:relative.md', 'docs/%00.md', '%broken']) {
    assert.equal(workspaceFilePath(href), null, href);
  }
});

test('sandbox screenshots use local placeholders and only accept paths under /mnt/data', () => {
  const src = 'sandbox:/mnt/data/demo%20screen.png';
  assert.equal(workspaceFilePath(src), '/mnt/data/demo screen.png');
  for (const bad of ['sandbox://host/mnt/data/demo.png', 'sandbox:/etc/a.png', 'sandbox:/mnt/data/%2e%2e/a.png']) {
    assert.equal(workspaceFilePath(bad), null);
  }
  const html = allowLocalFileLinks(new MarkdownIt()).render(`![Demo](${src})`);
  assert.match(html, /data-local-image="1"/);
  assert.doesNotMatch(html, /<img /);
});

test('saved images find the current answer after usage closes the stream, even before its last paint', () => {
  const previous = globalThis.HTMLElement;
  globalThis.HTMLElement = class {};
  try {
    const source = '/mnt/data/demo.png';
    const href = '/api/chats/chat-1/media/1700000000000-0a1b2c3d-0000-4000-8000-0123456789ab.png';
    const img = { dataset: { workspacePath: source }, getAttribute: () => href };
    let painted = false;
    const answer = Object.assign(new HTMLElement(), { dataset: { rawMd: '![Demo](sandbox:/mnt/data/demo.png)' }, closest: () => block });
    const block = Object.assign(new HTMLElement(), {
      querySelector: () => answer,
      querySelectorAll: (selector) => painted && selector === 'img[data-workspace-path]' ? [img] : [],
    });
    const usage = Object.assign(new HTMLElement(), { querySelector: () => null, previousElementSibling: block });
    const rv = {
      stream: { lastElementChild: usage }, chat: {}, hooks: {}, mdScheduledHost: answer,
      flushMarkdown(el) {
        assert.equal(el, answer);
        assert.equal(block._localImagesBySource.get(source), href);
        painted = true;
      },
      scrollToBottom() {}, persistThisSdkEvent() {},
    };
    installSdkEventApply(rv);
    rv.applySdkEvent({ type: 'local_images', images: [{ source, href }] });
    assert.equal(painted, true);
    assert.equal(rv.mdScheduledHost, null);
  } finally {
    if (previous === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = previous;
  }
});

test('markdown images with workspace paths load through the chat media endpoint', () => {
  const makeImg = (src) => {
    const attrs = new Map([['src', src]]);
    return { dataset: {}, getAttribute: (name) => attrs.get(name) ?? null, setAttribute: (name, value) => attrs.set(name, value) };
  };
  const images = ['output/143103/wzor.jpg', '/workspace/my-app/shot.png', 'https://example.com/a.png', '/uploads/a.png', 'data:image/png;base64,AA'].map(makeImg);
  const host = { querySelectorAll: () => images };
  resolveWorkspaceImages(host, 'chat-1', 'docs/');
  assert.equal(images[0].getAttribute('src'), '/api/chats/chat-1/files/media?path=docs%2Foutput%2F143103%2Fwzor.jpg');
  assert.equal(images[0].dataset.workspacePath, 'docs/output/143103/wzor.jpg');
  assert.equal(images[1].getAttribute('src'), '/api/chats/chat-1/files/media?path=%2Fworkspace%2Fmy-app%2Fshot.png');
  for (const img of images.slice(2)) assert.equal(img.dataset.workspacePath, undefined);
  resolveWorkspaceImages(host, 'chat-1');
  assert.equal(images[0].dataset.workspacePath, 'docs/output/143103/wzor.jpg');
});

test('markdown allows local file:// links while keeping remote file:// and dangerous schemes blocked', () => {
  const md = allowLocalFileLinks(new MarkdownIt({ html: false, linkify: true, breaks: true }));
  assert.match(
    md.render('[app.js](file:///workspace/my-app/app.js#L10-L20)'),
    /<a href="file:\/\/\/workspace\/my-app\/app\.js#L10-L20">app\.js<\/a>/,
  );
  assert.match(
    md.render('[plan.md](file://localhost/workspace/my-app/plan.md)'),
    /<a href="file:\/\/localhost\/workspace\/my-app\/plan\.md">plan\.md<\/a>/,
  );
  assert.doesNotMatch(md.render('[smb](file://remote-host/share/a.txt)'), /<a /);
  assert.doesNotMatch(md.render('[rel](file:relative.md)'), /<a /);
  assert.doesNotMatch(md.render('[xss](javascript:alert(1))'), /<a /);
  assert.doesNotMatch(md.render('[data](data:text/html,<script>alert(1)</script>)'), /<a /);
  assert.match(
    md.render('![icon](file:///workspace/my-app/icon.png)'),
    /<a href="file:\/\/\/workspace\/my-app\/icon\.png" class="sdk-rich-image-fallback" data-local-image="1" data-alt="icon"/,
  );
  assert.doesNotMatch(md.render('![icon](file:///workspace/my-app/icon.png)'), /<img /);
  assert.match(
    md.render('[![icon](file:///workspace/my-app/icon.png)](https://example.com)'),
    /<span class="sdk-rich-image-fallback" data-local-image="1" data-local-href="file:\/\/\/workspace\/my-app\/icon\.png"/,
  );
  assert.equal(allowLocalFileLinks(md), md);
});

test('inline image URL resolver rejects file:// and bare paths while keeping browser-loadable URLs', () => {
  const uploadId = '0a1b2c3d-0000-4000-8000-0123456789ab';
  const mediaUrl = `/api/chats/chat-1/media/1700000000000-${uploadId}.png`;
  assert.equal(isLoadableInlineImageUrl('https://example.com/a.png'), true);
  assert.equal(isLoadableInlineImageUrl('data:image/png;base64,AA'), true);
  assert.equal(isLoadableInlineImageUrl(mediaUrl), true);
  assert.equal(isLoadableInlineImageUrl(`/api/uploads/${uploadId}.jpg`), true);
  assert.equal(isLoadableInlineImageUrl('/api/chats/chat-1/files/media?path=a.png'), true);
  for (const bad of [
    'file:///workspace/my-app/icon.png',
    'file://localhost/workspace/my-app/icon.png',
    '/workspace/my-app/icon.png',
    'assets/icon.png',
    'javascript:alert(1)',
  ]) {
    assert.equal(isLoadableInlineImageUrl(bad), false, bad);
    assert.equal(screenshotPathToPreviewUrl(bad), '', bad);
  }
  assert.equal(screenshotPathToPreviewUrl(`/data/uploads/${uploadId}.jpg`), `/api/uploads/${uploadId}.jpg`);
  assert.deepEqual(
    collectInlineImageRefs(`[Screenshot: file:///workspace/my-app/icon.png]\n[Screenshot: /workspace/my-app/a.png]\n[Screenshot: /data/uploads/${uploadId}.jpg]`),
    [{ source: `/data/uploads/${uploadId}.jpg`, href: `/api/uploads/${uploadId}.jpg` }],
  );
});

test('inline thumbnails skip unrenderable URLs and remove broken tiles and empty strips on error', () => {
  const listeners = new Map();
  class FakeElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.className = '';
      this.title = '';
      this.dataset = {};
      this.children = [];
      this.parentNode = null;
      this._attrs = new Map();
    }
    get childElementCount() { return this.children.length; }
    setAttribute(k, v) { this._attrs.set(k, String(v)); }
    getAttribute(k) { return this._attrs.get(k) ?? null; }
    addEventListener(type, fn) {
      if (!listeners.has(this)) listeners.set(this, []);
      listeners.get(this).push({ type, fn });
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    append(...nodes) { for (const n of nodes) this.appendChild(n); }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
    dispatch(type) {
      for (const entry of (listeners.get(this) || []).filter((e) => e.type === type)) entry.fn();
    }
  }
  const prevDoc = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  globalThis.HTMLElement = FakeElement;
  globalThis.document = { createElement: (tag) => new FakeElement(tag) };
  try {
    const container = new FakeElement('div');
    appendInlineImageThumbs(container, [
      { source: 'file:///workspace/my-app/icon.png', href: 'file:///workspace/my-app/icon.png' },
      { source: 'assets/icon.png', href: 'assets/icon.png' },
    ]);
    assert.equal(container.childElementCount, 0);

    appendInlineImageThumbs(container, [
      { source: 'https://example.com/missing.png', href: 'https://example.com/missing.png' },
    ]);
    assert.equal(container.childElementCount, 1);
    const strip = container.children[0];
    const thumbBtn = strip.children[0];
    const img = thumbBtn.children[0];
    assert.equal(img.src, 'https://example.com/missing.png');
    img.dispatch('error');
    assert.equal(strip.childElementCount, 0);
    assert.equal(container.childElementCount, 0);
  } finally {
    globalThis.document = prevDoc;
    globalThis.HTMLElement = prevHTMLElement;
  }
});

test('resolveWorkspaceImages replaces broken images with fallback chips and upgrades from local_images', () => {
  const listeners = new Map();
  const makeNode = (tag) => {
    const attrs = new Map();
    const children = [];
    const node = {
      tagName: tag.toUpperCase(),
      className: '',
      title: '',
      textContent: '',
      dataset: {},
      children,
      parentNode: null,
      get isConnected() { return Boolean(node.parentNode); },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      closest() { return null; },
      addEventListener(type, fn) {
        if (!listeners.has(node)) listeners.set(node, []);
        listeners.get(node).push({ type, fn });
      },
      appendChild(child) {
        child.parentNode = node;
        children.push(child);
        return child;
      },
      append(...nodes) { for (const n of nodes) node.appendChild(n); },
      replaceWith(next) {
        if (!node.parentNode) return;
        const idx = node.parentNode.children.indexOf(node);
        if (idx >= 0) {
          next.parentNode = node.parentNode;
          node.parentNode.children.splice(idx, 1, next);
          node.parentNode = null;
        }
      },
      remove() {
        if (!node.parentNode) return;
        const idx = node.parentNode.children.indexOf(node);
        if (idx >= 0) node.parentNode.children.splice(idx, 1);
        node.parentNode = null;
      },
      querySelectorAll(sel) {
        const results = [];
        const walk = (n) => {
          for (const child of n.children) {
            if (sel === '[data-local-image]' && child.dataset.localImage === '1') results.push(child);
            else if (sel === 'img[src]' && child.tagName === 'IMG' && child.getAttribute('src')) results.push(child);
            else if (sel === 'img[data-workspace-path]' && child.tagName === 'IMG' && child.dataset.workspacePath) results.push(child);
            else if (sel === '[data-workspace-image-fallback][data-workspace-path]' && child.dataset.workspaceImageFallback === '1' && child.dataset.workspacePath) results.push(child);
            walk(child);
          }
        };
        walk(node);
        return results;
      },
      dispatch(type) {
        for (const entry of (listeners.get(node) || []).filter((e) => e.type === type)) entry.fn();
      },
    };
    return node;
  };
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: makeNode };
  try {
    const host = makeNode('div');
    const placeholder = makeNode('a');
    placeholder.setAttribute('href', 'file:///workspace/sibling/icon.png');
    placeholder.dataset.localImage = '1';
    placeholder.dataset.alt = 'App icon';
    host.appendChild(placeholder);

    resolveWorkspaceImages(host, 'chat-1');
    assert.equal(host.children[0].tagName, 'IMG');
    assert.equal(host.children[0].dataset.workspacePath, '/workspace/sibling/icon.png');
    assert.equal(host.children[0].getAttribute('src'), '/api/chats/chat-1/files/media?path=%2Fworkspace%2Fsibling%2Ficon.png');

    // Simulate 400 outsideWorkspace error: image turns into a clean clickable fallback chip.
    host.children[0].dispatch('error');
    assert.equal(host.children[0].tagName, 'A');
    assert.equal(host.children[0].className, 'sdk-rich-image-fallback');
    assert.equal(host.children[0].dataset.workspaceImageFallback, '1');
    assert.equal(host.children[0].getAttribute('href'), '/workspace/sibling/icon.png');

    // When durable local_images arrives, the fallback upgrades in-place without duplicating in the strip.
    const durableUrl = '/api/chats/chat-1/media/1700000000000-0a1b2c3d-0000-4000-8000-0123456789ab.png';
    const extraUrl = '/api/chats/chat-1/media/1700000000001-0a1b2c3d-0000-4000-8000-0123456789ab.png';
    const remaining = upgradeLocalImagesInBlock(host, [
      { source: '/workspace/sibling/icon.png', href: durableUrl },
      { source: '/workspace/sibling/other.png', href: extraUrl },
    ]);
    assert.equal(host.children[0].tagName, 'IMG');
    assert.equal(host.children[0].getAttribute('src'), durableUrl);
    assert.deepEqual(remaining, [{ source: '/workspace/sibling/other.png', href: extraUrl }]);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('preview follows the chat execution folder and confines reads including symlinks', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cretli-file-preview-'));
  try {
    const project = path.join(root, 'project');
    const worktree = path.join(root, 'worktree');
    for (const base of [project, worktree]) mkdirSync(path.join(base, 'docs'), { recursive: true });
    writeFileSync(path.join(project, 'docs/report.md'), 'original');
    writeFileSync(path.join(worktree, 'docs/report.md'), 'worktree report');
    const base = resolveExecutionFolderForChat({ workspaceFolder: project, executionFolder: worktree });
    assert.equal(readChatFilePreview(base, 'docs/report.md').content, 'worktree report');
    assert.equal(readChatFilePreview(base, path.join(base, 'docs/report.md')).content, 'worktree report');
    assert.equal(readChatFilePreview(project, 'docs/report.md').content, 'original');
    assert.equal(readChatFilePreview(base, '../project/docs/report.md').error, 'files.outsideWorkspace');
    const externalFile = path.join(project, 'docs/report.md');
    assert.equal(readChatFilePreview(base, externalFile, { allowOutsideWorkspace: 'true' }).status, 400);
    const approved = readChatFilePreview(base, externalFile, { allowOutsideWorkspace: true });
    assert.equal(approved.content, 'original');
    assert.equal(approved.path, externalFile.replace(/\\/g, '/'));
    assert.equal(readChatFilePreview(base, externalFile).status, 400);
    symlinkSync(project, path.join(base, 'escape'));
    assert.equal(readChatFilePreview(base, 'escape/docs/report.md').error, 'files.outsideWorkspace');
    symlinkSync(path.join(project, 'docs/report.md'), path.join(base, 'escape.md'));
    assert.equal(readChatFilePreview(base, 'escape.md').error, 'files.outsideWorkspace');
    assert.equal(readChatFilePreview(base, 'escape.md', { allowOutsideWorkspace: true }).path, externalFile.replace(/\\/g, '/'));
    assert.equal(readChatFilePreview(base, 'missing.md').status, 404);
    assert.equal(readChatFilePreview(base, 'docs').status, 404);
    writeFileSync(path.join(base, 'huge.txt'), 'a'.repeat(1024 * 1024 + 1));
    assert.equal(readChatFilePreview(base, 'huge.txt').status, 413);
    writeFileSync(path.join(base, 'binary.dat'), Buffer.from([0, 1, 2]));
    assert.equal(readChatFilePreview(base, 'binary.dat').status, 400);
    assert.equal(readChatFilePreview(project, path.join(base, 'huge.txt'), { allowOutsideWorkspace: true }).status, 413);
    assert.equal(readChatFilePreview(project, path.join(base, 'binary.dat'), { allowOutsideWorkspace: true }).status, 400);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
