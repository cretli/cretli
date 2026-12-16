// Commands and broadcasts use separate envelopes: all open extension pages
// receive runtime messages, but only the service worker may answer commands.
export const DEFAULT_URL = 'ws://localhost:3012/ws-chrome-ext';
export const COMMAND_TYPE = 'cretli-worker-command';
export const STATUS_EVENT = 'cretli-status-changed';
export const WORKER_UNAVAILABLE = 'Cretli worker did not return a status. Reload Cretli at chrome://extensions, then reopen Options and the popup.';

export function isStatus(status) {
  return !!status && typeof status === 'object'
    && typeof status.serverUrl === 'string' && typeof status.paired === 'boolean'
    && typeof status.connected === 'boolean'
    && Array.isArray(status.allowed) && Array.isArray(status.pending);
}

export async function askWorker(message, runtime = chrome.runtime) {
  const { type: command, ...args } = message;
  const result = await runtime.sendMessage({ type: COMMAND_TYPE, command, ...args });
  if (!result || typeof result !== 'object') throw new Error(WORKER_UNAVAILABLE);
  if (command !== 'grant' && !isStatus(result)) throw new Error(result.connectionError || WORKER_UNAVAILABLE);
  return result;
}
