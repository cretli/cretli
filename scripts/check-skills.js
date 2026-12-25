#!/usr/bin/env node
/**
 * Checks for the repo-owned skills in `.agents/skills`: relative references
 * resolve, named tools and example arguments exist in the builtin MCP catalog,
 * and the `cretli-ui` component catalogue is up to date.
 *
 *   node scripts/check-skills.js            run the checks
 *   node scripts/check-skills.js --measure  print load sizes before/after
 *
 * No tool is executed; the catalog is only read.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseFrontmatter, frontmatterString } from '../lib/skills/frontmatter.js';

const root = path.resolve(import.meta.dirname, '..');
export const SKILLS_DIR = path.join(root, '.agents', 'skills');

/** Commit the load sizes are compared against. */
export const BASELINE_COMMIT = '52ae91deaaaf7359808eca3c47372fd753e92aca';

/**
 * Backticked identifiers that share a prefix with a tool family but are fields
 * or error codes, not tools.
 */
export const NON_TOOL_IDENTIFIERS = new Set([
  'delegation_id', 'reviewer_pair', 'reviewer_pair_enabled', 'reviewer_pair_members', 'reviewer_timeout',
  'smart_merge_failed', 'task_text', 'todo_id', 'todo_ids', 'watcher_held_by_orchestrator', 'watcher_hold',
  'watcher_phases', 'workflow_budget_exhausted', 'workflow_rounds_exhausted',
]);

/** Arguments the skills and prompts document in call form, `name { ... }`. */
export const ARGUMENT_OBJECTS = new Set(['scope_request']);

/**
 * @param {string} dir
 * @returns {string[]} every Markdown file below a directory, sorted
 */
export function markdownFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((item) => item.isFile() && item.name.endsWith('.md'))
    .map((item) => path.join(item.parentPath, item.name))
    .sort();
}

/**
 * Relative Markdown links and backticked `../x.md` / `references/x.md` paths.
 *
 * @param {string} text
 * @returns {{ target: string, backticked: boolean }[]}
 */
function relativeReferences(text) {
  const links = [...text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)]
    .map((match) => ({ target: match[1], backticked: false }));
  const paths = [...text.matchAll(/`((?:(?:\.\.\/)+|references\/)[\w./-]+\.md)`/g)]
    .map((match) => ({ target: match[1], backticked: true }));
  return [...links, ...paths]
    .filter(({ target }) => !target.startsWith('#') && !/^[a-z][a-z0-9+.-]*:/i.test(target))
    .map(({ target, backticked }) => ({ target: target.split('#')[0], backticked }))
    .filter(({ target }) => Boolean(target));
}

/**
 * Other projects receive only the skill folders, so a reference that leaves
 * them is broken even when the file exists in this repository.
 *
 * @param {string} skillsDir
 * @returns {string[]} `file -> target` for each reference that does not resolve
 */
export function findBrokenReferences(skillsDir) {
  const broken = [];
  for (const file of markdownFiles(skillsDir)) {
    const rel = path.relative(skillsDir, file);
    const skillDir = path.join(skillsDir, rel.split(path.sep)[0]);
    for (const { target, backticked } of relativeReferences(fs.readFileSync(file, 'utf8'))) {
      // Only a backticked path is prose that may be read from the skill folder;
      // a link is always resolved from its own file.
      const bases = backticked ? [path.dirname(file), skillDir] : [path.dirname(file)];
      const found = bases.map((base) => path.resolve(base, target)).find((full) => fs.existsSync(full));
      if (!found) broken.push(`${rel} -> ${target}`);
      else if (path.relative(skillsDir, found).split(path.sep)[0] === '..') {
        broken.push(`${rel} -> ${target} (outside the skills directory)`);
      }
    }
  }
  return broken;
}

/**
 * Index of the quote closing the string that starts at `start`, -1 when it
 * never closes, or `start` when the character is not a string opener. A quote
 * opens a string only in value or key position, so apostrophes in placeholders
 * such as `<the plan's id>` stay plain text.
 *
 * @param {string} text
 * @param {number} start
 */
