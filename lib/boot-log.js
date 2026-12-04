/**
 * Startup console lines after HTTP listen, plus per-stage boot timing.
 */

import { existsSync } from 'fs';
import path from 'path';
import { listBuiltinProcessLifecycles } from './agent-harness/builtin-process-lifecycles.ts';
import { resolveDataPath } from './runtime-paths.js';
import { isAuthConfigured, isLanExposed } from './auth.js';
import { getLanHost } from './lan-host.js';
import { getSdkRoomRegistryMode } from './sdk/sdk-room-registry.ts';
import { resolveServedFrontBundle } from './front-bundle.js';
import { noteBootPhase } from './server-lifecycle.js';

/**
 * Logs `[boot] phase=<name> +<ms>` where ms is the time since process start.
 * @param {string} name
 * @param {{ log?: (line: string) => void, uptimeMs?: () => number }} [deps]
 * @returns {number} elapsed ms since process start
 */
export function bootPhase(name, deps = {}) {
  const ms = Math.round((deps.uptimeMs ?? (() => process.uptime() * 1000))());
  (deps.log ?? console.log)(`[boot] phase=${name} +${ms}`);
  noteBootPhase(name);
  return ms;
}

/**
 * Logs the total time from process start to listen.
 * @param {{ log?: (line: string) => void, uptimeMs?: () => number }} [deps]
 * @returns {number}
 */
export function bootListenTotal(deps = {}) {
  const ms = Math.round((deps.uptimeMs ?? (() => process.uptime() * 1000))());
  (deps.log ?? console.log)(`[boot] listen total=${ms}`);
  return ms;
}

/**
 * @param {{
 *   protocol: string,
 *   port: number,
 *   bindHost: string,
 *   useHttps: boolean,
 *   projectRoot: string,
 *   seededRevisionCount: number,
 *   sdkRoomTransport?: { mode?: string } | null,
 *   clientDebugLogPath: string,
 *   agentCallbackToken: string,
 *   getCurrentWorkspace: () => { folders?: Array<{ name: string }> } | null,
 *   getCurrentCwd: () => string,
 * }} options
 */
export function logServerReady(options) {
  const {
    protocol,
    port,
    bindHost,
    useHttps,
    projectRoot,
    seededRevisionCount,
    sdkRoomTransport,
    clientDebugLogPath,
    agentCallbackToken,
    getCurrentWorkspace,
    getCurrentCwd,
  } = options;
  console.log(`Cretli: ${protocol}://localhost:${port}`);
  if (seededRevisionCount > 0) console.log(`  Chat history revisions seeded: ${seededRevisionCount}`);
  if (sdkRoomTransport?.mode === 'redis') {
    console.log('  SDK room bus: Redis pub-sub enabled');
    console.log(`  SDK room registry: ${getSdkRoomRegistryMode()}`);
  }
  if (isLanExposed()) {
    const lan = getLanHost();
    if (lan) console.log(`  on LAN: ${protocol}://${lan}:${port}`);
    console.log(`  Listening on: ${bindHost}`);
    if (!isAuthConfigured()) {
      console.warn('  ⚠️  LAN bind with no password — first-run /login requires CRETLI_SETUP_TOKEN.');
    }
    if (!agentCallbackToken) {
      console.warn('  ⚠️  AGENT_CALLBACK_TOKEN not set — external agent callbacks (from LAN) are rejected. Localhost callbacks (auto chat title) work without a token.');
    }
  } else {
    console.log(`  Listening on: ${bindHost} (local-only bind). For LAN: CRETLI_BIND=0.0.0.0 or a list such as 127.0.0.1,<lan-ip> (legacy: CURSOR_REMOTE_BIND)`);
  }
  if (!useHttps) {
    console.log('  (HTTPS: set USE_HTTPS=1 and add data/key.pem, data/cert.pem — required e.g. for phone dictation)');
  }
  if (!existsSync(path.join(resolveServedFrontBundle({ publicDir: path.join(projectRoot, 'public') }).dir, 'index.bundle.js'))) {
    console.warn('  ⚠️  Frontend not built — the page will be blank. Run: npm run watch:front (dev) or npm run build:front:prod');
  }
  if (!isAuthConfigured()) console.log('  Auth: no password set — open /login to set one (setup).');
  else console.log('  Auth: enabled (password set).');
  console.log('Chats store:', resolveDataPath());
  console.log('Client logs (debugRemote):', clientDebugLogPath);
  console.log('Settings (LAN):', resolveDataPath('config.json'));
  // Provider-owned runtimes (processLifecycle.warmUp) start in the background.
  for (const lifecycle of listBuiltinProcessLifecycles()) {
    if (typeof lifecycle.warmUp !== 'function') continue;
    void Promise.resolve()
      .then(() => lifecycle.warmUp?.())
      .then((result) => {
        if (result?.skipped) return;
        if (result?.ok) {
          console.log(`  ${lifecycle.label}: warm-up ready`);
          return;
        }
        console.warn(`  ${lifecycle.label}: warm-up pending —`, result?.error || 'not ready yet');
      })
      .catch((err) => {
        console.warn(`  ${lifecycle.label}: warm-up failed —`, err?.message || err);
      });
  }
  const ws = getCurrentWorkspace();
  console.log('Workspace CWD:', getCurrentCwd());
  if (ws) console.log('Folders:', ws.folders.map((f) => f.name).join(', '));
  else console.log('(no workspace file — set WORKSPACE_FILE or pick one in the app)');
}
