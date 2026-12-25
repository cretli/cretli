/**
 * Environment for interactive PTY sessions (colors, isolated HOME).
 */

import path from 'path';
import { accessSync, constants, statSync } from 'node:fs';
import { buildAgentChildEnv } from './agent-env.js';

/**
 * @param {{ localRuntimeHome: string, overrides?: NodeJS.ProcessEnv }} options
 * @returns {NodeJS.ProcessEnv}
 */
export function buildInteractivePtyEnv(options) {
  const localRuntimeHome = options.localRuntimeHome;
  const env = {
    ...buildAgentChildEnv('tool'),
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    CLICOLOR: '1',
    CLICOLOR_FORCE: '1',
    FORCE_COLOR: '1',
    ...(options.overrides || {}),
  };
  delete env.NO_COLOR;
  delete env.CI;
  delete env.CURSOR_HEADLESS;
  const homeDir = String(env.HOME || localRuntimeHome).trim() || localRuntimeHome;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  if (homeDir === localRuntimeHome || homeDir.startsWith(`${localRuntimeHome}/`)) {
    env.PM2_HOME = path.join(localRuntimeHome, `.pm2-uid-${uid}`);
  }
  return env;
}

/** A user service may inherit a stale shell path after host migration. */
export function resolveTerminalShell(shell = process.env.SHELL, platform = process.platform) {
  if (platform !== 'linux') return shell || 'bash';
  if (!shell || /[\\]|\.exe$/i.test(shell)) return '/bin/bash';
  const candidates = path.isAbsolute(shell) ? [shell] : (process.env.PATH || '').split(':')
    .filter(dir => path.isAbsolute(dir) && !shell.includes('/'))
    .map(dir => path.join(dir, shell));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch { /* Try the next PATH entry. */ }
  }
  return '/bin/bash';
}
