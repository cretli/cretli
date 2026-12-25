import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import * as auth from '../lib/auth.js';
import { createDesktopService, launchLinuxDesktopHelper, validateDisplaySelection, validateInput } from '../lib/desktop/service.js';
import { handleDesktopStream } from '../lib/desktop/stream.js';
import { registerDesktopRoutes } from '../lib/desktop/routes.js';
import { createLinuxPortalTokenStore } from '../lib/desktop/linux-portal.js';
import { linuxDesktopEnv, linuxPlatform, linuxSessionAvailable } from '../lib/desktop/linux-env.js';
import { createLinuxVideo, linuxVideoArgs } from '../lib/desktop/video-linux.js';

const script = fileURLToPath(new URL('../scripts/linux/cretli-desktop.py', import.meta.url));
const hasPython = spawnSync('python3', ['--version']).status === 0;
const quiet = { warn() {}, info() {} };
const turn = () => new Promise((resolve) => setImmediate(resolve));
let files = 0;
const tokenFile = () => path.join(ISOLATED_DATA_DIR, `linux-token-${++files}`, 'linux-portal.json');

/**
 * A fake helper process. `answer(command, child)` scripts it; `child.send(...values)` writes lines
 * to stdout in one chunk, as the real helper does for `portal-token` followed by the ping reply.
 */
function fakeSpawn(answer = (command, child) => child.send({ ok: true, desktop: 'Default' })) {
  const children = [];
  const spawnImpl = (command, args, options) => {
    const child = Object.assign(new EventEmitter(), {
      command, args, options, lines: [], exitCode: null, signalCode: null, ended: false,
      stdout: new PassThrough(), stderr: new PassThrough(),
      send(...values) { child.stdout.write(values.map((v) => `${JSON.stringify(v)}\n`).join('')); },
      kill() { child.finish(); },
      finish() {
        if (child.ended) return;
        child.ended = true;
        queueMicrotask(() => { child.exitCode = 0; child.emit('exit', 0, null); child.emit('close'); });
      },
    });
    child.stdin = Object.assign(new EventEmitter(), {
      write(chunk, done) {
        const value = JSON.parse(String(chunk));
        child.lines.push(value);
        done?.();
        if (value.type) queueMicrotask(() => answer(value, child));
        return true;
      },
      end() { child.finish(); },
    });
    children.push(child);
    return child;
  };
  return { spawnImpl, children };
}

function linuxService(fake, { file = tokenFile(), ...options } = {}) {
  const tokenStore = createLinuxPortalTokenStore({ file });
  // Never probe the real ffmpeg from a test that is not about it.
  const video = { status: () => ({ available: false, reason: 'ffmpeg-missing' }), detect: async () => ({ available: false }), start: () => assert.fail('no encoder') };
  return createDesktopService({ enabled: true, supported: true, platform: 'linux', log: quiet, linux: { spawn: fake.spawnImpl, tokenStore }, video, ...options });
}

/** Mocked timers for the lease and the helper limits. */
function clock(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  return async (ms) => { t.mock.timers.tick(ms); await turn(); };
}

test('the platform picks the launcher: native Linux spawns the Python helper, WSL stays Windows', async () => {
  assert.equal(linuxPlatform({ platform: 'linux', release: '6.8.0-generic' }), 'linux');
  assert.equal(linuxPlatform({ platform: 'linux', release: '5.15.0-microsoft-standard-WSL2' }), 'windows');
  assert.equal(linuxPlatform({ platform: 'win32', release: '10.0' }), 'windows');
  const fake = fakeSpawn();
  const service = linuxService(fake);
  await service.start('owner');
  assert.equal(fake.children.length, 1);
  assert.equal(fake.children[0].command, 'python3');
  assert.deepEqual(fake.children[0].args, [script]);
  service.dispose();
});

test('status carries the platform; the secure desktop service is reported unavailable on Linux', () => {
  const linux = createDesktopService({ enabled: true, supported: true, platform: 'linux', video: { status: () => ({ available: true, encoder: 'h264_nvenc' }) } });
  const status = linux.status('owner');
  assert.equal(status.platform, 'linux');
  assert.deepEqual(status.secure, { installed: false, current: null, enabled: false, active: false });
  assert.deepEqual(status.video, { available: true, encoder: 'h264_nvenc', reason: null });
  assert.equal(createDesktopService({ enabled: false }).status('owner').platform, 'windows');
});

test('support is re-evaluated: a login after the server start enables the running service', async () => {
  let available = false, now = 1000;
  const fake = fakeSpawn();
  const service = linuxService(fake, { supported: undefined, now: () => now, linux: { spawn: fake.spawnImpl, tokenStore: createLinuxPortalTokenStore({ file: tokenFile() }), supported: () => available } });
  assert.equal(service.status('owner').supported, false);
  await assert.rejects(service.start('owner'), { code: 'desktop-unsupported', status: 400 });
  assert.equal(fake.children.length, 0);
  available = true;
  now += 4999;
  assert.equal(service.status('owner').supported, false, 'cached for 5 s');
  now += 1;
  assert.equal(service.status('owner').supported, true);
  await service.start('owner');
  service.dispose();
});