function quoteEnd(text, start) {
  if (text[start] !== '"' && text[start] !== "'") return start;
  let before = start - 1;
  while (before >= 0 && /\s/.test(text[before])) before -= 1;
  if (before >= 0 && !'{[(,:|='.includes(text[before])) return start;
  return text.indexOf(text[start], start + 1);
}

/**
 * Index just past the bracket that closes the one at `start`, or -1.
 *
 * @param {string} text
 * @param {number} start
 */
function closingIndex(text, start) {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (char === '"' || char === "'") {
      i = quoteEnd(text, i);
      if (i < 0) return -1;
    } else if ('{[('.includes(char)) depth += 1;
    else if ('}])'.includes(char)) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** Splits the inside of an object or array literal on top-level commas. */
function splitTopLevel(body) {
  const parts = [];
  let depth = 0;
  let last = 0;
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i];
    if (char === '"' || char === "'") {
      const end = quoteEnd(body, i);
      i = end < 0 ? body.length : end;
    } else if ('{[(<'.includes(char)) depth += 1;
    else if ('}])'.includes(char) || (char === '>' && body[i - 1] !== '=')) depth -= 1;
    else if (char === ',' && depth === 0) {
      parts.push(body.slice(last, i));
      last = i + 1;
    }
  }
  parts.push(body.slice(last));
  return parts.map((part) => part.trim()).filter((part) => part && part !== '...' && part !== '…');
}

/**
 * Example calls written as `tool { ... }`, `tool({ ... })` or `` `tool key=value` ``.
 *
 * @param {string} text
 * @returns {{ name: string, args: string }[]} `args` is the object literal source
 */
