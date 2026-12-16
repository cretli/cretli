import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeJsonAtomic } from '../persist/atomic-write.js';
import { resolveDataPath } from '../runtime-paths.js';

const execFileAsync = promisify(execFile);
export const MAX_APK_BYTES = 300 * 1024 * 1024;
const RELEASES_PER_PACKAGE = 5;
const err = (code, status = 400) => Object.assign(new Error(code), { code, status });

function safeChild(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel);
}

const defaultSdkRoots = () => [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, path.join(os.homedir(), 'Android', 'Sdk')].filter(Boolean);

/**
 * Build-tools directories of the SDK roots, newest version first. Shared by the
 * APK publisher (`aapt2` + `apksigner`) and the Android test runner (`aapt2` only).
 * @param {string[]} sdkRoots
 */
export function listBuildToolsDirs(sdkRoots = defaultSdkRoots()) {
  const dirs = [];
  for (const root of [...new Set(sdkRoots)]) {
    const dir = path.join(root, 'build-tools');
    let versions = [];
    try { versions = fs.readdirSync(dir).filter((name) => fs.statSync(path.join(dir, name)).isDirectory()).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })); } catch {}
    for (const version of versions) dirs.push(path.join(dir, version));
  }
  return dirs;
}

const toolPath = (dir, name) => path.join(dir, `${name}${process.platform === 'win32' ? '.exe' : ''}`);

/** Newest `aapt2` of the SDK build-tools; `apk-tools-missing` (503) when none exists. */
export function resolveAapt2(sdkRoots = defaultSdkRoots()) {
  for (const dir of listBuildToolsDirs(sdkRoots)) {
    const aapt2 = toolPath(dir, 'aapt2');
    if (fs.existsSync(aapt2)) return aapt2;
  }
  throw err('apk-tools-missing', 503);
}

/** Publishing needs both tools from the same build-tools version. */
export function resolveBuildTools(sdkRoots = defaultSdkRoots()) {
  for (const dir of listBuildToolsDirs(sdkRoots)) {
    const aapt2 = toolPath(dir, 'aapt2'), apksigner = toolPath(dir, 'apksigner');
    if (fs.existsSync(aapt2) && fs.existsSync(apksigner)) return { aapt2, apksigner };
  }
  throw err('apk-tools-missing', 503);
}

async function runTool(file, args) {
  try {
    const { stdout } = await execFileAsync(file, args, { timeout: 15000, maxBuffer: 1024 * 1024, windowsHide: true, shell: false });
    return stdout;
  } catch (e) {
    if (e?.code === 'ENOENT') throw err('apk-tools-missing', 503);
    throw err(e?.killed ? 'apk-tool-timeout' : 'apk-invalid', 422);
  }
}

function load(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch (e) { if (e?.code === 'ENOENT') return {}; throw err('apk-registry-unavailable', 500); }
}

async function validateZip(file) {
  const handle = await fs.promises.open(file, 'r');
  try {
    const stat = await handle.stat();
    const tailLength = Math.min(stat.size, 65_557);
    const tail = Buffer.alloc(tailLength);
    await handle.read(tail, 0, tailLength, stat.size - tailLength);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0 || eocd + 22 > tail.length) throw err('apk-invalid-zip', 422);
    const disk = tail.readUInt16LE(eocd + 4), centralDisk = tail.readUInt16LE(eocd + 6);
    const entries = tail.readUInt16LE(eocd + 10), centralSize = tail.readUInt32LE(eocd + 12), centralOffset = tail.readUInt32LE(eocd + 16);
    const commentLength = tail.readUInt16LE(eocd + 20);
    if (disk || centralDisk || !entries || eocd + 22 + commentLength !== tail.length || centralOffset + centralSize > stat.size - tailLength + eocd) throw err('apk-invalid-zip', 422);
    const first = Buffer.alloc(4); await handle.read(first, 0, 4, centralOffset);
    if (first.readUInt32LE(0) !== 0x02014b50) throw err('apk-invalid-zip', 422);
  } finally { await handle.close(); }
}

