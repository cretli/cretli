/**
 * Compact tool tile labels: quote-aware shell chips and bare MCP tool names.
 */
import assert from 'node:assert/strict';
import {
  getShellCommandLabel,
  getToolSearchTileLabel,
  shortMcpToolName,
  splitShellSegments,
} from '../app_front/features/chat/history/services/toolTileLabel.js';

const bash = (command) => getShellCommandLabel('Bash', { command });

// Plain commands and subcommands.
assert.equal(bash('ls -la'), 'ls');
assert.equal(bash('git status --short'), 'git status');
assert.equal(bash('git -C repo log'), 'git log');
assert.equal(bash('npm run test'), 'npm run');
assert.equal(bash('cd /repo && npm test'), 'npm test');
assert.equal(bash('cd /repo'), 'cd');

// Quoted assignment with spaces, resolved through `$A` (regression: showed "-s +6").
assert.equal(
  bash('A="$HOME/Android/Sdk/platform-tools/adb -s emulator-5554"; $A shell dumpsys window | grep -E "mCurrentFocus|Window #" | head -10'),
  'adb shell +2',
);
assert.equal(bash('ADB=/opt/adb; ${ADB} -s emu devices'), 'adb devices');
assert.equal(bash('FOO=1 BAR=2 node script.js'), 'node');
assert.equal(bash('export PATH=/x:$PATH; make build'), 'make');

// Pipes inside quotes are not separators; `2>&1` is not `&&`.
assert.equal(bash("grep -E 'a|b' file.txt"), 'grep');
assert.equal(bash('./gradlew assembleDebug 2>&1 | tail -5'), 'gradlew +1');
assert.equal(bash('ps aux || true'), 'ps +1');

// Wrappers.
assert.equal(bash('sudo -n systemctl status nginx'), 'systemctl status');
assert.equal(bash('timeout 30 curl -s http://localhost'), 'curl');

// Line continuations and newlines.
assert.equal(bash('docker \\\n  compose up'), 'docker compose');
assert.equal(bash('echo a\necho b'), 'echo +1');

// Non-shell tools and empty input.
assert.equal(getShellCommandLabel('Read', { command: 'ls' }), '');
assert.equal(bash(''), '');
assert.equal(bash('-s foo'), '');

// Long labels are clipped.
assert.equal(bash('averyveryverylongprogramname arg'), 'averyveryverylo…');

assert.deepEqual(splitShellSegments('a "b c" | d \'e;f\''), [['a', 'b c'], ['d', 'e;f']]);

// MCP names.
assert.equal(shortMcpToolName('mcp__cretli_bridge__mcp__cretli_builtincretl__android_emu_start'), 'android_emu_start');
assert.equal(shortMcpToolName('mcp__github__create_issue'), 'create_issue');
assert.equal(shortMcpToolName('mcp.acme.todo_list'), 'todo_list');
assert.equal(shortMcpToolName('Read'), 'Read');
assert.equal(shortMcpToolName('mcp'), 'mcp');

// ToolSearch queries.
assert.equal(
  getToolSearchTileLabel('select:mcp__cretli_bridge__mcp__cretli_builtincretl__android_lease,mcp__cretli_bridge__mcp__cretli_builtincretl__android_tap'),
  'android_lease +1',
);
assert.equal(getToolSearchTileLabel('select:Read'), 'Read');
assert.equal(getToolSearchTileLabel('notebook jupyter'), 'notebook jupyter');
assert.equal(getToolSearchTileLabel(''), '');

console.log('chat-tool-tile-label: ok');
