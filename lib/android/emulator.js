import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawn as nodeSpawn } from 'node:child_process';
import { runAdb } from './adb.js';

const LOG_LIMIT = 64 * 1024;
const PORTS = Array.from({ length: 16 }, (_, i) => 5554 + i * 2);
const AVD_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SERIAL_RE = /^emulator-\d+$/;

function failure(code, status = 400) { return Object.assign(new Error(code), { code, status }); }
function outputText(value) { return Buffer.isBuffer(value) ? value.toString('utf8') : String(value ?? ''); }
function appendBounded(old, chunk) {
  const next = Buffer.concat([Buffer.from(old), Buffer.from(chunk)]);
  return next.length > LOG_LIMIT ? next.subarray(-LOG_LIMIT).toString('utf8') : next.toString('utf8');
}

export function resolveEmulatorPaths(env = process.env, home = os.homedir()) {
  const sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT || path.join(home, 'Android', 'Sdk');
  return { sdk, emulator: path.join(sdk, 'emulator', 'emulator'), adb: path.join(sdk, 'platform-tools', 'adb'), avdmanager: path.join(sdk, 'cmdline-tools', 'latest', 'bin', 'avdmanager'), sdkmanager: path.join(sdk, 'cmdline-tools', 'latest', 'bin', 'sdkmanager') };
}

export function runEmulatorCommand(file, args, { timeout = 10000, maxBuffer = 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = nodeSpawn(file, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = Buffer.alloc(0), errorOutput = Buffer.alloc(0), settled = false;
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(failure('emulator-timeout', 502)); }, timeout);
    const add = (target, chunk) => {
      const combined = Buffer.concat([target, chunk]);
      if (combined.length > maxBuffer) { child.kill('SIGKILL'); finish(failure('emulator-output-too-large', 502)); return target; }
      return combined;
    };
    const finish = (err, value) => { if (settled) return; settled = true; clearTimeout(timer); err ? reject(err) : resolve(value); };
    child.stdout?.on('data', chunk => { output = add(output, chunk); });
    child.stderr?.on('data', chunk => { errorOutput = add(errorOutput, chunk); });
    child.once('error', () => finish(failure('emulator-missing', 503)));
    child.once('close', code => code === 0 ? finish(null, output.toString('utf8')) : finish(failure('emulator-command-failed', 502)));
  });
}

