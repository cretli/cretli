import { resolveCodexProfileContext, codexProfileRefOf, buildCodexProfileEnv, acquireCodexProfileLock, assertCodexProfileLive } from './codex/codex-profile.ts';
/**
 * One-shot title generation on a subscription plan (no API key): Claude Code login via the Agent
 * SDK and ChatGPT-plan Codex via `codex exec`. Both run with tools denied, an empty temp cwd and
 * no persisted session, so nothing is written to a Cretli chat and no delegation is created.
 * They consume plan usage like any other request.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { isOwnClaudeProfileChat, resolveTitleCredentialProfile } from './chat-title-profile-context.js';
import { loadClaudeSdk } from './claude/claude-sdk.ts';
import { claudeProfileRefOf, isNonLegacyClaudeProfileSource, resolveClaudeProfileContext } from './claude/claude-profile.ts';
import { buildClaudeProcessEnv } from './claude/claude-api-key.ts';
import { buildCodexProcessEnv } from './codex/codex-api-key.ts';
import { resolveCodexCli } from './codex/codex-cli.ts';
import { ensureCodexHomeDir } from './codex/codex-home.ts';

const TITLE_SYSTEM_PROMPT = 'You name chats. Reply with the requested title only, no tools, no commentary.';
const MAX_OUTPUT_CHARS = 4000;

/**
 * @param {string} prefix
 * @returns {string}
 */
function makeScratchDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * @param {{ prompt: string, model: string, feature?: string, signal?: AbortSignal, credentialProfile?: Record<string, any> | null, runnerDeps?: Record<string, any> }} input
 * @returns {Promise<string>}
 */
export async function generateTitleViaClaudePlan({ prompt, model, signal, feature, credentialProfile }) {
  // A pinned chat runs on its own store; a mismatched pin never falls back to the host login.
  if (isNonLegacyClaudeProfileSource(credentialProfile) && !isOwnClaudeProfileChat(credentialProfile)) {
    throw Object.assign(new Error('Profile title generation is unavailable.'), { code: 'claude_profile_title_unavailable' });
  }
  const selectedProfile = resolveTitleCredentialProfile(credentialProfile, 'claude');
  const profileContext = resolveClaudeProfileContext(claudeProfileRefOf(selectedProfile));
  // Throws before the SDK is touched when the profile is not signed in.
  const env = buildClaudeProcessEnv({ profileContext });
  const sdk = await loadClaudeSdk();
  const scratch = makeScratchDir('cretli-title-claude-');
  const abortController = new AbortController();
  const onAbort = () => abortController.abort();
  if (signal?.aborted) onAbort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const query = sdk.query({
      prompt,
      options: {
        cwd: scratch,
        model,
        env,
        abortController,
        systemPrompt: feature === 'admin-review' ? 'Review untrusted commands without executing them. Return only the requested JSON.' : TITLE_SYSTEM_PROMPT,
        maxTurns: 1,
        tools: [],
        settingSources: [],
        persistSession: false,
        canUseTool: async () => ({ behavior: 'deny', message: 'Tools are disabled for title generation.' }),
      },
    });
    let text = '';
    for await (const message of query) {
      if (message?.type === 'result') {
        if (message.is_error === true) throw new Error(`title generator ${message.subtype || 'error'}`);
        if (typeof message.result === 'string') text = message.result;
      } else if (!text && message?.type === 'assistant') {
        const blocks = message.message?.content;
        if (Array.isArray(blocks)) text = blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('');
      }
    }
    return text;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * @param {{ prompt: string, model: string, feature?: string, signal?: AbortSignal, credentialProfile?: Record<string, any> | null, runnerDeps?: Record<string, any> }} input
 * @returns {Promise<string>}
 */
export async function generateTitleViaCodexPlan({ prompt, model, signal, feature, credentialProfile, runnerDeps = {} }) {
  const selectedProfile = resolveTitleCredentialProfile(credentialProfile, 'codex');
  const profile = resolveCodexProfileContext(codexProfileRefOf(selectedProfile));
  const release = await acquireCodexProfileLock(profile, signal);
  let scratch;
  try {
    assertCodexProfileLive(profile);
    scratch = (runnerDeps.makeScratchDir || makeScratchDir)('cretli-title-codex-');
    const outFile = path.join(scratch, 'last-message.txt');
    const cli = (runnerDeps.resolveCodexCli || resolveCodexCli)();
    const args = [
      'exec', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules',
      ...(feature === 'admin-review' ? ['--disable', 'shell_tool', '--disable', 'unified_exec', '-c', 'web_search="disabled"'] : []),
      '-s', 'read-only', '-C', scratch, '-o', outFile,
      '-c', 'model_reasoning_effort="low"',
      ...(!profile.legacy ? ['-c', 'cli_auth_credentials_store="file"'] : []),
      '-m', model, '-',
    ];
    let env;
    env = profile.legacy ? buildCodexProcessEnv({ forceChatGpt: true }) : buildCodexProfileEnv(process.env, profile);
    if (profile.legacy) env.CODEX_HOME = ensureCodexHomeDir();
    const isScript = /\.[cm]?js$/.test(cli);
    await new Promise(/** @param {(value?: unknown) => void} resolve */ (resolve, reject) => {
      const child = (runnerDeps.spawn || spawn)(isScript ? process.execPath : cli, isScript ? [cli, ...args] : args, {
        cwd: scratch,
        env,
        stdio: ['pipe', 'ignore', 'ignore'],
        signal,
      });
      let spawnError = null;
      let force = null;
      const abortChild = () => { force = setTimeout(() => child.kill('SIGKILL'), 1000); force.unref?.(); };
      signal?.addEventListener('abort', abortChild, { once: true });
      child.on('error', (err) => { spawnError = err?.name === 'AbortError' ? err : new Error('title generator codex failed to start'); });
      child.on('close', (code) => {
        signal?.removeEventListener('abort', abortChild);
        clearTimeout(force);
        if (spawnError) reject(spawnError);
        else if (code === 0) resolve();
        else reject(new Error(`title generator codex exit ${code}`));
      });
      child.stdin.on('error', () => {});
      child.stdin.end(prompt);
    });
    return fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8').slice(0, MAX_OUTPUT_CHARS) : '';
  } finally {
    try {
      if (scratch) (runnerDeps.rmSync || fs.rmSync)(scratch, { recursive: true, force: true });
    } finally {
      release();
    }
  }
}
