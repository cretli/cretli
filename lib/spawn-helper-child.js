/**
 * Helper process of `spawn-helper.js`: runs one command per message and sends its output back. It keeps no state.
 * When the server goes away the channel closes and the process ends after the commands still running.
 */

import { runDirect } from './spawn-helper.js';

/** @type {Map<number, AbortController>} */
const running = new Map();
const ERROR_FIELDS = /** @type {const} */ (['name', 'code', 'signal', 'killed', 'errno', 'syscall', 'path', 'cmd']);

// The service manager signals every process of the server at once; the server may still need Git while it stops.
process.on('SIGTERM', () => {});
process.on('SIGINT', () => {});

/** @param {any} error */
function describeError(error) {
  /** @type {Record<string, any>} */
  const out = { message: String(error?.message ?? error) };
  for (const field of ERROR_FIELDS) if (error?.[field] !== undefined) out[field] = error[field];
  return out;
}

/** @param {any} answer */
function reply(answer) {
  if (process.connected) process.send?.(answer, () => {});
}

process.on('message', async (/** @type {any} */ request) => {
  if (request.abort) {
    running.get(request.abort)?.abort();
    return;
  }
  const { id, file, args, options, input } = request;
  const controller = new AbortController();
  running.set(id, controller);
  try {
    const { stdout, stderr } = await runDirect(file, args, { ...options, signal: controller.signal }, input);
    reply({ id, stdout, stderr });
  } catch (error) {
    const source = /** @type {any} */ (error);
    reply({ id, stdout: source.stdout ?? '', stderr: source.stderr ?? '', error: describeError(source) });
  } finally {
    running.delete(id);
  }
});
