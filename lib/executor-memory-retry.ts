import { setTimeout as delay } from 'node:timers/promises';
import { ExecutorLaunchDeniedError } from './executor-launch-gate.js';
import { msgLang } from './messages.js';
import { resolveCommunicationLanguage } from './communication-language.js';

/**
 * Waits out a short memory shortage before an agent process starts, then explains it without the raw command.
 * Only wrap synchronous process creation: once a client exists, replaying a turn could duplicate user actions.
 */
export async function openWithMemoryRetry<T>(
  open: () => T,
  signal: AbortSignal,
  shuttingDown: () => boolean,
  name: string,
  waits = [2000, 4000, 8000, 16000, 30000],
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    if (shuttingDown()) throw new Error('Server shutting down');
    try {
      return open();
    } catch (error) {
      if (!(error instanceof ExecutorLaunchDeniedError)) throw error;
      if (attempt >= waits.length) {
        const lang = resolveCommunicationLanguage();
        const available = new Intl.NumberFormat(lang, { maximumFractionDigits: 2 })
          .format(error.decision.hostAvailableBytes / 2 ** 30);
        throw Object.assign(new Error(msgLang(lang, 'executorLowMemory', { name, available })), { code: error.code });
      }
      await delay(waits[attempt], undefined, { signal });
    }
  }
}
