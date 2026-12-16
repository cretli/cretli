/**
 * Pure label helpers for compact tool tiles (activity tray chips).
 * Kept DOM-free so the shell/MCP parsing can be unit tested in Node.
 */

export const SHELL_TOOL_NAMES = new Set(['bash', 'shell', 'sh', 'run_terminal_cmd']);
export const SHELL_LABEL_MAX_CHARS = 16;

/** Programs whose first non-flag argument is a meaningful subcommand. */
const SHELL_SUBCOMMAND_PROGRAMS = new Set([
  'git', 'npm', 'pnpm', 'yarn', 'docker', 'gh', 'adb', 'cargo', 'kubectl', 'go', 'systemctl',
]);

/** Flags that consume the next word, per subcommand program (e.g. `adb -s <serial> shell`). */
const SHELL_VALUE_FLAGS = {
  adb: new Set(['-s', '-t', '-H', '-P']),
  git: new Set(['-C', '-c']),
  docker: new Set(['-H', '--context']),
  kubectl: new Set(['-n', '--namespace', '--context']),
};

/** Wrappers that only change how the real program runs; label the wrapped program instead. */
const SHELL_WRAPPERS = new Set(['sudo', 'env', 'nohup', 'time', 'nice', 'exec', 'command']);

const ASSIGNMENT_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

/**
 * Reads the raw command string from shell tool arguments.
 * @param {unknown} args
 * @returns {string}
 */
export function readShellCommand(args) {
  if (!args || typeof args !== 'object') return '';
  const value = /** @type {Record<string, unknown>} */ (args).command ?? /** @type {Record<string, unknown>} */ (args).cmd;
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Splits a shell command into top-level segments (`&&`, `||`, `;`, `|`, newline)
 * and each segment into words, honouring quotes and backslash escapes so that
 * `grep -E "a|b"` or `A="adb -s x"` are not torn apart. Quotes are removed from
 * the resulting words. This is a display heuristic, not a shell parser.
 *
 * @param {string} command
 * @returns {string[][]}
 */
export function splitShellSegments(command) {
  /** @type {string[][]} */
  const segments = [];
  /** @type {string[]} */
  let words = [];
  let word = '';
  let inWord = false;
  /** @type {'' | '"' | "'"} */
  let quote = '';
  const endWord = () => {
    if (inWord) words.push(word);
    word = '';
    inWord = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length > 0) segments.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = '';
      else if (ch === '\\' && quote === '"' && i + 1 < command.length) { word += command[i + 1]; i += 1; }
      else word += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      const next = command[i + 1];
      i += 1;
      if (next === '\n') continue;
      word += next;
      inWord = true;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; inWord = true; continue; }
    if (ch === '\n' || ch === ';') { endSegment(); continue; }
    if (ch === '|') {
      if (command[i + 1] === '|') i += 1;
      endSegment();
      continue;
    }
    if (ch === '&' && command[i + 1] === '&') { i += 1; endSegment(); continue; }
    if (/\s/.test(ch)) { endWord(); continue; }
    word += ch;
    inWord = true;
  }
  endSegment();
  return segments;
}

/**
 * Expands a leading `$VAR` / `${VAR}` word using assignments seen earlier.
 * @param {string[]} words
 * @param {Map<string, string>} vars
 * @returns {string[]}
 */
function expandLeadingVariable(words, vars) {
  const match = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(words[0] || '');
  if (!match) return words;
  const value = vars.get(match[1] || match[2] || '');
  if (!value) return words;
  const expanded = value.split(/\s+/).filter(Boolean);
  return expanded.length > 0 ? [...expanded, ...words.slice(1)] : words;
}

/**
 * Program (plus optional subcommand) of one segment, or '' when the segment
 * does not run anything worth naming (pure assignment, bare `cd`).
 * @param {string[]} rawWords
 * @param {Map<string, string>} vars
 * @returns {string}
 */