export function createAndroidEmulatorService({ env = process.env, home = os.homedir(), runner = runEmulatorCommand, adbRunner = runAdb, spawn = nodeSpawn, fsModule = fs, kill = process.kill, now = Date.now } = {}) {
  const paths = resolveEmulatorPaths(env, home);
  const owned = new Map();
  let observedSerials = new Set();
  const reservedPorts = new Set();
  let starting = 0;

  async function avds() {
    try { return (await runner(paths.emulator, ['-list-avds'], { timeout: 10000, maxBuffer: 256 * 1024 })).split(/\r?\n/).map(x => x.trim()).filter(x => AVD_RE.test(x)); }
    catch (err) { if (err.code === 'emulator-missing' || err.code === 'emulator-command-failed') return []; throw err; }
  }
  async function devices() {
    try { return outputText(await adbRunner(paths.adb, ['devices'], { timeout: 8000, maxBuffer: 256 * 1024 })).split(/\r?\n/).slice(1).map(x => x.trim().split(/\s+/)).filter(x => SERIAL_RE.test(x[0] || '') && x[1] === 'device').map(x => x[0]); }
    catch { return []; }
  }
  async function status() {
    const availableAvds = await avds();
    let kvm = { available: false, code: 'kvm-denied', hint: 'Dodaj użytkownika uruchamiającego Cretli do grupy kvm, następnie zaloguj się ponownie.' };
    try { if (fsModule.accessSync) { fsModule.accessSync('/dev/kvm', fs.constants.R_OK | fs.constants.W_OK); kvm = { available: true, code: null, hint: null }; } }
    catch {}
    const serials = await devices();
    observedSerials = new Set(serials);
    const running = await Promise.all(serials.map(async serial => {
      let bootCompleted = false, avd = null;
      try { bootCompleted = outputText(await adbRunner(paths.adb, ['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], { timeout: 5000, maxBuffer: 4096 })).trim() === '1'; } catch {}
      try { avd = outputText(await adbRunner(paths.adb, ['-s', serial, 'emu', 'avd', 'name'], { timeout: 5000, maxBuffer: 4096 })).split(/\r?\n/)[0].trim() || null; } catch {}
      return { serial, avd, bootCompleted, logs: owned.get(serial)?.logs || '' };
    }));
    for (const [serial, child] of owned) {
      if (!serials.includes(serial) && !child.exited) running.push({ serial, avd: child.avd, bootCompleted: false, logs: child.logs });
      if (!serials.includes(serial) && child.exited) { owned.delete(serial); reservedPorts.delete(child.port); }
    }
    return { sdk: paths.sdk, emulatorAvailable: fsModule.existsSync(paths.emulator), avds: availableAvds, kvm, running, starting, maxEmulators: 2 };
  }
  async function start(avd) {
    if (typeof avd !== 'string' || !AVD_RE.test(avd)) throw failure('invalid-avd');
    if (starting + Math.max(owned.size, observedSerials.size) >= 2) throw failure('emulator-limit', 409);
    if ([...owned.values()].some(entry => entry.avd === avd)) throw failure('already-running', 409);
    starting++;
    let selected;
    try {
      const currentSerials = await devices();
      observedSerials = new Set(currentSerials);
      if (starting + Math.max(owned.size, currentSerials.length) > 2) throw failure('emulator-limit', 409);
      const activePorts = new Set(currentSerials.map(serial => Number(serial.slice('emulator-'.length))).filter(port => Number.isInteger(port)));
      selected = PORTS.find(port => !reservedPorts.has(port) && !activePorts.has(port));
      if (selected == null) throw failure('emulator-ports-full', 409);
      reservedPorts.add(selected);
      const knownAvds = await avds();
      if (!knownAvds.includes(avd)) throw failure('avd-not-found', 404);
      if (starting + Math.max(owned.size, observedSerials.size) > 2) throw failure('emulator-limit', 409);
      if ([...owned.values()].some(entry => entry.avd === avd)) throw failure('already-running', 409);
      const child = spawn(paths.emulator, ['-avd', avd, '-no-window', '-no-audio', '-no-boot-anim', '-no-snapshot-save', '-gpu', 'swiftshader_indirect', '-port', String(selected)], { detached: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
      const record = { avd, pid: child.pid, port: selected, logs: '', exited: false, startedAt: now() };
      owned.set(`emulator-${selected}`, record);
      child.stdout?.on('data', chunk => { record.logs = appendBounded(record.logs, chunk); });
      child.stderr?.on('data', chunk => { record.logs = appendBounded(record.logs, chunk); });
      child.once('error', () => { record.exited = true; owned.delete(`emulator-${selected}`); reservedPorts.delete(selected); });
      child.once('exit', () => { record.exited = true; });
      child.unref?.();
      return { serial: `emulator-${selected}`, avd, port: selected };
    } finally { starting--; if (selected != null && !owned.has(`emulator-${selected}`)) reservedPorts.delete(selected); }
  }
  async function stop(serial) {
    if (typeof serial !== 'string' || !SERIAL_RE.test(serial)) throw failure('invalid-serial');
    const record = owned.get(serial);
    try { await adbRunner(paths.adb, ['-s', serial, 'emu', 'kill'], { timeout: 5000, maxBuffer: 4096 }); }
    catch {
      if (!record?.pid || record.exited) throw failure('emulator-stop-failed', 502);
      try { kill(record.pid, 'SIGTERM'); } catch (err) { if (err.code !== 'ESRCH') throw failure('emulator-stop-failed', 502); }
    }
    if (record) { owned.delete(serial); reservedPorts.delete(record.port); }
    return { serial, stopped: true };
  }
  return { status, start, stop, paths };
}
