// Repo map experiment, stage 1: cut source files into semantic chunks.
// Parser: @babel/core parseSync (TypeScript 7 in this repo has no classic AST API).
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseSync } from '@babel/core';

export const MAX_TEXT_CHARS = 2000;
export const MAX_FILE_BYTES = 200 * 1024;

const EXCLUDED_DIRS = new Set(['node_modules', 'dist', 'build', '.git']);
const CODE_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts']);
const STYLE_EXT = new Set(['.css', '.scss']);

/** Convert a simple glob (`*`, `**`, `?`) to a RegExp matched against a POSIX relative path. */
export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i += 1;
        if (glob[i + 1] === '/') i += 1;
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`(^|/)${re}$`);
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

/** Walk the roots and list files that can be chunked. */
export async function collectFiles(roots, { exclude = [] } = {}) {
  const patterns = exclude.map(globToRegExp);
  const files = [];
  for (const root of roots) {
    const absRoot = path.resolve(root);
    const walk = async (dir) => {
      const entries = await readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const abs = path.join(dir, entry.name);
        const rel = toPosix(path.relative(absRoot, abs));
        if (patterns.some((re) => re.test(rel))) continue;
        if (entry.isDirectory()) {
          if (!EXCLUDED_DIRS.has(entry.name)) await walk(abs);
          continue;
        }
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!CODE_EXT.has(ext) && !STYLE_EXT.has(ext)) continue;
        if (entry.name.endsWith('.min.js')) continue;
        const info = await stat(abs);
        if (info.size > MAX_FILE_BYTES) continue;
        files.push({ root: absRoot, abs, rel });
      }
    };
    await walk(absRoot);
  }
  return files;
}

/** `Modules/Books/Books.js` -> `Modules/Books`; files near the root map to their directory or `.`. */
export function moduleOf(relPath) {
  const dirs = relPath.split('/').slice(0, -1);
  return dirs.length ? dirs.slice(0, 2).join('/') : '.';
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function isFunctionLike(node) {
  return Boolean(node) && ['FunctionExpression', 'ArrowFunctionExpression', 'ClassExpression'].includes(node.type);
}

function keyName(key) {
  if (!key) return '?';
  if (key.type === 'Identifier' || key.type === 'PrivateName') return key.name ?? key.id?.name ?? '?';
  if (key.type === 'StringLiteral' || key.type === 'NumericLiteral') return String(key.value);
  return '[computed]';
}

function isCustomElementsDefine(expr) {
  if (expr?.type !== 'CallExpression') return false;
  const callee = expr.callee;
  return callee?.type === 'MemberExpression'
    && callee.object?.type === 'Identifier' && callee.object.name === 'customElements'
    && keyName(callee.property) === 'define';
}

function parserPlugins(ext) {
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') return ['typescript'];
  if (ext === '.tsx') return ['typescript', 'jsx'];
  return ['jsx'];
}

/**
 * Cut one source text into chunks.
 * @returns {{ chunks: object[], parseError: boolean }}
 */
export function chunkSource(source, {
  root = '', rootLabel = '', relPath, ext = path.extname(relPath).toLowerCase(), maxTextChars = MAX_TEXT_CHARS,
}) {
  const filePath = rootLabel ? `${rootLabel}/${relPath}` : relPath;
  const module = `${rootLabel || '.'}:${moduleOf(relPath)}`;
  const make = (kind, name, startLine, endLine, text) => ({
    id: `${filePath}#${startLine}-${endLine}:${name}`,
    root,
    path: filePath,
    module,
    kind,
    name,
    startLine,
    endLine,
    text: text.length > maxTextChars ? text.slice(0, maxTextChars) : text,
    hash: sha256(text),
  });
  const wholeFile = (kind) => make(kind, path.basename(relPath), 1, Math.max(1, source.split('\n').length), source);

  if (STYLE_EXT.has(ext)) return { chunks: [wholeFile('style')], parseError: false };

  let ast;
  try {
    ast = parseSync(source, {
      babelrc: false,
      configFile: false,
      sourceType: 'unambiguous',
      filename: relPath,
      parserOpts: { plugins: parserPlugins(ext), errorRecovery: false },
    });
  } catch {
    return { chunks: [wholeFile('file')], parseError: true };
  }

  const chunks = [];
  const slice = (node) => source.slice(node.start, node.end);
  const add = (kind, name, outer) => chunks.push(make(kind, name, outer.loc.start.line, outer.loc.end.line, slice(outer)));

  const visitClass = (cls, outer) => {
    const className = cls.id?.name ?? 'default';
    add('class', className, outer);
    for (const member of cls.body?.body ?? []) {
      const isMethod = member.type === 'ClassMethod' || member.type === 'ClassPrivateMethod' || member.type === 'TSDeclareMethod';
      const isFnProp = (member.type === 'ClassProperty' || member.type === 'ClassPrivateProperty') && isFunctionLike(member.value);
      if ((isMethod && member.body) || isFnProp) add('method', `${className}.${keyName(member.key)}`, member);
    }
  };

  const visitDeclaration = (decl, outer, exported) => {
    if (!decl) return;
    if (decl.type === 'FunctionDeclaration' || decl.type === 'TSDeclareFunction') {
      if (decl.body) add('function', decl.id?.name ?? 'default', outer);
    } else if (decl.type === 'ClassDeclaration') {
      visitClass(decl, outer);
    } else if (decl.type === 'VariableDeclaration') {
      for (const d of decl.declarations) {
        const name = d.id?.name ?? '[pattern]';
        const single = decl.declarations.length === 1;
        const range = single ? outer : d;
        if (isFunctionLike(d.init)) {
          if (d.init.type === 'ClassExpression') visitClass({ ...d.init, id: d.init.id ?? { name } }, range);
          else add('function', name, range);
        } else if (exported && d.init?.type === 'ObjectExpression') {
          add('const', name, range);
        }
      }
    } else if (exported && isFunctionLike(decl)) {
      add('function', 'default', outer);
    }
  };

  for (const stmt of ast.program.body) {
    if (stmt.type === 'ExportNamedDeclaration') visitDeclaration(stmt.declaration, stmt, true);
    else if (stmt.type === 'ExportDefaultDeclaration') visitDeclaration(stmt.declaration, stmt, true);
    else if (stmt.type === 'ExpressionStatement' && isCustomElementsDefine(stmt.expression)) {
      const arg = stmt.expression.arguments[0];
      add('element', arg?.type === 'StringLiteral' ? arg.value : '[dynamic]', stmt);
    } else visitDeclaration(stmt, stmt, false);
  }

  if (!chunks.length) chunks.push(wholeFile('file'));
  return { chunks, parseError: false };
}

/** Chunk every file under the roots. Root label = basename of the root directory. */
export async function chunkRoots(roots, { exclude = [] } = {}) {
  const files = await collectFiles(roots, { exclude });
  const chunks = [];
  let parseErrors = 0;
  for (const file of files) {
    const source = await readFile(file.abs, 'utf8');
    const result = chunkSource(source, { root: file.root, rootLabel: path.basename(file.root), relPath: file.rel });
    if (result.parseError) parseErrors += 1;
    chunks.push(...result.chunks);
  }
  return { chunks, files: files.length, parseErrors };
}
