import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getClaudeAuthMode } from './claude-auth-mode.ts';
import { resolveClaudeCodeExecutable } from './claude-sdk.ts';

const run = promisify(execFile);
let pending;

export function claudeLoginEmail(status) {
  if (status?.loggedIn !== true || status.authMethod !== 'claude.ai') return '';
  const email = typeof status.email === 'string' ? status.email.trim() : '';
  return email.length <= 254 && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email) ? email : '';
}

// Use the same binary and environment as the host quota query. Only return
// the display address, never the rest of the CLI status or its error output.
async function readLogin() {
  try {
    if (getClaudeAuthMode() !== 'subscription') return '';
    const executable = resolveClaudeCodeExecutable();
    if (!executable) return '';
    const { buildClaudeProcessEnv } = await import('./claude-api-key.ts');
    const { stdout } = await run(executable, ['auth', 'status', '--json'], {
      env: buildClaudeProcessEnv({ authMode: 'subscription' }),
      timeout: 3500, maxBuffer: 64 * 1024, windowsHide: true,
    });
    return claudeLoginEmail(JSON.parse(stdout));
  } catch {
    return '';
  }
}

// Coalesce simultaneous UI requests without keeping an address after a login switch.
export function readClaudeLoginEmail() {
  pending ??= readLogin().finally(() => { pending = undefined; });
  return pending;
}
