/**
 * The outbox is enabled per harness. This pins the explicit list to adapters whose
 * user history record stores the request id, without which a send cannot be
 * reconciled. It reads sources only; it is not a live run of any harness.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

/** Transport to the file that writes its `localUser` history record. */
const HISTORY_WRITERS = {
  sdk: 'lib/sdk/sdk-prompt-accept.ts',
  claude: 'lib/claude/claude-agent-ws.ts',
  codex: 'lib/codex/codex-agent-ws.ts',
  qwen: 'harnesses/qwen/qwen-agent-ws.js',
  codebuddy: 'harnesses/codebuddy/codebuddy-agent-ws.js',
  deepseek: 'harnesses/deepseek/deepseek-agent-ws.js',
  opencode: 'harnesses/opencode/opencode-agent-ws.js',
};

test('every enabled harness is listed here and stores the request id', () => {
  const source = read('app_front/features/chat/chatOutboxSend.js');
  const list = /HISTORY_ID_TRANSPORTS = new Set\(\[([^\]]*)\]\)/.exec(source)[1];
  const enabled = [...list.matchAll(/'([^']+)'/g)].map((match) => match[1]).sort();
  assert.deepEqual(enabled, Object.keys(HISTORY_WRITERS).sort());
  for (const [transport, file] of Object.entries(HISTORY_WRITERS)) {
    const text = read(file);
    assert.match(text, /kind: 'localUser'[\s\S]{0,300}?\brequestId\b/, `${transport}: ${file}`);
  }
});