export function createApkService({ dataDir = resolveDataPath(), runner = runTool, tools = resolveBuildTools, now = () => new Date() } = {}) {
  const registryFile = path.join(dataDir, 'apk-releases.json');
  const releasesDir = path.join(dataDir, 'apk-releases');
  const store = () => load(registryFile);
  const save = (data) => writeJsonAtomic(registryFile, data);
  /** @type {Promise<unknown>} */
  let mutationTail = Promise.resolve();
  /** @template T @param {() => T | Promise<T>} fn @returns {Promise<Awaited<T>>} */
  const mutate = (fn) => {
    const operation = mutationTail.then(fn, fn);
    mutationTail = operation.catch(() => {});
    return /** @type {Promise<Awaited<T>>} */ (operation);
  };
  function ensureFeed(data, workspaceFolder) {
    const key = crypto.createHash('sha256').update(workspaceFolder).digest('hex');
    if (!data.feeds[key]) data.feeds[key] = { workspaceFolder, token: crypto.randomBytes(32).toString('base64url') };
    return data.feeds[key];
  }
  async function publish({ workspaceFolder, path: source, appId, label }) {
    return mutate(async () => {
    const workspace = await fs.promises.realpath(workspaceFolder);
    if (typeof source !== 'string' || source.split(/[\\/]/).includes('..')) throw err('apk-path-outside-workspace');
    const resolved = path.resolve(workspace, source);
    if (!safeChild(workspace, resolved) || path.extname(resolved).toLowerCase() !== '.apk') throw err(path.extname(resolved).toLowerCase() === '.apk' ? 'apk-path-outside-workspace' : 'apk-extension-invalid');
    const actual = await fs.promises.realpath(resolved);
    if (!safeChild(workspace, actual)) throw err('apk-path-outside-workspace');
    const sourceHandle = await fs.promises.open(actual, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const releaseId = crypto.randomUUID();
    await fs.promises.mkdir(releasesDir, { recursive: true });
    const temp = path.join(releasesDir, `.${releaseId}.tmp`), dest = path.join(releasesDir, `${releaseId}.apk`);
    let stat;
    try {
      stat = await sourceHandle.stat();
      if (!stat.isFile()) throw err('apk-invalid');
      if (stat.size > MAX_APK_BYTES) throw err('apk-too-large', 413);
      const target = await fs.promises.open(temp, 'wx', 0o600);
      try {
        const buffer = Buffer.allocUnsafe(64 * 1024);
        let position = 0;
        while (position < stat.size) {
          const { bytesRead } = await sourceHandle.read(buffer, 0, Math.min(buffer.length, stat.size - position), position);
          if (!bytesRead) throw err('apk-source-changed', 409);
          let offset = 0;
          while (offset < bytesRead) {
            const { bytesWritten } = await target.write(buffer, offset, bytesRead - offset, position + offset);
            offset += bytesWritten;
          }
          position += bytesRead;
        }
        await target.sync();
      } finally { await target.close(); }
    } finally { await sourceHandle.close(); }
    const snapshotStat = await fs.promises.stat(temp);
    if (snapshotStat.size > MAX_APK_BYTES) { await fs.promises.rm(temp, { force: true }); throw err('apk-too-large', 413); }
    try { await validateZip(temp); } catch (e) { await fs.promises.rm(temp, { force: true }); throw e; }
    const { aapt2, apksigner } = tools();
    const [badging, certs] = await Promise.all([
      runner(aapt2, ['dump', 'badging', temp]), runner(apksigner, ['verify', '--print-certs', temp]),
    ]);
    const pkg = /package: name='([^']+)' versionCode='([^']+)' versionName='([^']*)'/.exec(badging);
    if (!pkg) throw err('apk-metadata-invalid', 422);
    const cert = /Signer #1 certificate SHA-256 digest: ([a-fA-F0-9]+)/.exec(certs);
    if (!cert) throw err('apk-signature-invalid', 422);
    const filename = `${releaseId}.apk`;
    const digest = await new Promise((resolve, reject) => { const hash = crypto.createHash('sha256'); const stream = fs.createReadStream(temp); stream.on('data', (b) => hash.update(b)); stream.on('error', reject); stream.on('end', () => resolve(hash.digest('hex'))); });
    const release = { releaseId, workspaceFolder: workspace, appId: String(appId || ''), packageName: pkg[1], versionCode: pkg[2], versionName: pkg[3], label: String(label || /application-label:'([^']*)'/.exec(badging)?.[1] || pkg[1]).slice(0, 120), createdAt: now().toISOString(), size: snapshotStat.size, sha256: digest, certificateSha256: cert[1].toLowerCase(), filename };
    await fs.promises.rename(temp, dest);
    try {
      const data = store(); data.releases ||= {}; data.feeds ||= {};
      const feed = ensureFeed(data, workspace); data.releases[releaseId] = release;
      const samePackage = Object.values(data.releases).filter((r) => r.workspaceFolder === workspace && r.packageName === release.packageName).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const removed = samePackage.slice(RELEASES_PER_PACKAGE); removed.forEach((row) => delete data.releases[row.releaseId]);
      save(data);
      for (const old of removed) fs.promises.rm(path.join(releasesDir, path.basename(old.filename)), { force: true }).catch(() => {});
      const token = feed.token;
      return { release, token };
    } catch (e) { await fs.promises.rm(dest, { force: true }); throw e; }
    });
  }
  function list(workspaceFolder) {
    let canonical; try { canonical = fs.realpathSync(path.resolve(workspaceFolder)); } catch { canonical = path.resolve(workspaceFolder); }
    const data = store();
    return Object.values(data.releases || {}).filter((r) => r.workspaceFolder === canonical).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  function unpublish(releaseId, workspaceFolder) {
    return mutate(async () => { const data = store(), row = data.releases?.[releaseId];
      let canonical = ''; if (workspaceFolder) { try { canonical = await fs.promises.realpath(workspaceFolder); } catch { canonical = path.resolve(workspaceFolder); } }
      if (!row || (workspaceFolder && row.workspaceFolder !== canonical)) throw err('apk-release-not-found', 404);
      delete data.releases[releaseId]; save(data); fs.rmSync(path.join(releasesDir, path.basename(row.filename)), { force: true }); return row; });
  }
  function rotateFeed(workspaceFolder) {
    return mutate(() => { const folder = fs.realpathSync(path.resolve(workspaceFolder)); const data = store(), key = crypto.createHash('sha256').update(folder).digest('hex');
      data.feeds ||= {}; data.feeds[key] = { workspaceFolder: folder, token: crypto.randomBytes(32).toString('base64url') }; save(data); return data.feeds[key].token; });
  }
  function getFeed(workspaceFolder) { const folder = fs.realpathSync(path.resolve(workspaceFolder)); return store().feeds?.[crypto.createHash('sha256').update(folder).digest('hex')] || null; }
  function listAllFeeds() { return Object.values(store().feeds || {}); }
  function findRelease(id) { return store().releases?.[id] || null; }
  function getReleasePath(id) { const row = findRelease(id); return row ? path.join(releasesDir, path.basename(row.filename)) : null; }
  return { publish, list, unpublish, rotateFeed, getFeed, listAllFeeds, findRelease, getReleasePath, releasesDir };
}

export const apkService = createApkService();
