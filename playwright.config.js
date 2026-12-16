import path from 'node:path';
import { defineConfig } from '@playwright/test';
import { resolveE2eHomeDir } from './tests/e2e/support/e2e-paths.mjs';

const defaultPort = Number.parseInt(process.env.CHAT_E2E_PORT || '3311', 10);
const resolvedPort = Number.isFinite(defaultPort) ? defaultPort : 3311;
const baseUrl = process.env.CHAT_E2E_BASE_URL || `http://127.0.0.1:${resolvedPort}`;
const isMobileViewport = process.env.CHAT_E2E_MOBILE === '1';
const e2eAuthDir = process.env.CHAT_E2E_AUTH_DIR || path.resolve('.tmp/e2e-auth');
const e2eHomeDir = resolveE2eHomeDir();
// The e2e server must not share data/ with a running dev server: the OpenCode
// ownership registry (opencode-ports.json) would otherwise let the e2e startup
// sweep touch instances that belong to the developer's server.
const e2eDataDir = process.env.CHAT_E2E_DATA_DIR || path.resolve('.tmp/e2e-data');
const chromiumExecutablePath = process.env.CHAT_E2E_CHROMIUM_EXECUTABLE_PATH || undefined;
const enableVideo = process.env.CHAT_E2E_VIDEO === '1';

export default defineConfig({
  testDir: './tests/e2e',
  // A server that died without its shutdown leaves its OpenCode instances
  // (own process group) running; stop such orphans before and after the run.
  globalSetup: './tests/e2e/support/global-opencode-reaper.mjs',
  globalTeardown: './tests/e2e/support/global-opencode-reaper.mjs',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 240_000,
  expect: {
    timeout: 30_000,
  },
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: baseUrl,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: enableVideo ? 'retain-on-failure' : 'off',
    ignoreHTTPSErrors: true,
    viewport: isMobileViewport ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    actionTimeout: 30_000,
    navigationTimeout: 60_000,
    launchOptions: chromiumExecutablePath
      ? {
          executablePath: chromiumExecutablePath,
          args: ['--no-sandbox', '--disable-dev-shm-usage'],
        }
      : undefined,
  },
  outputDir: 'test-results/playwright',
  webServer: {
    command: `mkdir -p "${e2eDataDir}" && HOME="${e2eHomeDir}" CURSOR_RIPGREP_PATH=./node_modules/.bin/rg USE_HTTPS=0 CRETLI_TEST_SECRET_REQUEST_HOOK=1 PORT=${resolvedPort} CRETLI_DATA_DIR="${e2eDataDir}" CURSOR_REMOTE_DATA_DIR="${e2eDataDir}" CURSOR_REMOTE_TEST_DATA_DIR="${e2eAuthDir}" bash ./scripts/start-server-node22.sh`,
    url: `${baseUrl}/api/health`,
    timeout: 180_000,
    reuseExistingServer: !process.env.CI,
    // Without this Playwright SIGKILLs the process group: the server skips its
    // shutdown and the OpenCode instances it spawned detached survive as
    // orphans. SIGTERM lets it stop them (about 1.5 s); the timeout covers a
    // slow drain before Playwright falls back to SIGKILL.
    gracefulShutdown: { signal: 'SIGTERM', timeout: 20_000 },
  },
});
