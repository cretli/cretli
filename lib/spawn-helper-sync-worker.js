/**
 * Worker thread of `spawn-helper-sync.js`: runs each request through its own small helper process and wakes the
 * waiting server thread. It keeps no state.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { enableSpawnHelper, runCommand } from './spawn-helper.js';

/** @type {{ port: import('node:worker_threads').MessagePort, signal: Int32Array }} */
const { port, signal } = workerData;
const ERROR_FIELDS = /** @type {const} */ (['message', 'code', 'signal', 'killed', 'errno', 'syscall', 'path']);

/** @param {any} error */
function describeError(error) {
  return Object.fromEntries(ERROR_FIELDS.filter((field) => error?.[field] !== undefined).map((field) => [field, error[field]]));
}

port.on('message', async ({ id, file, args, options }) => {
  /** @type {Record<string, any>} */
  let answer;
  try {
    answer = { id, ...await runCommand(file, args, options) };
  } catch (error) {
    const source = /** @type {any} */ (error);
    answer = { id, stdout: source?.stdout ?? '', stderr: source?.stderr ?? '', error: describeError(source) };
  }
  port.postMessage(answer);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
});

enableSpawnHelper();
parentPort?.postMessage('ready');
