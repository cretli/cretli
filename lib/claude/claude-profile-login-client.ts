/**
 * Driver for the unmodified official `claude auth login` command. Cretli only
 * relays the browser URL and the one-time code; the client itself writes its
 * login file into the (staging) config dir. Not exercised against a real
 * account in CI: the method stays capability-gated (see claude-profile.ts).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { resolveClaudeCodeExecutable } from './claude-sdk.ts';
import { buildClaudeProfileEnv, type ClaudeProfileContext } from './claude-profile.ts';
import type { ClaudeLoginClient } from './claude-profile-login.ts';

const URL_WAIT_MS = 20_000;
const SUBMIT_WAIT_MS = 60_000;

export function createOfficialClaudeLoginClient(input: { ctx: ClaudeProfileContext; baseEnv?: Record<string, string | undefined> }): ClaudeLoginClient {
  let child: ChildProcess | null = null;
  let exited: Promise<number | null> | null = null;
  return {
    async start({ configDir, signal }) {
      const executable = resolveClaudeCodeExecutable();
      if (!executable) throw Object.assign(new Error('CLAUDE_SDK_UNAVAILABLE'), { code: 'CLAUDE_SDK_UNAVAILABLE' });
      // Same stripped environment as a run, but pointing at the staging dir.
      const env = { ...buildClaudeProfileEnv(input.baseEnv || process.env, input.ctx), CLAUDE_CONFIG_DIR: configDir };
      child = spawn(executable, ['auth', 'login'], { env: env as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'ignore'], signal });
      exited = new Promise((resolve) => { child?.on('exit', (code) => resolve(code)); child?.on('error', () => resolve(null)); });
      const url = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('login_url_timeout')), URL_WAIT_MS);
        let buffer = '';
        child?.stdout?.on('data', (chunk) => {
          buffer += String(chunk);
          const match = buffer.match(/https:\/\/\S+/);
          if (match) { clearTimeout(timer); resolve(match[0]); }
        });
        exited?.then(() => { clearTimeout(timer); reject(new Error('login_client_exited')); });
      });
      return { url };
    },
    async submitCode({ code }) {
      if (!child?.stdin || !exited) throw new Error('login_client_not_started');
      child.stdin.write(`${code}\n`);
      const status = await Promise.race([exited, new Promise<null>((resolve) => setTimeout(() => resolve(null), SUBMIT_WAIT_MS))]);
      if (status !== 0) throw new Error('login_client_failed');
    },
    // No stable account id is exposed by the client without reading its login file; unknown stays '' (fail closed on re-login).
    cancel() { try { child?.kill('SIGTERM'); } catch { /* already gone */ } },
  };
}