export function extractToolCalls(text) {
  const calls = [];
  for (const match of text.matchAll(/(?<![\w.-])([a-z]+(?:_[a-z0-9]+)+)[ \t]*\(?\s*\{/g)) {
    const start = match.index + match[0].length - 1;
    const end = closingIndex(text, start);
    calls.push({ name: match[1], args: end < 0 ? '{' : text.slice(start, end) });
  }
  for (const match of text.matchAll(/`([a-z]+(?:_[a-z0-9]+)+)((?:\s+[a-z_]+=(?:[\w-]+|"[^"`]*"|'[^'`]*'))+)`/g)) {
    const pairs = match[2].match(/[a-z_]+=(?:"[^"]*"|'[^']*'|[\w-]+)/g).map((pair) => pair.replace(/=(["']?)(.*)\1$/, ': "$2"'));
    calls.push({ name: match[1], args: `{ ${pairs.join(', ')} }` });
  }
  return calls;
}

/**
 * @param {string} value example value source
 * @param {Record<string, any>} schema
 * @param {string} where
 * @param {string} key
 * @param {string[]} problems
 */
function checkValue(value, schema, where, key, problems) {
  const quoted = /^(["'])([^"'<|…]+)\1$/.exec(value);
  if (quoted && schema.enum && !schema.enum.includes(quoted[2])) {
    problems.push(`${where}: ${key} does not accept "${quoted[2]}"`);
  }
  if (value.startsWith('{')) checkObject(value, schema, `${where}.${key}`, problems);
  if (value.startsWith('[') && value.endsWith(']') && schema.items) {
    for (const item of splitTopLevel(value.slice(1, -1))) checkValue(item, schema.items, where, key, problems);
  }
}

/**
 * @param {string} literal object literal source
 * @param {Record<string, any>} schema
 * @param {string} where
 * @param {string[]} problems
 */
function checkObject(literal, schema, where, problems) {
  const properties = schema?.properties;
  if (!properties) return;
  if (!literal.endsWith('}')) {
    problems.push(`${where}: unclosed example object`);
    return;
  }
  for (const part of splitTopLevel(literal.slice(1, -1))) {
    const field = /^(["']?)([A-Za-z_]\w*)\1\??\s*(?::\s*([\s\S]*))?$/.exec(part);
    if (!field) {
      problems.push(`${where}: unrecognized field ${part}`);
      continue;
    }
    const [, , key, value = ''] = field;
    if (!Object.hasOwn(properties, key)) problems.push(`${where}: unknown argument ${key}`);
    else checkValue(value.trim(), properties[key], where, key, problems);
  }
}

/**
 * Tool names and example arguments of one text (a skill file or a server prompt).
 *
 * @param {string} text
 * @param {Map<string, { inputSchema: Record<string, any> }> & { legacyNames?: Record<string, string> }} tools
 * @param {string} label
 * @returns {string[]}
 */
export function findToolProblems(text, tools, label) {
  const problems = new Set();
  const families = new Set([...tools.keys()].filter((name) => name.includes('_')).map((name) => name.split('_')[0]));
  // Former names are reported wherever they appear, also behind an `mcp__` prefix.
  const legacy = tools.legacyNames || {};
  for (const match of text.matchAll(/(?<![a-z0-9])[a-z]+(?:_[a-z0-9]+)+(?![a-z0-9_])/g)) {
    const name = match[0].split('__').pop();
    if (Object.hasOwn(legacy, name)) problems.add(`${label}: renamed tool ${name}, use ${legacy[name]}`);
  }
  for (const match of text.matchAll(/`([a-z]+(?:_[a-z0-9]+)+)(?=[`\s({])/g)) {
    const name = match[1];
    if (families.has(name.split('_')[0]) && !tools.has(name) && !NON_TOOL_IDENTIFIERS.has(name)) {
      problems.add(`${label}: unknown tool ${name}`);
    }
  }
  for (const call of extractToolCalls(text)) {
    const tool = tools.get(call.name);
    if (!tool) {
      if (!NON_TOOL_IDENTIFIERS.has(call.name) && !ARGUMENT_OBJECTS.has(call.name) && !Object.hasOwn(legacy, call.name)) problems.add(`${label}: unknown tool ${call.name}`);
      continue;
    }
    const found = [];
    checkObject(call.args, tool.inputSchema, `${label}: ${call.name}`, found);
    for (const problem of found) problems.add(problem);
  }
  return [...problems];
}

/**
 * @param {string} skillsDir
 * @param {Map<string, { inputSchema: Record<string, any> }>} tools
 */
export function findSkillToolProblems(skillsDir, tools) {
  return markdownFiles(skillsDir)
    .flatMap((file) => findToolProblems(fs.readFileSync(file, 'utf8'), tools, path.relative(skillsDir, file)));
}

/** @returns {Promise<Map<string, any>>} builtin MCP tools by name */
export async function loadCatalogTools() {
  const own = process.env.CRETLI_DATA_DIR ? '' : fs.mkdtempSync(path.join(os.tmpdir(), 'cr-check-skills-'));
  if (own) {
    // The catalog imports persistence modules: never let them touch real data.
    process.env.CRETLI_DATA_DIR = own;
    process.on('exit', () => fs.rmSync(own, { recursive: true, force: true }));
  }
  const { CRETILI_MCP_TOOL_DEFS } = await import('../lib/mcp/builtin/catalog.js');
  const { MCP_TOOL_LEGACY_NAMES } = await import('../lib/mcp/mcp-tool-names.js');
  const tools = new Map(CRETILI_MCP_TOOL_DEFS.map((tool) => [tool.name, tool]));
  return Object.assign(tools, { legacyNames: MCP_TOOL_LEGACY_NAMES });
}

const MH = 'cretli-multi-harness';
const mh = (name) => `${MH}/references/${name}.md`;
const watcher = (name) => `cretli-watcher/references/${name}.md`;
const OLD_LOOP = [`${MH}/SKILL.md`, mh('loop-protocol')];
const NAMED = [`${MH}/SKILL.md`, mh('delegation-cycle'), mh('ratings')];
const LOOP = [...NAMED, mh('loop-protocol'), mh('model-picking'), mh('review')];

/**
 * The same three scenarios on both sides. Conditional references (parallelism,
 * recovery) are excluded after the split; before it that text was inline.
 */
export const SCENARIOS = [
  { id: 'named entry only', before: [`${MH}/SKILL.md`], after: [`${MH}/SKILL.md`] },
  { id: 'named', before: OLD_LOOP, after: NAMED },
  { id: 'loop', before: [...OLD_LOOP, mh('model-picking')], after: LOOP },
  {
    id: 'Watcher cycle',
    before: [...OLD_LOOP, mh('model-picking'), mh('watcher-autopilot')],
    after: ['cretli-watcher/SKILL.md', watcher('plan-gate'), watcher('cycle'), watcher('worktree'), ...LOOP],
  },
];

/**
 * Sizes of the `before` scenarios at {@link BASELINE_COMMIT}, stored so that the
 * comparison also runs in a clone without that commit.
 */
export const BASELINE_SIZES = Object.freeze({
  'named entry only': 6319,
  named: 22862,
  loop: 35149,
  'Watcher cycle': 38242,
});

/** @param {string} file skill-relative path @returns {string | null} content at the baseline commit */
export function readBaseline(file) {
  try {
    return execFileSync('git', ['show', `${BASELINE_COMMIT}:.agents/skills/${file}`], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

const readCurrent = (file) => {
  const full = path.join(SKILLS_DIR, file);
  return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null;
};

/** @returns {{ id: string, before: number, after: number, scenario: typeof SCENARIOS[number] }[]} */
export function measureScenarios() {
  const size = (files, read) => files.reduce((sum, file) => {
    const text = read(file);
    if (text === null) throw new Error(`cannot read ${file}`);
    return sum + text.length;
  }, 0);
  return SCENARIOS.map((scenario) => ({
    id: scenario.id,
    before: BASELINE_SIZES[scenario.id],
    after: size(scenario.after, readCurrent),
    scenario,
  }));
}

/** Characters of all `description` lines: the part every prompt pays for. */
function catalogSize(files, read) {
  return files.filter((file) => file.endsWith('/SKILL.md'))
    .reduce((sum, file) => sum + frontmatterString(parseFrontmatter(read(file)), 'description').length, 0);
}

/** @returns {string} Markdown report of every measured size */
export function renderMeasurement() {
  const current = markdownFiles(SKILLS_DIR).map((file) => path.relative(SKILLS_DIR, file).split(path.sep).join('/'));
  const baseline = execFileSync('git', ['ls-tree', '-r', '--name-only', BASELINE_COMMIT, '.agents/skills'], { cwd: root, encoding: 'utf8' })
    .split('\n').filter((line) => line.endsWith('.md')).map((line) => line.slice('.agents/skills/'.length));
  const length = (file, read) => read(file)?.length ?? '-';
  const lines = ['| Scenario | Before | After |', '| --- | ---: | ---: |'];
  const rows = measureScenarios();
  for (const row of rows) lines.push(`| ${row.id} | ${row.before} | ${row.after} |`);
  lines.push(`| catalog descriptions (all skills) | ${catalogSize(baseline, readBaseline)} | ${catalogSize(current, readCurrent)} |`, '');
  for (const { id, scenario } of rows) {
    for (const [side, files, read] of [['before', scenario.before, readBaseline], ['after', scenario.after, readCurrent]]) {
      lines.push(`- ${id}, ${side}: ${files.map((file) => `\`${file}\` ${length(file, read)}`).join(', ')}`);
    }
  }
  lines.push('', '| File | Before | After |', '| --- | ---: | ---: |');
  for (const file of [...new Set([...baseline, ...current])].sort()) {
    lines.push(`| \`${file}\` | ${length(file, readBaseline)} | ${length(file, readCurrent)} |`);
  }
  return lines.join('\n');
}

/** @returns {Promise<string[]>} every problem found in the repository skills */
export async function checkSkills() {
  const { DEFAULT_PATHS, scanComponents, verifyCatalog } = await import('./skill-ui-catalog.js');
  return [
    ...findBrokenReferences(SKILLS_DIR).map((item) => `broken reference: ${item}`),
    ...findSkillToolProblems(SKILLS_DIR, await loadCatalogTools()),
    ...verifyCatalog(fs.readFileSync(DEFAULT_PATHS.reference, 'utf8'), scanComponents()),
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--measure')) {
    console.log(renderMeasurement());
  } else {
    const problems = await checkSkills();
    for (const problem of problems) console.error(problem);
    console.log(problems.length ? `${problems.length} problem(s)` : 'skills ok');
    process.exitCode = problems.length ? 1 : 0;
  }
}
