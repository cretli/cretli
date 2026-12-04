import path from 'node:path';

/**
 * HOME of the E2E server (one per checkout); shared by the config and the
 * reaper hooks. Always absolute: a relative HOME would read the same in every
 * checkout and let one checkout's reaper match another's processes.
 */
export function resolveE2eHomeDir(env = process.env) {
  return path.resolve(env.CHAT_E2E_HOME_DIR || '.tmp/e2e-home');
}
