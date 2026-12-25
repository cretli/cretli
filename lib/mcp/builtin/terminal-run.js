import { spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { buildAgentChildEnv } from '../../agent-env.js';
import { trackChildProcess } from '../../child-process-registry.js';
import { getConsentWidgetBridge } from '../../chat-widgets/types/consent.js';
import { createRunConsentRegistry } from '../../devices/run-consent.js';
import { assertExecutorLaunchAllowed } from '../../executor-launch-gate.js';
import { getBuiltinMcpRuntimeDeps } from './runtime-deps.js';
import { mcpToolResult } from './result.js';

export const terminalConsents = createRunConsentRegistry({
  singleUse: true,
  timeoutMs: 45000,
  text: () => '',
  describe: ({ id, chatId, command, cwd, expiresAt }) => ({ id, chatId, command, cwd, expiresAt }),
});

const failure = (error) => mcpToolResult(error, { ok: false, error }, true);
// eslint-disable-next-line no-control-regex -- matches control characters on purpose
const hiddenCharacters = /[\p{Cf}\p{Cs}\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/u;

function execute(command, cwd, signal) {
  assertExecutorLaunchAllowed({ type: 'terminal-run', label: 'bash' });
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/setpriv', ['--no-new-privs', '/bin/bash', '--noprofile', '--norc', '-c', command], {
      detached: true, cwd, stdio: ['ignore', 'pipe', 'pipe'],
      env: buildAgentChildEnv('tool', { overrides: { BASH_ENV: undefined, ENV: undefined, TERM: 'dumb' } }),
    });
    trackChildProcess(child, { type: 'terminal-run', label: 'bash' });
    let reason = '';
    let remaining = 65536;
    const output = { stdout: '', stderr: '' };
    function stop(error) {
      if (reason) return;
      reason = error;
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ }
      }
      child.stdout.destroy();
      child.stderr.destroy();
    }
    const abort = () => stop('cancelled');
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => stop('timeout'), 30000);
    for (const stream of ['stdout', 'stderr']) {
      child[stream].setEncoding('utf8').on('data', (data) => {
        output[stream] += data.slice(0, remaining);
        remaining -= data.length;
        if (remaining < 0) stop('output-limit');
      });
    }
    child.once('error', reject);
    child.once('close', (exitCode, exitSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      const ok = exitCode === 0 && !reason;
      const result = { ok, exitCode, exitSignal, ...output, error: reason || undefined };
      resolve(mcpToolResult(JSON.stringify(result), result, !ok));
    });
  });
}

export const TERMINAL_RUN_TOOL = {
  name: 'terminal_run',
  readOnly: false,
  description: 'Run one non-interactive Bash command on the Linux host in this chat workspace after one-time human consent. Unsandboxed. No sudo or secrets. Waits up to 45s for consent, runs up to 30s, 64K characters combined output. Never retry a denial.',
  inputSchema: { type: 'object', properties: { command: { type: 'string', minLength: 1, maxLength: 4096 } }, required: ['command'], additionalProperties: false },
  async handler({ command }, { session, signal }) {
    const { chatId, workspaceFolder } = session || {};
    if (process.platform !== 'linux' || !getBuiltinMcpRuntimeDeps().chatWidgetStore
      || typeof chatId !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(chatId)
      || typeof workspaceFolder !== 'string' || !isAbsolute(workspaceFolder)) return failure('chat-workspace-required');
    if (typeof command !== 'string' || !command.trim() || command.length > 4096 || hiddenCharacters.test(command)) return failure('invalid-command');
    if (/\bsudo\b/.test(command)) return failure('sudo-manual-only');
    const cwd = await realpath(workspaceFolder);
    if (hiddenCharacters.test(cwd) || /[\n\t]/.test(cwd)) return failure('invalid-workspace');
    if (signal?.aborted) return failure('cancelled');
    getConsentWidgetBridge().attach('terminal_run', terminalConsents);
    const prompt = terminalConsents.request({ command, cwd, chatId });
    const cancel = () => terminalConsents.resolve(prompt.id, 'deny', { chatId });
    signal?.addEventListener('abort', cancel, { once: true });
    const decision = await prompt.outcome;
    signal?.removeEventListener('abort', cancel);
    if (signal?.aborted) return failure('cancelled');
    if (decision !== 'once') return failure(decision);
    return execute(command, cwd, signal);
  },
};