function describeSegment(rawWords, vars) {
  let words = rawWords.slice();
  if (words[0] === 'export') words = words.slice(1);
  while (words.length > 0) {
    const assign = ASSIGNMENT_RE.exec(words[0]);
    if (!assign) break;
    vars.set(assign[1], assign[2]);
    words.shift();
  }
  if (words.length === 0) return '';
  words = expandLeadingVariable(words, vars);
  while (words.length > 1 && SHELL_WRAPPERS.has(words[0])) {
    words.shift();
    while (words.length > 1 && (words[0].startsWith('-') || ASSIGNMENT_RE.test(words[0]))) words.shift();
  }
  if (words[0] === 'timeout' && words.length > 2) {
    words = words.slice(1);
    while (words.length > 1 && words[0].startsWith('-')) words.shift();
    words = words.slice(1);
  }
  const program = (words[0] || '').split('/').pop() || '';
  if (!program || program.startsWith('-')) return '';
  if (program === 'cd') return 'cd';
  if (!SHELL_SUBCOMMAND_PROGRAMS.has(program)) return program;
  const valueFlags = SHELL_VALUE_FLAGS[/** @type {keyof typeof SHELL_VALUE_FLAGS} */ (program)];
  for (let i = 1; i < words.length; i += 1) {
    const w = words[i];
    if (!w.startsWith('-')) return `${program} ${w}`;
    if (valueFlags?.has(w)) i += 1;
  }
  return program;
}

/**
 * Short chip label for a shell call: program (plus subcommand for git/npm/adb/...)
 * and "+N" for the other commands of a `&&` / `;` / `|` chain. Variable setup
 * (`A=...;`) and a leading `cd` are not counted; `$A` is resolved to the program
 * it was assigned.
 *
 * @param {string} name
 * @param {unknown} args
 * @returns {string}
 */
export function getShellCommandLabel(name, args) {
  if (!SHELL_TOOL_NAMES.has(String(name || '').toLowerCase())) return '';
  const command = readShellCommand(args);
  if (!command) return '';
  /** @type {Map<string, string>} */
  const vars = new Map();
  const steps = splitShellSegments(command)
    .map((words) => describeSegment(words, vars))
    .filter(Boolean);
  const meaningful = steps.filter((step) => step !== 'cd');
  const list = meaningful.length > 0 ? meaningful : steps;
  if (list.length === 0) return '';
  let label = list[0];
  if (list.length > 1) label += ` +${list.length - 1}`;
  return label.length > SHELL_LABEL_MAX_CHARS ? `${label.slice(0, SHELL_LABEL_MAX_CHARS - 1)}…` : label;
}

/**
 * Bare tool name of an MCP-encoded name: `mcp__<server>__<tool>` (possibly
 * wrapped again by a bridge, e.g. `mcp__cretli_bridge__mcp__cretli_x__tool`)
 * or `mcp.<server>.<tool>` → `<tool>`. Other names are returned unchanged.
 *
 * @param {unknown} name
 * @returns {string}
 */
export function shortMcpToolName(name) {
  const raw = String(name || '').trim();
  if (/^mcp__/i.test(raw)) {
    const last = raw.split('__').filter(Boolean).pop();
    return last || raw;
  }
  if (/^mcp[./][^./]+[./]./i.test(raw)) {
    return raw.split(/[./]/).filter(Boolean).pop() || raw;
  }
  return raw;
}

/**
 * Compact label for a ToolSearch query: `select:a,b,c` names are shortened to
 * their bare MCP tool name and extra entries collapse into "+N".
 *
 * @param {string} rawQuery
 * @returns {string}
 */
export function getToolSearchTileLabel(rawQuery) {
  const raw = String(rawQuery || '').trim();
  if (!raw) return '';
  const select = raw.match(/^select:\s*(.+)$/i);
  if (!select) return raw;
  const names = select[1].split(',').map((part) => shortMcpToolName(part.trim())).filter(Boolean);
  if (names.length === 0) return raw;
  return names.length > 1 ? `${names[0]} +${names.length - 1}` : names[0];
}
