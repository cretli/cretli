/** Auto-update of the unpacked Chrome extension: server-side install mirror and extension self-reload. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CHROME_EXT_PACKAGE_FILES, LOCAL_INSTALL_MARKER, createChromeExtLocalInstall, resolveLocalInstallDir,
} from '../lib/browser/chrome-ext-local-install.js';
import { createChromeExtLoopbackHandler } from '../lib/chrome-ext-loopback-listener.js';
import { checkRelease, shouldSelfReload } from '../extensions/cretli-chrome/updates.js';

const repoSource = path.resolve('extensions/cretli-chrome');
const sourceVersion = JSON.parse(fs.readFileSync(path.join(repoSource, 'manifest.json'), 'utf8')).version;

function fixture({ feedVersion = sourceVersion } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-ext-install-'));
  const feedFile = path.join(root, 'cretli-chrome-update.json');
  fs.writeFileSync(feedFile, JSON.stringify({ version: feedVersion, downloadPath: `/extensions/cretli-chrome-${feedVersion}.zip`, sha256: 'a'.repeat(64) }));
  let dir = path.join(root, 'install', 'cretli-chrome');
  const mirror = createChromeExtLocalInstall({ sourceDir: repoSource, feedFile, getTargetDir: () => dir, now: () => 0 });
  return { root, feedFile, mirror, get dir() { return dir; }, setDir(value) { dir = value; }, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('Windows paths map to the WSL mount; unsafe paths are refused', () => {
  assert.equal(resolveLocalInstallDir('C:\\Users\\me\\Cretli\\cretli-chrome', { wsl: true }), '/mnt/c/Users/me/Cretli/cretli-chrome');
  assert.equal(resolveLocalInstallDir('D:/tools/cretli', { wsl: true }), '/mnt/d/tools/cretli');
  assert.equal(resolveLocalInstallDir('C:\\Users\\me', { wsl: false }), '');
  assert.equal(resolveLocalInstallDir('/home/me/cretli-chrome', { wsl: false }), '/home/me/cretli-chrome');
  for (const bad of ['', 'relative/dir', 'C:\\', '/mnt/c', '/a/../../etc']) assert.equal(resolveLocalInstallDir(bad, { wsl: true }), '', bad);
});

test('sync copies exactly the package files once per published version', () => {
  const fx = fixture();
  try {
    assert.deepEqual(fx.mirror.sync(), { ok: true, version: sourceVersion, copied: true });
    assert.deepEqual(fs.readdirSync(fx.dir).sort(), [...CHROME_EXT_PACKAGE_FILES, LOCAL_INSTALL_MARKER].sort());
    assert.deepEqual(fx.mirror.sync(), { ok: true, version: sourceVersion, copied: false });
    assert.equal(fx.mirror.status().installedVersion, sourceVersion);
    const modulePath = path.join(fx.dir, 'human-login.js');
    fs.unlinkSync(modulePath);
    assert.equal(fx.mirror.sync().copied, true);
    assert.deepEqual(fs.readFileSync(modulePath), fs.readFileSync(path.join(repoSource, 'human-login.js')));
  } finally { fx.cleanup(); }
});

test('never writes into an unrelated folder or an unpublished source', () => {
  const fx = fixture();
  try {
    fs.mkdirSync(fx.dir, { recursive: true });
    fs.writeFileSync(path.join(fx.dir, 'notes.txt'), 'mine');
    assert.equal(fx.mirror.sync().code, 'target-not-cretli');
    assert.deepEqual(fs.readdirSync(fx.dir), ['notes.txt']);
  } finally { fx.cleanup(); }
  const ahead = fixture({ feedVersion: '0.0.1' });
  try { assert.equal(ahead.mirror.sync().code, 'source-not-published'); } finally { ahead.cleanup(); }
  const none = fixture();
  try { none.setDir(''); assert.equal(none.mirror.sync().code, 'not-configured'); } finally { none.cleanup(); }
});

test('the loopback update feed carries localInstall only after a successful sync', async () => {
  const fx = fixture();
  try {
    const extensionsDir = path.dirname(fx.feedFile);
    const handler = createChromeExtLoopbackHandler({ mainPort: 3011, extensionsDir, decorateUpdateFeed: (body) => fx.mirror.decorateFeed(body) });
    const body = await new Promise((resolve) => {
      const res = { writeHead() {}, setHeader() {}, end: (data) => resolve(String(data)) };
      handler({ method: 'GET', url: '/extensions/cretli-chrome-update.json', headers: {}, socket: { remoteAddress: '127.0.0.1' } }, res);
    });
    assert.equal(JSON.parse(body).localInstall, sourceVersion);
    const release = await checkRelease('ws://localhost:3012/ws-chrome-ext', '0.0.1', async () => ({ ok: true, text: async () => body }));
    assert.equal(release.localInstall, true);
  } finally { fx.cleanup(); }
});

test('the extension reloads itself once per mirrored version and only when idle', () => {
  const update = { available: true, localInstall: true, latestVersion: '9.9.9' };
  assert.equal(shouldSelfReload(update, { running: 0 }), true);
  assert.equal(shouldSelfReload(update, { running: 1 }), false);
  assert.equal(shouldSelfReload(update, { running: 0, lastReloadFor: '9.9.9' }), false);
  assert.equal(shouldSelfReload({ ...update, localInstall: false }, { running: 0 }), false);
  assert.equal(shouldSelfReload({ ...update, available: false }, { running: 0 }), false);
});

test('the mirror file list matches the packaging script', () => {
  const script = fs.readFileSync('scripts/package-chrome-extension.py', 'utf8');
  const block = /FILES = \(([\s\S]*?)\)/.exec(script)[1];
  const listed = [...block.matchAll(/'([^']+)'/g)].map((match) => match[1]);
  assert.deepEqual([...listed].sort(), [...CHROME_EXT_PACKAGE_FILES].sort());
});