test('a session needs the Wayland socket, the user bus and a portal; missing variables are filled in', () => {
  const present = new Set(['/run/user/1000/bus', '/usr/share/dbus-1/services/org.freedesktop.portal.Desktop.service']);
  const options = { env: {}, uid: 1000, list: () => [...present].filter((f) => f.startsWith('/run/user/1000/')).map((f) => path.basename(f)), exists: (f) => present.has(f) };
  assert.equal(linuxSessionAvailable(options), false, 'the user bus alone exists before the graphical login');
  present.add('/run/user/1000/wayland-1');
  assert.equal(linuxSessionAvailable(options), true);
  assert.deepEqual(linuxDesktopEnv(options), { XDG_RUNTIME_DIR: '/run/user/1000', WAYLAND_DISPLAY: 'wayland-1', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' });
  const kept = { XDG_RUNTIME_DIR: '/r', WAYLAND_DISPLAY: 'w', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/b,guid=1' };
  assert.deepEqual(linuxDesktopEnv({ env: kept }), kept);
  present.delete('/usr/share/dbus-1/services/org.freedesktop.portal.Desktop.service');
  assert.equal(linuxSessionAvailable(options), false);
});

test('the lease outlasts the dialog: consent given after 55 s keeps the session', async (t) => {
  const tick = clock(t);
  const fake = fakeSpawn(() => {});
  const service = linuxService(fake);
  const started = service.start('owner');
  await turn();
  const [child] = fake.children;
  await tick(55000);
  assert.equal(child.ended, false, 'the old 40 s lease must not close the helper');
  child.send({ ev: 'portal-token', token: 'granted' }, { ok: true, desktop: 'Default' });
  const { id } = await started;
  const frame = service.frame('owner', id);
  await turn();
  child.send({ ok: true, same: true });
  assert.equal((await frame).jpeg, null);
  service.dispose();
});

test('no consent is consent-required (409): from the helper after 60 s and as the 75 s safety net', async (t) => {
  const tick = clock(t);
  const fake = fakeSpawn(() => {});
  const service = linuxService(fake);
  const denied = assert.rejects(service.start('owner'), { code: 'consent-required', status: 409 });
  await turn();
  await tick(60000);
  fake.children[0].send({ ok: false, code: 'consent-required' });
  await denied;
  assert.equal(fake.children[0].ended, true, 'the session ends');
  assert.equal(service.status('owner').session, 'none');

  const silent = assert.rejects(service.start('owner'), { code: 'consent-required', status: 409 });
  await turn();
  await tick(74999);
  assert.equal(fake.children[1].ended, false);
  await tick(1);
  await silent;
});

test('helper codes pass through, and after the first reply a timeout is an ordinary helper-timeout', async (t) => {
  const tick = clock(t);
  let code = null;
  const fake = fakeSpawn((command, child) => {
    if (command.type === 'ping') child.send({ ok: true });
    else if (code) child.send({ ok: false, code, reason: 'screen-locked' });
  });
  const service = linuxService(fake);
  const { id } = await service.start('owner');
  for (const [reply, status] of [['desktop-unavailable', 423], ['clipboard-failed', 502], ['invalid-input', 502], ['display-unavailable', 400]]) {
    code = reply;
    await assert.rejects(service.frame('owner', id), { code: reply, status, ...(reply === 'desktop-unavailable' ? { reason: 'screen-locked' } : {}) });
    assert.equal(service.status('owner').session, 'own', `${reply} keeps the session`);
  }
  code = null;
  const hung = assert.rejects(service.frame('owner', id), { code: 'helper-timeout', status: 502 });
  await turn();
  await tick(12000);
  await hung;
  assert.equal(service.status('owner').session, 'none');
});

test('an unknown helper code is capture-failed, and closing during the dialog settles the start', async () => {
  const fake = fakeSpawn((command, child) => child.send({ ok: false, code: 'surprise' }));
  await assert.rejects(linuxService(fake).start('owner'), { code: 'capture-failed', status: 502 });
  const waiting = fakeSpawn(() => {});
  const service = linuxService(waiting);
  const start = assert.rejects(service.start('owner'), { code: 'helper-unavailable' });
  await turn();
  service.dispose();
  await start;
});

test('a fresh agent source skips restore and leaves the usual portal choice intact', async () => {
  const file = tokenFile();
  const store = createLinuxPortalTokenStore({ file });
  store.write('usual');
  const fake = fakeSpawn((command, child) => {
    if (command.type === 'ping') child.send({ ev: 'portal-token', token: 'temporary' }, { ok: true, desktop: 'Default' });
    else child.send({ ok: true });
  });
  const service = linuxService(fake, { file });
  const owner = 'agent:chat';
  const { id } = await service.start(owner, { agent: true, chooseSource: true, agentUntil: Date.now() + 60000 });
  try {
    assert.deepEqual(fake.children[0].lines[0], { type: 'ping' });
    assert.equal(store.read(), 'usual');
  } finally { service.stop(owner, id); }
});

test('an agent gets the main monitor only when asked for; a manual session never does', async () => {
  for (const [options, expected] of [
    [{ agent: true, mainMonitor: true, agentUntil: Date.now() + 60000 }, { type: 'ping', mainMonitor: true }],
    [{ agent: true, agentUntil: Date.now() + 60000 }, { type: 'ping' }],
    [{ mainMonitor: true }, { type: 'ping' }],
  ]) {
    const fake = fakeSpawn((command, child) => child.send({ ok: true, desktop: 'Default' }));
    const service = linuxService(fake, { file: tokenFile() });
    const owner = options.agent ? 'agent:chat' : 'owner';
    const { id } = await service.start(owner, options);
    assert.deepEqual(fake.children[0].lines[0], expected);
    service.stop(owner, id);
  }
});

test('the restore token rotates over three connections and never reaches argv or the environment', async () => {
  const file = tokenFile();
  const issued = ['token-1', 'token-2', 'token-3', null];
  const streamed = [];
  // Token event and ping reply arrive in one chunk, before any stream listener exists.
  const fake = fakeSpawn((command, child) => {
    if (command.type === 'ping') child.send({ ev: 'portal-token', token: issued[fake.children.length - 1] }, { ok: true, desktop: 'Default' });
    else {
      child.send({ ok: true });
      if (command.type === 'stream-start') child.send({ ev: 'portal-token', token: issued[fake.children.length - 1] });
    }
  });
  const service = linuxService(fake, { file });
  const store = createLinuxPortalTokenStore({ file });
  for (let i = 0; i < 4; i++) {
    const { id } = await service.start('owner');
    const child = fake.children[i];
    const previous = i ? issued[i - 1] : null;
    assert.deepEqual(child.lines[0], previous ? { portal_token: previous } : { type: 'ping' }, `connection ${i + 1}`);
    assert.equal(store.read(), issued[i]);
    if (issued[i]) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    if (previous) assert.equal(JSON.stringify([child.args, child.options.env]).includes(previous), false);
    await service.streamStart('owner', id, {}, { frame: () => streamed.push('frame'), state: () => {} });
    await turn();
    service.stop('owner', id);
  }
  assert.equal(fs.existsSync(file), false, 'no new token removes the file');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [], 'no temporary files remain');
});

test('a token that cannot be saved is logged and does not break the helper channel', async () => {
  const warnings = [];
  const fake = fakeSpawn((command, child) => child.send({ ev: 'portal-token', token: 'x' }, { ok: true }));
  const helper = launchLinuxDesktopHelper({
    log: { warn: (line) => warnings.push(line) }, spawnImpl: fake.spawnImpl,
    tokenStore: { read: () => null, write: () => { throw new Error('read-only'); } },
  });
  assert.deepEqual(await helper.call({ type: 'ping' }), { ok: true });
  assert.match(warnings[0], /read-only/);
  await helper.close();
});

test('the hidden pointer is requested from the helper at start, and only as a boolean', async () => {
  const sent = [];
  const fake = fakeSpawn((command, child) => { sent.push(command); child.send({ ok: true }); });
  const service = linuxService(fake);
  await assert.rejects(service.start('owner', { hideCursor: 'yes' }), { code: 'invalid-input' });
  await service.start('owner', { hideCursor: true });
  assert.deepEqual(sent.find((c) => c.type === 'ping'), { type: 'ping', hideCursor: true });
  service.dispose();
});

test('a monitor choice is validated, owner-bound and replaces a running encoder', async () => {
  const sent = [], starts = [], states = [];
  const fake = fakeSpawn((command, child) => {
    sent.push(command);
    const wide = !sent.some((c) => c.type === 'display-view' && c.text === 'DP-3');
    child.send(command.type.startsWith('display-')
      ? { ok: true, display: { displays: [{ id: 'Default', primary: true, width: wide ? 3840 : 1920, height: 1200 }], monitors: [{ id: 'DP-2' }, { id: 'DP-3' }], monitor: wide ? '' : 'DP-3' } }
      : { ok: true });
  });
  const video = { status: () => ({ available: true, encoder: 'x' }), detect: async () => ({ available: true, encoder: 'x' }),
    start: (options) => { starts.push([options.width, options.height]); return { stop() {} }; } };
  const service = linuxService(fake, { video });
  const { id } = await service.start('owner');
  for (const bad of [undefined, 5, 'a b', 'x'.repeat(65)]) await assert.rejects(service.selectMonitor('owner', id, bad), { code: 'invalid-display' });
  await assert.rejects(service.selectMonitor('other', id, 'DP-3'), { code: 'session-expired' });
  assert.equal(sent.some((c) => c.type === 'display-view'), false);
  await service.streamStart('owner', id, { format: 'h264', fps: 30, quality: 65, maxSize: 1920 }, { frame() {}, state: (s) => states.push(s) });
  assert.equal((await service.selectMonitor('owner', id, 'DP-3')).monitor, 'DP-3');
  assert.equal(starts.length, 2);
  assert.ok(starts[0][0] / starts[0][1] > 3 && starts[1][0] / starts[1][1] < 1.7, JSON.stringify(starts));
  assert.deepEqual(states, []);
  service.dispose();
});

test('Linux display changes reach the helper; a bad selection stays invalid-display', async () => {
  const sent = [];
  const fake = fakeSpawn((command, child) => {
    sent.push(command.type);
    child.send(command.type.startsWith('display-') ? { ok: false, code: 'display-unavailable' } : { ok: true });
  });
  const service = linuxService(fake);
  const { id } = await service.start('owner');
  const selection = { target: 'primary', device: '\\\\.\\DISPLAY1', width: 800, height: 600 };
  await assert.rejects(service.configureDisplay('owner', id, selection), { code: 'display-unavailable', status: 400 });
  await assert.rejects(service.restoreDisplay('owner', id), { code: 'display-unavailable' });
  await assert.rejects(service.configureDisplay('other', id, selection), { code: 'session-expired' });
  await assert.rejects(service.configureDisplay('owner', id, { ...selection, device: 'Default' }), { code: 'invalid-display' });
  assert.throws(() => validateDisplaySelection({ ...selection, width: 1 }), { code: 'invalid-display' });
  assert.deepEqual(sent, ['ping', 'display-set', 'display-restore']);
  service.dispose();
});

test('routes: five Windows-only routes answer windows-only without running anything; access stays owner-only', async (t) => {
  auth.setPassword('desktop-linux-password');
  const token = auth.createSession();
  const ran = [];
  const fake = fakeSpawn((command, child) => child.send({ ok: false, code: 'consent-required' }));
  const service = linuxService(fake, { setup: async () => ran.push('setup') });
  t.after(() => service.dispose());
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.headers['x-test-widget']) req.widgetAccess = {};
    if (req.headers['x-test-mcp']) req.mcpIntegration = {};
    next();
  });
  registerDesktopRoutes(app, {
    service,
    secureInstaller: () => { ran.push('installer'); throw new Error('must not run'); },
    secureSwitch: () => { ran.push('switch'); return true; },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/desktop/`;
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(token), 'content-type': 'application/json' };
  const routes = [
    ['GET', 'virtual/setup'], ['POST', 'virtual/install', { width: 604, height: 1252 }], ['GET', 'secure'],
    ['POST', 'secure/install', { action: 'install' }], ['POST', 'secure/enabled', { enabled: true }],
  ];
  for (const [method, route, body] of routes) {
    const response = await fetch(base + route, { method, headers, body: body && JSON.stringify(body) });
    assert.equal(response.status, 400, route);
    assert.deepEqual(await response.json(), { error: 'windows-only' }, route);
  }
  await assert.rejects(service.installVirtual(604, 1252), { code: 'windows-only', status: 400 });
  assert.deepEqual(ran, []);
  assert.equal(fake.children.length, 0);
  for (const extra of [{ 'x-test-widget': '1' }, { 'x-test-mcp': '1' }]) {
    assert.equal((await fetch(base + 'status', { headers: { ...headers, ...extra } })).status, 403);
  }
  const agent = auth.createSession({ agentSession: true });
  assert.equal((await fetch(base + 'status', { headers: { cookie: `cr_session=${agent}` } })).status, 403);
  const denied = await fetch(base + 'start', { method: 'POST', headers, body: '{}' });
  assert.equal(denied.status, 409);
  assert.deepEqual(await denied.json(), { error: 'consent-required' });
});

// ---------- hardware H.264 ----------

/** Wait for something that happens through real sockets. */
async function until(check, what) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
}

const FLV_HEADER = Buffer.from([0x46, 0x4c, 0x56, 1, 1, 0, 0, 0, 9, 0, 0, 0, 0]);
function flvTag(body) {
  const tag = Buffer.alloc(11 + body.length + 4);
  tag[0] = 9;
  tag.writeUIntBE(body.length, 1, 3);
  body.copy(tag, 11);
  return tag;
}

/** Fake ffmpeg: records argv and stdin, the test writes FLV or ends the process. */
function fakeFfmpeg() {
  const children = [];
  const spawnImpl = (command, args) => {
    const child = Object.assign(new EventEmitter(), {
      command, args, input: [], killed: false,
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill() { child.killed = true; },
    });
    child.stdin.on('data', (chunk) => child.input.push(chunk));
    children.push(child);
    return child;
  };
  return { spawnImpl, children };
}

/** Fake helper: connects to the socket of every `video-start`, as the Python helper does. */
function videoHelper({ connect = true, answer = () => ({ ok: true }) } = {}) {
  const helper = { commands: [], peers: [], listener: null,
    onEvent(listener) { helper.listener = listener; },
    async call(command) {
      helper.commands.push(command);
      if (command.type === 'video-start' && connect) {
        const peer = net.createConnection(command.socket);
        peer.on('error', () => {});
        helper.peers.push(peer);
        await new Promise((resolve) => peer.once('connect', resolve));
      }
      if (command.type === 'display-list') return { ok: true, display: { displays: [{ id: 'Default', primary: true, width: 1920, height: 1080 }] } };
      return answer(command);
    },
    close() {},
    types: () => helper.commands.map((c) => c.type).filter((type) => type !== 'cursor' && type !== 'keepalive'),
  };
  return helper;
}

const runtime = (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-video-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
};
const found = async () => ({ ok: true });
const refused = (file) => new Promise((resolve) => {
  const socket = net.createConnection(file);
  socket.once('connect', () => { socket.destroy(); resolve(false); });
  socket.once('error', () => resolve(true));
});

test('Linux ffmpeg reads raw NV12 from stdin and never uses ddagrab', () => {
  const base = { fps: 60, bitrate: 4500, width: 1920, height: 1080 };
  const args = linuxVideoArgs({ ...base, encoder: 'h264_nvenc' });
  const input = args.slice(args.indexOf('rawvideo') - 1, args.indexOf('pipe:0') + 1).join(' ');
  assert.match(input, /^-f rawvideo -pix_fmt nv12 -s 1920x1080 -r 60 .*-i pipe:0$/);
  assert.ok(!args.join(' ').includes('ddagrab'));
  assert.ok(args.includes('h264_nvenc') && !args.includes('-vf'));
  assert.deepEqual(args.slice(-3), ['-f', 'flv', '-']);
  const vaapi = linuxVideoArgs({ ...base, encoder: 'h264_vaapi' }).join(' ');
  assert.match(vaapi, /-vaapi_device \/dev\/dri\/renderD128 .*-vf format=nv12,hwupload -c:v h264_vaapi/);
  assert.ok(linuxVideoArgs({ ...base, encoder: 'libx264' }).includes('libx264'));
});

test('Linux encoder detection: nvenc, then vaapi, then x264; override and missing ffmpeg', async () => {
  const probe = (works, env = {}) => {
    const calls = [];
    const video = createLinuxVideo({ env, run: async (file, args) => {
      calls.push({ file, args });
      if (args.includes('-version')) return { ok: file !== 'missing' };
      return { ok: args[args.indexOf('-c:v') + 1] === works };
    } });
    const tried = () => calls.slice(1).map((c) => c.args[c.args.indexOf('-c:v') + 1]);
    return { video, calls, tried };
  };
  const last = probe('libx264');
  assert.equal(last.video.status(), null);
  assert.deepEqual(await last.video.detect(), { available: true, ffmpeg: 'ffmpeg', encoder: 'libx264' });
  assert.deepEqual(last.tried(), ['h264_nvenc', 'h264_vaapi', 'libx264']);
  assert.ok(last.calls.every((c) => !c.args.join(' ').includes('ddagrab') && c.file === 'ffmpeg'));
  assert.ok(last.calls[1].args.join(' ').includes('-f lavfi -i testsrc=size=320x320:rate=10 -frames:v 3'));
  await last.video.detect();
  assert.equal(last.calls.length, 4, 'cached');

  const forced = probe('h264_vaapi', { CRETLI_DESKTOP_ENCODER: 'h264_vaapi', CRETLI_DESKTOP_FFMPEG: '/opt/ffmpeg' });
  assert.deepEqual(await forced.video.detect(), { available: true, ffmpeg: '/opt/ffmpeg', encoder: 'h264_vaapi' });
  assert.deepEqual(forced.tried(), ['h264_vaapi']);
  const unknown = probe('libx264', { CRETLI_DESKTOP_ENCODER: 'mpeg4' });
  assert.equal((await unknown.video.detect()).reason, 'no-encoder');
  const none = probe('nothing');
  assert.equal((await none.video.detect()).reason, 'no-encoder');
  const missing = probe('libx264', { CRETLI_DESKTOP_FFMPEG: 'missing' });
  assert.deepEqual(await missing.video.detect(), { available: false, reason: 'ffmpeg-missing' });
});

test('one private socket per encoder: removed after its single connection, frames reach ffmpeg', async (t) => {
  const directory = runtime(t), ffmpeg = fakeFfmpeg(), helper = videoHelper({ connect: false });
  const video = createLinuxVideo({ spawnImpl: ffmpeg.spawnImpl, runtimeDir: directory, log: quiet });
  const frames = [], exits = [];
  const running = video.start({ ffmpeg: 'ffmpeg', encoder: 'h264_nvenc', fps: 30, bitrate: 4500, width: 4, height: 2, helper },
    { config() {}, frame: (f) => frames.push(f), exit: (code) => exits.push(code) });
  await until(() => helper.commands.length, 'video-start');
  const { socket: file, ...command } = helper.commands[0];
  const { channel, ...settings } = command;
  assert.match(channel, /^[0-9a-f]{16}$/);
  assert.deepEqual(settings, { type: 'video-start', width: 4, height: 2, fps: 30, format: 'nv12' });
  assert.equal(path.dirname(file), directory);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(ffmpeg.children.length, 0, 'ffmpeg starts with the connection');
  const peer = net.createConnection(file);
  peer.on('error', () => {});
  await until(() => ffmpeg.children.length, 'ffmpeg');
  assert.equal(fs.existsSync(file), false, 'the socket file is gone after the connection');
  assert.equal(await refused(file), true, 'no second connection');
  const picture = Buffer.from('nv12-frame!!');
  peer.write(picture);
  const [child] = ffmpeg.children;
  await until(() => Buffer.concat(child.input).length === picture.length, 'ffmpeg input');
  assert.deepEqual(Buffer.concat(child.input), picture);
  child.stdout.write(Buffer.concat([FLV_HEADER, flvTag(Buffer.from([0x17, 1, 0, 0, 0, 9, 9]))]));
  await until(() => frames.length, 'an encoded frame');
  running.stop();
  running.stop();
  assert.equal(child.killed, true);
  assert.deepEqual(helper.types(), ['video-start', 'video-stop']);
  await until(() => peer.destroyed || peer.readableEnded || peer.resume().readableEnded, 'the closed socket');
  assert.deepEqual(exits, [], 'a requested stop is not a failure');
});

test('a public runtime directory or a screen without frames fails the encoder', async (t) => {
  const directory = runtime(t), ffmpeg = fakeFfmpeg();
  const run = (options) => new Promise((resolve) => {
    const helper = videoHelper();
    createLinuxVideo({ spawnImpl: ffmpeg.spawnImpl, log: quiet, ...options })
      .start({ ffmpeg: 'ffmpeg', encoder: 'libx264', fps: 30, bitrate: 2500, width: 4, height: 2, helper },
        { config() {}, frame() {}, exit: (code, detail) => resolve({ code, detail, types: helper.types() }) });
  });
  fs.chmodSync(directory, 0o755);
  const open = await run({ runtimeDir: directory });
  assert.match(open.detail, /not private/);
  assert.deepEqual(open.types, []);
  fs.chmodSync(directory, 0o700);
  const silent = await run({ runtimeDir: directory, firstFrameTimeoutMs: 50 });
  assert.equal(silent.detail, 'no frames from the screen');
  assert.deepEqual(silent.types, ['video-start', 'video-stop']);
  assert.deepEqual(fs.readdirSync(directory), []);
});

/** The real service and Linux video module around a fake helper and a fake ffmpeg. */
async function videoService(t, helper, options = {}) {
  const ffmpeg = fakeFfmpeg();
  const video = createLinuxVideo({ spawnImpl: ffmpeg.spawnImpl, run: found, runtimeDir: runtime(t), log: quiet, ...options });
  const service = createDesktopService({ enabled: true, supported: true, platform: 'linux', launch: () => helper, video, log: quiet });
  t.after(() => service.dispose());
  const { id } = await service.start('owner');
  const states = [];
  const sink = { frame() {}, state: (s) => states.push(s), video() {}, cursor() {}, desktop() {}, backlog: () => 0 };
  return { service, id, sink, states, ffmpeg };
}

const starts = (helper) => helper.commands.filter((c) => c.type === 'video-start');

test('Linux H.264 through the service: a settings change stops the video and opens a new socket', async (t) => {
  const helper = videoHelper();
  const { service, id, sink, states, ffmpeg } = await videoService(t, helper);
  assert.equal(service.status('owner').video.available, null);
  await until(() => service.status('owner').video.available, 'the background probe');
  assert.deepEqual(service.status('owner').video, { available: true, encoder: 'h264_nvenc', reason: null });
  await service.streamStart('owner', id, { format: 'h264', fps: 30, maxSize: 1920 }, sink);
  await until(() => ffmpeg.children.length === 1, 'ffmpeg');
  await service.streamConfig('owner', id, { format: 'h264', fps: 15, maxSize: 1280 });
  await until(() => ffmpeg.children.length === 2, 'the second ffmpeg');
  assert.equal(ffmpeg.children[0].killed, true);
  assert.deepEqual(helper.types().filter((type) => type.startsWith('video-')), ['video-start', 'video-stop', 'video-start']);
  const [first, second] = starts(helper);
  assert.notEqual(first.socket, second.socket);
  assert.deepEqual([second.width, second.height, second.fps], [1280, 720, 15]);
  await service.streamConfig('owner', id, { format: 'jpeg', fps: 15 });
  assert.equal(helper.types().filter((type) => type === 'video-stop').length, 2);
  assert.equal(helper.types().at(-1), 'stream-start');
  assert.deepEqual(states, []);
});

/** Like the real helper: JPEG frames flow only after `stream-start`; `stream-config` alone is ignored. */
function jpegHelper(options) {
  const helper = videoHelper(options);
  const call = helper.call;
  let streaming = false;
  helper.call = async (command) => {
    const reply = await call(command);
    if (command.type === 'stream-start') streaming = true;
    if (command.type === 'stream-stop') streaming = false;
    return reply;
  };
  helper.frame = () => { if (streaming) helper.listener?.({ ev: 'frame', seq: 1, jpeg: Buffer.from('jpg').toString('base64') }); };
  return helper;
}

/** The page's side of the socket: every message it would receive, and its JPEG frames. */
async function pageSocket(t, service, id) {
  auth.setPassword('desktop-linux-password');
  const owner = auth.getSessionIdFromRequest(/** @type {any} */ ({ headers: { cookie: `cr_session=${auth.createSession()}` } }));
  const ws = Object.assign(new EventEmitter(), { readyState: 1, sent: [], send(data) { ws.sent.push(data); }, close() { ws.readyState = 3; ws.emit('close'); } });
  // The test service session belongs to 'owner'; the socket authenticates a real login.
  const proxy = Object.fromEntries(['streamStart', 'streamConfig', 'streamStop', 'streamAck'].map((name) => [name, (_owner, ...args) => service[name]('owner', ...args)]));
  handleDesktopStream(/** @type {any} */ (ws), { owner, service: /** @type {any} */ (proxy) });
  const send = (message) => ws.emit('message', Buffer.from(JSON.stringify(message)), false);
  const messages = () => ws.sent.filter((m) => typeof m === 'string').map((m) => JSON.parse(m));
  const jpegs = () => ws.sent.filter((m) => Buffer.isBuffer(m) && m[0] === 1);
  send({ type: 'hello', id, settings: { format: 'h264' } });
  return { ws, send, messages, jpegs };
}

for (const [name, end, options] of [
  ['the helper closes the frame socket', (helper) => helper.peers[0].destroy()],
  ['ffmpeg exits', (_helper, ffmpeg) => ffmpeg.children[0].emit('exit', 1, null)],
  ['no first frame arrives', () => {}, { firstFrameTimeoutMs: 150 }],
]) {
  test(`Linux H.264 falls back to JPEG frames for the same page when ${name}`, async (t) => {
    const helper = jpegHelper();
    const { service, id, ffmpeg } = await videoService(t, helper, options);
    const page = await pageSocket(t, service, id);
    await until(() => ffmpeg.children.length === 1, 'ffmpeg');
    end(helper, ffmpeg);
    await until(() => page.messages().some((m) => m.state === 'video-failed'), 'the fallback');
    assert.equal(ffmpeg.children[0].killed, true);
    assert.ok(helper.types().includes('video-stop'));
    // What the panel sends on video-failed.
    page.send({ type: 'settings', settings: { format: 'jpeg' } });
    await until(() => helper.types().includes('stream-start'), 'the JPEG stream');
    await turn();
    helper.frame();
    assert.equal(page.jpegs().length, 1);
    assert.equal(service.status('owner').session, 'own');
  });
}

test('a video change that cannot start leaves JPEG startable', async (t) => {
  let listed = 0;
  const helper = jpegHelper();
  const call = helper.call;
  // The second display catalog is empty, so the new encoder cannot start.
  helper.call = async (command) => (command.type === 'display-list' && ++listed > 1 ? { ok: true, display: { displays: [] } } : call(command));
  const { service, id, sink } = await videoService(t, helper);
  const frames = [];
  sink.frame = (f) => frames.push(f);
  await service.streamStart('owner', id, { format: 'h264' }, sink);
  await assert.rejects(service.streamConfig('owner', id, { format: 'h264', fps: 15 }), { code: 'video-display-unsupported' });
  await service.streamConfig('owner', id, { format: 'jpeg' });
  helper.frame();
  assert.deepEqual(frames.map((f) => f.kind), ['jpeg']);
  await service.streamConfig('owner', id, { format: 'jpeg', fps: 10 });
  assert.equal(helper.types().at(-1), 'stream-config', 'a running JPEG stream is only reconfigured');
});

test('a second connection stops the previous video before starting its own', async (t) => {
  const helper = videoHelper();
  const { service, id, sink, states, ffmpeg } = await videoService(t, helper);
  await service.streamStart('owner', id, { format: 'h264' }, sink);
  await until(() => ffmpeg.children.length === 1, 'ffmpeg');
  const second = { ...sink, state: (s) => states.push(s) };
  await service.streamStart('owner', id, { format: 'h264' }, second);
  await until(() => ffmpeg.children.length === 2, 'the second ffmpeg');
  assert.equal(ffmpeg.children[0].killed, true);
  assert.equal(ffmpeg.children[1].killed, false);
  const video = helper.commands.filter((c) => c.type.startsWith('video-'));
  assert.deepEqual(video.map((c) => c.type), ['video-start', 'video-stop', 'video-start']);
  assert.equal(video[1].channel, video[0].channel);
  assert.notEqual(video[2].channel, video[0].channel);
  // The old page closes late; the new picture and its single cursor timer survive.
  await service.streamStop('owner', id, sink);
  assert.equal(ffmpeg.children[1].killed, false);
  await service.streamStop('owner', id, second);
  const polls = () => helper.commands.filter((c) => c.type === 'cursor').length;
  const before = polls();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(polls(), before, 'no cursor timer is left behind');
  assert.deepEqual(states, []);
});

for (const step of ['detect', 'display-list']) {
  test(`overlapping and closed connections during ${step} start only the newest encoder`, async (t) => {
    const waiting = [];
    const hold = () => new Promise((resolve) => waiting.push(resolve));
    const helper = videoHelper();
    const call = helper.call;
    helper.call = async (command) => { if (step === 'display-list' && command.type === 'display-list') await hold(); return call(command); };
    const started = [];
    const video = {
      status: () => null,
      detect: async () => { if (step === 'detect') await hold(); return { available: true, ffmpeg: 'ffmpeg', encoder: 'libx264' }; },
      start: (options) => { const encoder = { options, stopped: false, stop() { encoder.stopped = true; } }; started.push(encoder); return encoder; },
    };
    const service = createDesktopService({ enabled: true, supported: true, platform: 'linux', launch: () => helper, video, log: quiet });
    t.after(() => service.dispose());
    const { id } = await service.start('owner');
    const sink = () => ({ frame() {}, state: () => assert.fail('no state for a superseded start'), video() {}, cursor() {}, backlog: () => 0 });
    const release = () => waiting.splice(0).forEach((resolve) => resolve(undefined));

    const first = service.streamStart('owner', id, { format: 'h264', fps: 10 }, sink());
    const latest = sink();
    const second = service.streamStart('owner', id, { format: 'h264', fps: 20 }, latest);
    await turn();
    release();
    await Promise.all([first, second]);
    assert.deepEqual(started.map((e) => e.options.fps), [20]);

    const third = service.streamStart('owner', id, { format: 'h264' }, latest);
    await turn();
    assert.equal(started[0].stopped, true);
    await service.streamStop('owner', id, latest);
    release();
    await third;
    assert.equal(started.length, 1, 'a closed page gets no encoder');
  });
}

test('only whole NV12 frames reach ffmpeg, and a torn tail is dropped', async (t) => {
  const ffmpeg = fakeFfmpeg(), helper = videoHelper();
  const video = createLinuxVideo({ spawnImpl: ffmpeg.spawnImpl, runtimeDir: runtime(t), log: quiet });
  const exits = [];
  video.start({ ffmpeg: 'ffmpeg', encoder: 'libx264', fps: 30, bitrate: 2500, width: 4, height: 2, helper },
    { config() {}, frame() {}, exit: (code) => exits.push(code) });
  await until(() => ffmpeg.children.length, 'ffmpeg');
  const [child] = ffmpeg.children, [peer] = helper.peers;
  const input = () => Buffer.concat(child.input).toString();
  peer.write('aaaaaaaaaaaabbbbb');
  await until(() => input().length === 12, 'the first frame');
  peer.write('bbbbbbbcccccc');
  await until(() => input().length === 24, 'the second frame');
  peer.end();
  await until(() => exits.length, 'the closed socket');
  assert.equal(input(), 'aaaaaaaaaaaabbbbbbbbbbbb');
});

test('a failing chmod or socket removal still kills ffmpeg and reports one exit', async (t) => {
  const broken = () => { throw new Error('EPERM'); };
  const start = (fsImpl) => {
    const ffmpeg = fakeFfmpeg(), helper = videoHelper(), exits = [];
    const video = createLinuxVideo({ spawnImpl: ffmpeg.spawnImpl, runtimeDir: runtime(t), log: quiet, fsImpl: { statSync: fs.statSync, chmodSync: fs.chmodSync, rmSync: fs.rmSync, ...fsImpl } });
    const running = video.start({ ffmpeg: 'ffmpeg', encoder: 'libx264', fps: 30, bitrate: 2500, width: 4, height: 2, helper },
      { config() {}, frame() {}, exit: (_code, detail) => exits.push(detail) });
    return { ffmpeg, helper, exits, running };
  };
  const chmod = start({ chmodSync: broken });
  await until(() => chmod.exits.length, 'the chmod failure');
  assert.deepEqual(chmod.exits, ['EPERM']);
  assert.deepEqual(chmod.helper.types(), [], 'an unprotected socket is never announced');

  const dying = start({ rmSync: broken });
  await until(() => dying.ffmpeg.children.length, 'ffmpeg despite the failing removal');
  dying.ffmpeg.children[0].emit('exit', 1, null);
  dying.ffmpeg.children[0].emit('error', new Error('again'));
  await turn();
  assert.equal(dying.ffmpeg.children[0].killed, true);
  assert.equal(dying.exits.length, 1);
  assert.deepEqual(dying.helper.types(), ['video-start', 'video-stop']);

  const stopped = start({ rmSync: broken });
  await until(() => stopped.ffmpeg.children.length, 'ffmpeg');
  assert.doesNotThrow(() => stopped.running.stop());
  assert.equal(stopped.ffmpeg.children[0].killed, true);
  assert.deepEqual(stopped.exits, []);
});

test('Linux H.264 on a locked screen shows locked and restarts the video after unlock', async (t) => {
  let locked = false;
  const helper = videoHelper({ answer: (command) => {
    if (locked && ['cursor', 'desktop'].includes(command.type)) throw Object.assign(new Error('desktop-unavailable'), { code: 'desktop-unavailable' });
    return { ok: true, desktop: 'Default' };
  } });
  const { service, id, sink, states, ffmpeg } = await videoService(t, helper);
  await service.streamStart('owner', id, { format: 'h264' }, sink);
  await until(() => ffmpeg.children.length === 1, 'ffmpeg');
  locked = true;
  await until(() => helper.types().includes('stream-start'), 'the JPEG stream');
  assert.equal(ffmpeg.children[0].killed, true);
  helper.listener({ ev: 'state', state: 'locked' });
  locked = false;
  helper.listener({ ev: 'state', state: 'live', desktop: 'Default' });
  await until(() => ffmpeg.children.length === 2, 'the restarted encoder');
  assert.deepEqual(states, ['locked', 'live']);
});

test('helper self-test runs without the portal modules', { skip: !hasPython }, () => {
  // -S removes site-packages, so dbus and gi cannot be imported.
  const result = spawnSync('python3', ['-I', '-S', script, '--self-test'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('every virtual key the server accepts has an evdev code', { skip: !hasPython }, () => {
  const result = spawnSync('python3', ['-I', '-S', script, '--dump-keymap'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const keymap = JSON.parse(result.stdout);
  const accepted = Array.from({ length: 256 }, (_, key) => key).filter((key) => {
    try { return Boolean(validateInput({ type: 'key', key, down: true })); } catch { return false; }
  });
  assert.ok(accepted.length > 80);
  assert.deepEqual(accepted.filter((key) => !keymap[key]), []);
});

/**
 * Live check for a person at the computer:
 *   CRETLI_TEST_DESKTOP_LIVE=1 node --test --test-name-pattern=live tests/desktop-linux.test.js
 * Accept the sharing dialog once; the second connection must not ask again.
 */
test('live portal: a frame, and a reconnect with the stored token', { skip: process.env.CRETLI_TEST_DESKTOP_LIVE !== '1' }, async () => {
  const tokenStore = createLinuxPortalTokenStore({ file: tokenFile() });
  for (const attempt of [1, 2]) {
    const helper = launchLinuxDesktopHelper({ tokenStore });
    try {
      assert.equal((await helper.call({ type: 'ping' })).desktop, 'Default', `attempt ${attempt}`);
      const frame = await helper.call({ type: 'frame', quality: 70, maxSize: 1280, force: true });
      assert.equal(Buffer.from(frame.jpeg, 'base64').subarray(0, 3).toString('hex'), 'ffd8ff');
    } finally {
      await helper.close();
    }
  }
});

test('Linux agent alternates orientation and crop frames without reconfiguring PipeWire', async () => {
  const { default: sharp } = await import('sharp');
  const jpeg = (await sharp({ create: { width: 1440, height: 900, channels: 3, background: 'white' } })
    .jpeg().toBuffer()).toString('base64');
  const fake = fakeSpawn((command, child) => child.send(command.type === 'frame'
    ? { ok: true, jpeg, observeRevision: 1 } : { ok: true, desktop: 'Default' }));
  const service = linuxService(fake);
  const owner = 'agent:chat';
  const { id } = await service.start(owner, { agent: true, agentUntil: Date.now() + 60000 });
  try {
    for (const [maxSize, quality, expected] of [[960, 75, 960], [2560, 90, 1440], [1280, 55, 1280]]) {
      const frame = await service.frame(owner, id, { maxSize, quality, force: true });
      assert.equal((await sharp(frame.jpeg).metadata()).width, expected);
      assert.deepEqual(fake.children[0].lines.at(-1), { type: 'frame', quality: 90, maxSize: 3840, force: true });
    }
    const frames = [];
    const watcher = service.observe({ frame: (frame) => frames.push(frame), state() {} },
      { fps: 15, quality: 90, maxSize: 3840 });
    await until(() => fake.children[0].lines.some((line) => line.observeRevision === 1), 'observer revision');
    watcher.stop();
    assert.equal(frames.length, 1);
    assert.equal(frames[0].data.toString('base64'), jpeg, 'high quality passes through the original portal JPEG');
  } finally { service.stop(owner, id); }
});

test('AT-SPI skips missing children but rejects lost focus and ambiguous windows', { skip: !hasPython }, () => {
  const reader = fileURLToPath(new URL('../scripts/linux/desktop_wireframe.py', import.meta.url));
  const result = spawnSync('python3', ['-I', '-S', '-c', `
import runpy, sys
from types import SimpleNamespace as NS
reader = runpy.run_path(sys.argv[1])
snapshot = reader['snapshot']
plasma = reader['plasma_window']
area = (-800, 0, 800, 600)
info = dict(uuid='abc', caption='Sample', x=-750, y=12, width=450, height=380)
assert plasma(area, 'abc', info)['nodes'][0]['rect'] == [50, 12, 450, 380]
assert plasma(area, 'def', info) is None
for patch in [dict(minimized=True), dict(width=751), dict(x=-801), dict(y=0.5), dict(height=0)]:
    assert plasma(area, 'abc', dict(info, **patch)) is None
active = reader['active_id']
roles = dict(windowRole=1, activeRole=2, idsRole=3)
values = {1:True, 2:True, 3:['abc']}
roles['activeTask'] = NS(isValid=lambda:True, data=values.get)
model = NS(property=roles.get)
assert active(model) == 'abc'
values[3].append('def')
assert active(model) is None
values.update({2:False, 3:['abc']})
assert active(model) is None
import json, subprocess
output = dict(enabled=True, scale=1, pos=dict(x=800, y=0), size=dict(width=800, height=600))
subprocess.run = lambda *args, **kwargs: NS(stdout=json.dumps(dict(outputs=[output])))
origin = reader['monitor_origin']
assert origin((800, 0, 400, 300), (900, 50, 400, 320))
assert not origin((799, 0, 400, 300), (900, 50, 400, 320))
assert not origin((800, 0, 400, 300), (750, 50, 400, 320))
output['scale'] = 1.5
assert not origin((800, 0, 400, 300), (900, 50, 400, 320))
snapshot.__globals__['kwin_frame'] = lambda title, frame: ((100, 50, 400, 320), 'window')
state = NS(ACTIVE=1, SHOWING=2, VISIBLE=3, EDITABLE=4, FOCUSED=5, SELECTED=6, CHECKED=7)
def group(*items):
    return NS(get_child_count=lambda: len(items), get_child_at_index=items.__getitem__)
def node(role, name, rect, *children):
    obj = group(*children)
    obj.get_state_set = lambda: NS(contains={1, 2, 3}.__contains__)
    obj.get_role_name = lambda: role
    obj.get_name = lambda: name
    obj.get_extents = lambda coord: NS(x=rect[0], y=rect[1], width=rect[2], height=rect[3])
    return obj
gone = NS(get_state_set=lambda: None)
button = node('button', 'Split', (20, 10, 60, 30))
window = node('frame', 'Test', (0, 0, 400, 300), None, gone, button)
window.get_process_id = lambda: 23
api = NS(StateType=state, CoordType=NS(SCREEN=0), get_desktop=lambda i: group(None, group(None, gone, window)))
area = (0, 0, 800, 600)
tree = snapshot(api, area)
assert [n['rect'] for n in tree['nodes']] == [[100, 50, 400, 320], [120, 80, 60, 30]]
api.get_desktop = lambda i: group(group(window, window))
assert snapshot(api, area) is None
api.get_desktop = lambda i: group(group(window))
states = iter([window.get_state_set(), window.get_state_set(), None])
window.get_state_set = lambda: next(states)
assert snapshot(api, area) is None
`, reader], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('KWin checks focus around the geometry lookup and unloads its one-shot script', { skip: !hasPython }, () => {
  const reader = fileURLToPath(new URL('../scripts/linux/desktop_wireframe.py', import.meta.url));
  const result = spawnSync('python3', ['-I', '-S', '-c', `
import os, runpy, sys
from types import SimpleNamespace as NS
snapshot = runpy.run_path(sys.argv[1])['kwin_snapshot']
class Receiver:
    def __init__(self, bus, path):
        bus.receiver = self
    def remove_from_connection(self):
        bus.receiver = None
class Bus:
    loaded = None
    def get_name_owner(self, name): return ':1.2'
    def get_unique_name(self): return ':1.3'
    def get_object(self, owner, path, introspect):
        assert owner == ':1.2' and not introspect
        return self
    def loadScript(self, path, name, timeout):
        assert path == name and os.path.isfile(path)
        self.loaded = path
        return 42
    def unloadScript(self, name, timeout):
        assert self.loaded == name
        self.loaded = None
    def run(self, **kw):
        self.receiver.Report('spoof', ':1.9')
        self.receiver.Report('a', ':1.2')
        if self.after == 'error':
            raise RuntimeError('failed')
        self.receiver.Report(self.after, ':1.2')
    def getWindowInfo(self, identity, **kw):
        assert identity == 'a'
        return dict(uuid='a', x=810, y=20, width=300, height=200)
bus = Bus()
service = NS(Object=Receiver, method=lambda *a, **k: lambda f:f)
sys.modules['dbus'] = NS(service=service, SessionBus=lambda **kw:bus, Interface=lambda obj, name:obj)
sys.modules['dbus.service'] = service
sys.modules['dbus.mainloop.glib'] = NS(DBusGMainLoop=object)
sys.modules['gi.repository'] = NS(GLib=NS(MainLoop=lambda:NS(quit=lambda:None)))
for bus.after in ('a', 'b', 'error'):
    try:
        tree = snapshot((800, 0, 800, 600))
        if bus.after == 'a':
            assert tree['nodes'][0]['rect'] == [10, 20, 300, 200]
        else:
            assert bus.after == 'b' and tree is None
    except RuntimeError:
        assert bus.after == 'error'
    assert bus.loaded is None and bus.receiver is None
`, reader], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('Linux manual lock ends agent access while a stream interruption does not', async () => {
  const fake = fakeSpawn();
  const service = linuxService(fake);
  const owner = 'agent:chat';
  try {
    const { id } = await service.start(owner, { agent: true, agentUntil: Date.now() + 60000, keepAwake: false });
    const child = fake.children[0];
    assert.deepEqual(child.lines[0], { type: 'ping', keepAwake: false });
    child.send({ ev: 'state', state: 'locked' });
    await turn();
    assert.equal(service.holds(owner, id), true);
    child.send({ ev: 'screen-locked' });
    await turn();
    assert.equal(service.holds(owner, id), false);
  } finally { service.dispose(); }
});

test('portal closure ends an idle agent session exactly once without another frame', async () => {
  const fake = fakeSpawn();
  const service = linuxService(fake);
  const ended = [];
  service.onSessionEnd(info => ended.push(info.reason));
  try {
    const owner = 'agent:chat';
    const { id } = await service.start(owner, { agent: true, agentUntil: Date.now() + 60000 });
    const child = fake.children[0];
    child.send({ ev: 'sharing-ended' });
    child.send({ ev: 'sharing-ended' });
    await turn();
    assert.equal(service.holds(owner, id), false);
    assert.deepEqual(ended, ['sharing-ended']);
    assert.equal(fake.children.length, 1);
  } finally { service.dispose(); }
});
