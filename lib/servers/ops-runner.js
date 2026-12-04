import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ProjectStoreError } from '../projects/validate.js';

export const OPS_TIMEOUT_MS = 16 * 60_000;
export const ASKPASS = fileURLToPath(new URL('./ops-askpass.js', import.meta.url));
export function opsEnvironment() {
  const env = /** @type {NodeJS.ProcessEnv} */ ({ ...process.env, SSH_ASKPASS: ASKPASS, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'cretli-ops' });
  delete env.SSH_AUTH_SOCK;
  return env;
}
export function validatePassphrase(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < 12 || /[\r\n\0]/.test(passphrase)) throw new ProjectStoreError('ops-key-passphrase', 400);
}
export function supportsOps(version) {
  const match = /OpenSSH_(\d+)\.(\d+)/.exec(version);
  return Boolean(match && (Number(match[1]) > 8 || (Number(match[1]) === 8 && Number(match[2]) >= 4)));
}
// Only stdin carries the secret. No shell, agent socket, diagnostic logging or secret file.
export function opsProcess(command, args, { input = '', timeoutMs = 30_000, authTimeoutMs = 30_000, env = opsEnvironment() } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = ''; let stderr = ''; let timedOut = false; let finished = false; let askpassRead = false;
    const stop = () => { timedOut = true; child.kill('SIGKILL'); };
    const timeout = setTimeout(stop, timeoutMs);
    const authentication = setTimeout(stop, authTimeoutMs);
    child.stdout.on('data', (chunk) => {
      clearTimeout(authentication);
      stdout += chunk;
      if (Buffer.byteLength(stdout) > 1024 * 1024) stop();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (!askpassRead && stderr.includes('CRETLI_ASKPASS_READ')) {
        askpassRead = true;
      }
      if (Buffer.byteLength(stderr) > 64 * 1024) stop();
    });
    const complete = (code) => {
      if (finished) return; finished = true;
      clearTimeout(timeout); clearTimeout(authentication);
      // Return fixed diagnostics only; subprocess output can echo arbitrary input.
      resolve({ code, stdout, timedOut, askpassRead,
        hostKeyError: /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/.test(stderr) });
    };
    child.on('error', () => complete(null));
    child.on('close', complete);
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
export async function requireModernSsh() {
  // Version is on stderr; use the dedicated bounded query, without secrets.
  const version = await new Promise((resolve) => {
    const child = spawn('ssh', ['-V'], { env: opsEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; child.stderr.on('data', (b) => { out += b; });
    child.on('error', () => resolve('')); child.on('close', () => resolve(out));
  });
  if (!supportsOps(String(version))) throw new ProjectStoreError('ops-openssh-unsupported', 409);
}
