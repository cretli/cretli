import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveAdbPath } from '../devices/service.js';
import { getDeviceLeaseManager } from './device-lease.js';

export const MAX_SCREENSHOT_BYTES = 12 * 1024 * 1024;
export const SERIAL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const EMULATOR_SERIAL = /^emulator-\d+$/;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
export const androidError = (code, status = 502) => Object.assign(new Error(code), { code, status });

/** Reuse the Devices setting; standard SDK locations also work without a shell PATH. */
export function resolveAndroidAdbPath() {
  const configured = resolveAdbPath();
  if (configured !== 'adb') return configured;
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || path.join(os.homedir(), 'Android', 'Sdk');
  const binary = path.join(sdk, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
  return existsSync(binary) ? binary : 'adb';
}

/** Binary output, bounded memory, optional stdin input and a hard process deadline; never invoke a shell. */
export function runAdb(file, args, options) {
  return new Promise((resolve, reject) => {
    const { input, ...execOpts } = options || {};
    const child = execFile(file, args, { ...execOpts, encoding: 'buffer', windowsHide: true, killSignal: 'SIGKILL', shell: false }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const code = /** @type {any} */ (err).code;
      const error = androidError(code === 'ENOENT' ? 'adb-missing' : code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'adb-output-too-large' : err.killed ? 'adb-timeout' : 'adb-failed');
      // adb install exits nonzero on signature conflicts; preserve bounded diagnostics for the caller.
      if (args[0] === 'install' || args[2] === 'install') Object.assign(error, { output: Buffer.concat([stdout || Buffer.alloc(0), stderr || Buffer.alloc(0)]).subarray(-4000).toString('utf8') });
      reject(error);
    });
    if (input !== undefined && input !== null && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

/** Only already connected and authorized transports are exposed (pairing lives in lib/android/pairing.js). */
export function parseAndroidDevices(output) {
  const devices = new Map();
  for (const line of String(output).split(/\r?\n/)) {
    const [serial, state, ...fields] = line.trim().split(/\s+/);
    if (state !== 'device' || !SERIAL.test(serial)) continue;
    const model = fields.find((field) => field.startsWith('model:'))?.slice(6).replace(/_/g, ' ').slice(0, 100) || serial;
    devices.set(serial, { serial, model });
  }
  return [...devices.values()];
}

/**
 * Discovery and still capture are read-only, so they only take a global slot
 * of the shared scheduler (max 8 ADB operations in total, bounded queue).
 */
export function createAndroidService({ runner = runAdb, getAdbPath = resolveAndroidAdbPath, scheduler = getDeviceLeaseManager() } = {}) {
  const limited = (fn) => scheduler.withDeviceSlot(null, fn);
  async function discover(adb) {
    const bytes = await runner(adb, ['devices', '-l'], { timeout: 8000, maxBuffer: 256 * 1024 });
    return parseAndroidDevices(bytes.toString('utf8'));
  }
  return {
    list: () => limited(() => discover(getAdbPath())),
    screenshot: (serial) => limited(async () => {
      if (typeof serial !== 'string' || !SERIAL.test(serial)) throw androidError('invalid-serial', 400);
      const adb = getAdbPath();
      if (!(await discover(adb)).some((device) => device.serial === serial)) throw androidError('device-not-active', 409);
      const bytes = await runner(adb, ['-s', serial, 'exec-out', 'screencap', '-p'], { timeout: 15000, maxBuffer: MAX_SCREENSHOT_BYTES });
      if (!Buffer.isBuffer(bytes) || bytes.length > MAX_SCREENSHOT_BYTES || bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG)
        || bytes.toString('ascii', 12, 16) !== 'IHDR') throw androidError('invalid-screenshot');
      const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
      if (!width || !height || width > 8192 || height > 8192 || width * height > 16000000) throw androidError('invalid-screenshot');
      return bytes;
    }),
  };
}
