import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// A fresh module graph lets Node inject traps before production routes/runtime are imported.
test('mixed project production entrypoints with injected transport/token/USB/build traps', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, ['--experimental-test-module-mocks', '--import', './tests/helpers/project-scenario-spies.mjs', '--test', './tests/helpers/project-scenarios-suite.mjs'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', resolve); });
  assert.equal(code, 0, output);
  process.stdout.write(output);
});
