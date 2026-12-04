import fs from 'node:fs';
import { defineConfig } from '@playwright/test';

const candidates = [process.env.CHAT_E2E_CHROMIUM_EXECUTABLE_PATH, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'];
const executablePath = candidates.find((file) => file && fs.existsSync(file));

// Self-contained: the spec bundles the real sidebar, history renderer and SPA routing with esbuild and serves it through page.route (no server, no data dir).
export default defineConfig({
  testDir: './tests/native-subagents-ui-e2e',
  testMatch: '*.spec.js',
  workers: 1,
  retries: 0,
  timeout: 60_000,
  reporter: [['list']],
  use: { launchOptions: executablePath ? { executablePath } : undefined },
  outputDir: 'test-results/native-subagents-ui-e2e',
});
