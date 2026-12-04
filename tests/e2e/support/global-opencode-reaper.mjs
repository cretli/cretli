/**
 * Playwright globalSetup / globalTeardown: stop OpenCode instances that an
 * earlier or the current E2E server left behind when it died without its
 * shutdown. Only orphans with this checkout's E2E HOME qualify (see
 * opencode-orphan-reaper.mjs), so a live server and other checkouts are safe.
 */
import { resolveE2eHomeDir } from './e2e-paths.mjs';
import { reapOrphanedE2eOpenCode } from './opencode-orphan-reaper.mjs';

export default async function reapE2eOpenCodeOrphans() {
  if (process.platform !== 'linux') return;
  try {
    await reapOrphanedE2eOpenCode({ homeDir: resolveE2eHomeDir(), log: (line) => console.log(line) });
  } catch (error) {
    // Cleanup must never fail the run.
    console.warn(`[e2e] OpenCode orphan cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
