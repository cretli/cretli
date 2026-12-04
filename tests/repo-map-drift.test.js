import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { access, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chunkSource } from '../scripts/repo-map/chunk.mjs';
import {
  assignFamilies, buildDrift, chunkFile, LCS_MAX_CELLS, pairId, findDriftCandidates, lineDiff, loadFullText, normalizeForDiff, sampleForJudging,
} from '../scripts/repo-map/drift.mjs';
import {
  canonicalPair, createClaudeCliJudge, createFakeJudge, createOllamaJudge, invertDiff, judgePairs, validateVerdict,
} from '../scripts/repo-map/judge.mjs';
import { score } from '../scripts/repo-map/drift-score.mjs';
import { installFetchGuard, LOCAL_ALLOWED_HOSTS } from '../scripts/repo-map/embed.mjs';
import { jsonForScript, renderHtml } from '../scripts/repo-map/report.mjs';

const exec = promisify(execFile);
const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/repo-map/index.mjs');
const sha = (t) => createHash('sha256').update(t).digest('hex');

const mk = (i, over = {}) => ({
  id: `r/f${i}.js#1-9:f${i}`, root: '/tmp/r', path: `r/f${i}.js`, module: 'r:.', kind: 'function', name: `f${i}`,
  startLine: 1, endLine: 9, text: `function f${i}() {}`, hash: `h${i}`, ...over,
});
const scanOf = (lists) => ({ neighbours: lists.map((l) => l.map(([j, sim]) => ({ j, sim }))) });

test('drift band: lo inclusive, hi exclusive; same hash, same file and short chunks are skipped', () => {
  const chunks = [mk(0), mk(1), mk(2), mk(3, { hash: 'h0' }), mk(4, { path: 'r/f0.js' }), mk(5, { endLine: 2 }), mk(6), mk(7, { endLine: 3 })];
  const scan = scanOf([
    [[1, 0.985], [2, 0.95], [3, 0.94], [4, 0.93], [6, 0.9], [6, 0.89]],
    [], [], [], [], [[7, 0.95]], [], [],
  ]);
  const got = findDriftCandidates(chunks, scan).map((p) => `${p.a}-${p.b}`);
  assert.deepEqual(got.sort(), ['0-2', '0-6']);
});

test('normalizeForDiff: renamed copies are equal, a changed condition or call is not', () => {
  const a = 'function sumA(items) {\n  // total\n  return items.reduce((s, x) => s + x.price, 0);\n}';
  const b = 'function sumB(rows) { return rows.reduce((acc, r) => acc + r.price, 0); }';
  const c = 'function sumC(rows) { return rows.reduce((acc, r) => acc - r.price, 0); }';
  const d = 'function sumD(rows) { rows.requestUpdate(); return rows.reduce((acc, r) => acc + r.price, 0); }';
  assert.equal(normalizeForDiff(a), normalizeForDiff(b));
  assert.notEqual(normalizeForDiff(b), normalizeForDiff(c));
  assert.notEqual(normalizeForDiff(b), normalizeForDiff(d));
});

test('normalizeForDiff keeps literals and never reads a comment inside a string', () => {
  const on = (ev) => `function f(el) { el.removeEventListener('${ev}', this.h); }`;
  assert.notEqual(normalizeForDiff(on('change')), normalizeForDiff(on('nu-change')), 'event name is behaviour');
  const glob = (x) => `const p = 'src/**/*.js'; run(p, ${x}); const q = '*/';`;
  assert.notEqual(normalizeForDiff(glob('1')), normalizeForDiff(glob('2')), '/* inside a string is not a comment');
  const url = (x) => `const u = "https://a.example/${x}"; fetch(u);`;
  assert.notEqual(normalizeForDiff(url('v1')), normalizeForDiff(url('v2')));
  assert.equal(normalizeForDiff('a(); // note\nb();'), normalizeForDiff('x(); /* other */ y();'));
  const re = (x) => `const r = /[//]${x}/g; test(r, a / b);`;
  assert.notEqual(normalizeForDiff(re('one')), normalizeForDiff(re('two')), '// inside a regex literal is not a comment');
  const host = (h) => `if (/https?:\\/\\/${h}\\.example/.test(u)) go();`;
  assert.notEqual(normalizeForDiff(host('a')), normalizeForDiff(host('b')));
  assert.equal(normalizeForDiff('x = a / b / c;'), normalizeForDiff('y = d / e / f;'), 'division is not a regex');
  for (const ctx of ['x + ', 'return ', 'a && ', '[', 'f(1, ', '!']) {
    const after = (x) => `const r = ${ctx}/[//]${x}/.test(s);`;
    assert.notEqual(normalizeForDiff(after('one')), normalizeForDiff(after('two')), `regex after "${ctx}"`);
  }
  assert.equal(normalizeForDiff('n = (a + b) / 2 / c; // x'), normalizeForDiff('m = (d + e) / 2 / f;'), 'division after ) and a number');
});

test('lineDiff falls back to a bounded set difference for very long chunks', () => {
  const big = (tag) => Array.from({ length: 2100 }, (_, i) => `line ${i}${i === 7 ? tag : ''}`).join('\n');
  assert.ok(2100 * 2100 > LCS_MAX_CELLS);
  const d = lineDiff(big('x'), big('y'));
  assert.match(d, /^@@ \(uproszczony diff/);
  assert.match(d, /^- line 7x$/m);
  assert.match(d, /^\+ line 7y$/m);
});

test('loadFullText re-cuts the file: indented class method > 2000 chars with a second node on its last line', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'repo-map-drift-'));
  try {
    const root = path.join(dir, 'front');
    await mkdir(path.join(root, 'Modules'), { recursive: true });
    const body = Array.from({ length: 120 }, (_, i) => `    this.value${i} = compute(${i}, 'label number ${i}');`).join('\n');
    const source = `class Big {\n  render() {\n${body}\n  } other() { return 1; }\n}\n`;
    const file = path.join(root, 'Modules/big.js');
    await writeFile(file, source);
    const [chunk] = chunkSource(source, { root, rootLabel: 'front', relPath: 'Modules/big.js' }).chunks.filter((c) => c.name === 'Big.render');
    assert.ok(chunk.text.length === 2000, 'embedded text is truncated');
    assert.equal(chunkFile(chunk).abs, file);
    const full = await loadFullText(chunk);
    assert.ok(full.text.length > 2000);
    assert.equal(sha(full.text), chunk.hash);
    assert.ok(full.text.startsWith('render() {') && full.text.endsWith('}'));

    await writeFile(file, source.replace('label number 7', 'label number seven'));
    assert.deepEqual(await loadFullText(chunk), { skip: 'stale' });
    await rm(file);
    assert.deepEqual(await loadFullText(chunk), { skip: 'missing' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('lineDiff shows changed lines with context and trims long output', () => {
  const a = 'a\nb\nc\nd\ne\nf\ng';
  const b = 'a\nb\nc\nD\ne\nf\ng';
  assert.equal(lineDiff(a, b, { context: 1 }), '  c\n- d\n+ D\n  e');
  assert.equal(lineDiff('  x  y', 'x y'), '');
  const long = lineDiff(Array.from({ length: 50 }, (_, i) => `a${i}`).join('\n'), Array.from({ length: 50 }, (_, i) => `b${i}`).join('\n'), { maxLines: 10 });
  assert.match(long, /… \(90 more lines\)$/);
});

test('sampleForJudging is deterministic, stratified and caps pairs per family', () => {
  const cands = [];
  for (let i = 0; i < 60; i += 1) cands.push({ a: i, b: i + 100, sim: 0.9 + (i % 3) * 0.03 + 0.001 });
  for (let i = 0; i < 10; i += 1) cands.push({ a: 500, b: 600 + i, sim: 0.97 }); // one big family
  const fam = assignFamilies(cands);
  assert.equal(fam.find((p) => p.a === 500).familySize, 10);
  const s1 = sampleForJudging(fam, { sample: 12, seed: 3 });
  const s2 = sampleForJudging(fam, { sample: 12, seed: 3 });
  assert.deepEqual(s1, s2);
  assert.equal(s1.length, 12);
  assert.ok(s1.filter((p) => p.a === 500).length <= 2);
  const strata = [0, 0, 0];
  for (const p of s1) strata[Math.min(2, Math.floor((p.sim - 0.9) / ((0.985 - 0.9) / 3)))] += 1;
  assert.deepEqual(strata, [4, 4, 4]);
  // fill from other strata when one is short
  const short = assignFamilies(cands.filter((p) => p.sim < 0.93));
  assert.equal(sampleForJudging(short, { sample: 12, seed: 3 }).length, 12);
});

test('validateVerdict turns malformed answers into error', () => {
  assert.equal(validateVerdict('not json').verdict, 'error');
  assert.equal(validateVerdict({ verdict: 'maybe', suspect: 'a', confidence: 1, reason: 'x' }).verdict, 'error');
  assert.equal(validateVerdict({ verdict: 'bug', suspect: 'a', confidence: 2, reason: 'x' }).verdict, 'error');
  assert.equal(validateVerdict({ verdict: 'bug', suspect: 'a', confidence: 0.5, reason: ' ' }).verdict, 'error');
  const ok = validateVerdict(JSON.stringify({ verdict: 'bug', suspect: 'b', confidence: 0.7, reason: 'x'.repeat(400) }));
  assert.equal(ok.verdict, 'bug');
  assert.equal(ok.reason.length, 300);
});

const pairOf = (ha, hb, diff = '- a\n+ b\n+ c') => ({
  chunkA: { path: `p/${ha}.js`, startLine: 1, endLine: 5, hash: ha }, chunkB: { path: `p/${hb}.js`, startLine: 1, endLine: 5, hash: hb },
  textA: 'a', textB: 'b', diff,
});

test('judgePairs caches verdicts, skips caching errors, survives a torn line and maps suspect for reversed pairs', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'repo-map-judge-'));
  try {
    const first = createFakeJudge();
    const r1 = await judgePairs([pairOf('h1', 'h2')], first, { cacheDir: dir });
    assert.equal(first.calls, 1);
    assert.equal(r1.verdicts[0].verdict, 'bug');
    assert.equal(r1.verdicts[0].suspect, 'a'); // more "+" lines: A lacks what B has

    // the same pair seen from the other side: cache hit, suspect mapped to the new orientation
    const second = createFakeJudge();
    const reversed = { ...pairOf('h2', 'h1'), diff: invertDiff('- a\n+ b\n+ c') };
    const r2 = await judgePairs([reversed], second, { cacheDir: dir });
    assert.equal(second.calls, 0);
    assert.equal(r2.verdicts[0].suspect, 'b');

    const failing = { name: 'fake', model: 'fake-v1', calls: 0, judge: async () => { failing.calls += 1; return { verdict: 'error', error: 'x' }; } };
    await judgePairs([pairOf('h3', 'h4')], failing, { cacheDir: dir });
    const [file] = await readdir(dir);
    const text = await readFile(path.join(dir, file), 'utf8');
    assert.equal(text.trim().split('\n').length, 1, 'errors are not cached');
    await writeFile(path.join(dir, file), text.slice(0, -10));
    const third = createFakeJudge();
    await judgePairs([pairOf('h1', 'h2'), pairOf('h5', 'h6')], third, { cacheDir: dir });
    assert.equal(third.calls, 2, 'torn record recomputed');
    const fourth = createFakeJudge();
    await judgePairs([pairOf('h1', 'h2'), pairOf('h5', 'h6')], fourth, { cacheDir: dir });
    assert.equal(fourth.calls, 0, 'records after the torn line are readable');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('canonicalPair orders by hash', () => {
  assert.equal(canonicalPair({ hash: 'b' }, { hash: 'a' }).swapped, true);
  assert.equal(canonicalPair({ hash: 'a' }, { hash: 'b' }).swapped, false);
});

function fakeSpawn(behaviour) {
  const calls = [];
  const spawn = (bin, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    let stdin = '';
    child.stdin = { on() {}, end(text) { stdin = text; queueMicrotask(() => behaviour(child, stdin)); } };
    child.kill = (sig) => { calls.at(-1).killed = sig; };
    calls.push({ bin, args, opts, get stdin() { return stdin; } });
    return child;
  };
  return { spawn, calls };
}

test('claude-cli judge: isolated flags, code only in stdin, temp cwd removed, structured_output read', async () => {
  const answer = { verdict: 'helper', suspect: 'none', confidence: 0.8, reason: 'tylko nazwy' };
  const { spawn, calls } = fakeSpawn((child) => {
    child.stdout.emit('data', JSON.stringify({ is_error: false, structured_output: answer, total_cost_usd: 0.001 }));
    child.emit('close', 0);
  });
  const judge = createClaudeCliJudge({ spawn });
  const v = await judge.judge({ a: { path: 'x.js', startLine: 1, endLine: 2, text: 'SECRET_CODE_A' }, b: { path: 'y.js', startLine: 1, endLine: 2, text: 'SECRET_CODE_B' }, diff: '- a' });
  assert.deepEqual(v, answer);
  const { args, opts } = calls[0];
  for (const flag of ['-p', '--strict-mcp-config', '--no-session-persistence']) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.equal(args[args.indexOf('--setting-sources') + 1], '');
  assert.equal(args[args.indexOf('--output-format') + 1], 'json');
  assert.ok(!args.join(' ').includes('SECRET_CODE'), 'code is not in argv');
  assert.match(calls[0].stdin, /SECRET_CODE_A/);
  assert.match(calls[0].stdin, /by file name \(x\.js, y\.js\)/);
  assert.notEqual(opts.cwd, process.cwd());
  await assert.rejects(access(opts.cwd), 'temp cwd removed');
  assert.equal(judge.costUsd, 0.001);

  const err = createClaudeCliJudge({ spawn: fakeSpawn((child) => { child.stdout.emit('data', JSON.stringify({ is_error: true, result: 'limit' })); child.emit('close', 0); }).spawn });
  assert.equal((await err.judge({ a: { text: '' }, b: { text: '' }, diff: '' })).verdict, 'error');
});

test('claude-cli judge kills the process on timeout and still removes the temp cwd', async () => {
  const { spawn, calls } = fakeSpawn(() => {});
  const judge = createClaudeCliJudge({ spawn, timeoutMs: 20 });
  const v = await judge.judge({ a: { text: '' }, b: { text: '' }, diff: '' });
  assert.equal(v.verdict, 'error');
  assert.match(v.error, /timeout/);
  assert.equal(calls[0].killed, 'SIGKILL');
  await assert.rejects(access(calls[0].opts.cwd));
});

test('ollama judge uses the explicit native fetch even when the local fetch guard is installed', async () => {
  const seen = [];
  const native = async (url, init) => {
    seen.push([url, init.redirect]);
    return new Response(JSON.stringify({ message: { content: JSON.stringify({ verdict: 'noise', suspect: 'none', confidence: 0.4, reason: 'różne' }) } }));
  };
  const target = { fetch: native };
  const restore = installFetchGuard(LOCAL_ALLOWED_HOSTS, target);
  try {
    await assert.rejects(target.fetch('http://127.0.0.1:11434/api/chat'), /blocked/);
    const judge = createOllamaJudge({ model: 'qwen', fetchImpl: native });
    assert.equal((await judge.judge({ a: { text: '' }, b: { text: '' }, diff: '' })).verdict, 'noise');
    assert.deepEqual(seen, [['http://127.0.0.1:11434/api/chat', 'error']]);
  } finally {
    restore();
  }
  assert.throws(() => createOllamaJudge({ model: 'q', fetchImpl: native, baseUrl: 'http://example.com:11434' }), /127\.0\.0\.1/);
  assert.throws(() => createOllamaJudge({ fetchImpl: native }), /--judge-model/);
});

const sampleRow = (id, verdict, extra = {}) => ({ id, sim: 0.95, chunkA: { id: `a/${id}.js#1-5:x`, path: `a/${id}.js` }, chunkB: { id: `b/${id}.js#1-5:x`, path: `b/${id}.js` }, judge: { verdict }, ...extra });

test('score: precision, recall, gold+ and the decision rules in order', () => {
  const rows = [];
  const labels = {};
  for (let i = 0; i < 20; i += 1) {
    const modelPos = i < 8;
    const labelPos = i < 6 || i === 10;
    rows.push(sampleRow(`p${i}`, modelPos ? 'bug' : 'intentional'));
    labels[`p${i}`] = { label: labelPos ? 'helper' : 'noise' };
  }
  const s = score({ sample: rows }, { labels }, { chunkIds: ['a/p0.js#9-20:x'] });
  assert.equal(s.tp, 6);
  assert.equal(s.precision, 6 / 8);
  assert.equal(s.recall, 6 / 7);
  assert.equal(s.goldPlus, 6, 'p0 is in stage 1 (matched by path + name, not lines)');
  assert.equal(s.decision, 'GO');

  const fewPos = score({ sample: rows.map((r) => ({ ...r, judge: { verdict: 'noise' } })) }, { labels });
  assert.equal(fewPos.decision, 'NO-GO');
  assert.equal(fewPos.precision, null);

  const errors = rows.map((r, i) => (i < 3 ? { ...r, judge: { verdict: 'error' } } : r));
  assert.equal(score({ sample: errors }, { labels }).decision, 'NO-EVIDENCE');
  assert.equal(score({ sample: rows.slice(0, 19) }, { labels }).decision, 'NO-EVIDENCE');
  const noLabelPos = Object.fromEntries(Object.keys(labels).map((k) => [k, { label: 'noise' }]));
  assert.equal(score({ sample: rows }, { labels: noLabelPos }).decision, 'NO-GO');
  const missing = { ...labels };
  delete missing.p3;
  assert.equal(score({ sample: rows }, { labels: missing }).decision, 'NO-EVIDENCE');
});

test('report drift section survives </script> and U+2028 in model text and diffs', () => {
  const data = {
    meta: { name: 'x', complete: true, chunksEmbedded: 1, chunksExpected: 1, provider: 'fake', projection: 'pca', generatedAt: 'now' },
    chunks: [], exact: [], pairs: [], clusters: [], outliers: [], points: [],
    drift: { meta: { band: [0.9, 0.985] }, sample: [sampleRow('z', 'bug', { judge: { verdict: 'bug', reason: '</script><b>x\u2028' }, diff: '- </script>\u2029' })] },
  };
  const html = renderHtml(data);
  assert.equal(html.match(/<\/script>/g).length, 2, 'only the two real closing tags');
  assert.ok(!html.includes('\u2028') && !html.includes('\u2029'));
  assert.ok(jsonForScript(data).includes('\\u003c/script>'));
  assert.match(html, /id="drift"/);
});

test('CLI --drift --judge fake writes drift.json, a blind labels template and the report section; --drift-from reuses the sample', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'repo-map-drift-cli-'));
  try {
    const root = path.join(dir, 'front');
    await mkdir(path.join(root, 'A'), { recursive: true });
    await mkdir(path.join(root, 'B'), { recursive: true });
    const fn = (name, extra) => `export function ${name}(items) {\n  const out = [];\n  for (const x of items) {\n    if (x.active) out.push(x.price);\n  }\n  ${extra}\n  return out;\n}\n`;
    // The fake embedding provider hashes tokens, so near-identical text gives high similarity.
    await writeFile(path.join(root, 'A/a.js'), fn('collect', 'out.sort();'));
    await writeFile(path.join(root, 'B/b.js'), fn('collect', 'out.sort(); out.reverse();'));
    const out = path.join(dir, 'out');
    const base = [CLI, '--name', 'fx', '--root', root, '--provider', 'fake', '--out', out, '--cache-dir', path.join(dir, 'cache'), '--drift', '--drift-band', '0.5,0.9999'];
    await exec(process.execPath, [...base, '--judge', 'fake']);
    const drift = JSON.parse(await readFile(path.join(out, 'drift.json'), 'utf8'));
    assert.ok(drift.sample.length >= 1);
    assert.ok(drift.sample[0].diff.includes('out.sort()'));
    assert.ok(drift.sample[0].judge.verdict);
    const template = await readFile(path.join(out, 'labels.template.json'), 'utf8');
    assert.ok(!/verdict|judge|confidence/.test(template), 'template is blind');
    assert.deepEqual(Object.keys(JSON.parse(template).labels).sort(), drift.sample.map((p) => p.id).sort());
    const html = await readFile(path.join(out, 'report.html'), 'utf8');
    assert.match(html, /Rozjechane kopie/);
    assert.ok(JSON.parse(await readFile(path.join(out, 'report.json'), 'utf8')).drift.sample.length >= 1);

    const ids = drift.sample.map((p) => p.id);
    await exec(process.execPath, [CLI, '--drift-from', path.join(out, 'drift.json'), '--judge', 'fake', '--cache-dir', path.join(dir, 'cache')]);
    const again = JSON.parse(await readFile(path.join(out, 'drift.json'), 'utf8'));
    assert.deepEqual(again.sample.map((p) => p.id), ids);
    assert.equal(again.meta.provider, 'fake');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI rejects bad drift flags with exit code 2', async () => {
  for (const args of [
    ['--drift', '--drift-band', '0.9'], ['--drift', '--drift-band', '0.99,0.9'], ['--drift', '--drift-band', '0.9,2'],
    ['--drift', '--drift-sample', '0'], ['--drift', '--judge', 'gpt'], ['--judge', 'fake'], ['--drift-from', 'x.json'],
  ]) {
    await assert.rejects(exec(process.execPath, [CLI, '--root', '.', '--provider', 'fake', ...args]), (err) => {
      assert.equal(err.code, 2, args.join(' '));
      assert.match(err.stderr, /must be/);
      return true;
    });
  }
});

test('buildDrift: rename-only pairs are counted apart and never sampled', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'repo-map-drift-b-'));
  try {
    const root = path.join(dir, 'lib');
    await mkdir(root);
    const sources = {
      'a.js': 'export function one(items) {\n  return items.map((x) => x.a);\n  // 3\n  // 4\n}\n',
      'b.js': 'export function two(rows) {\n  return rows.map((r) => r.a);\n  // 3\n  // 4\n}\n',
      'c.js': 'export function three(rows) {\n  rows.check();\n  return rows.map((r) => r.a);\n  // 4\n}\n',
    };
    const chunks = [];
    for (const [f, src] of Object.entries(sources)) {
      await writeFile(path.join(root, f), src);
      chunks.push(...chunkSource(src, { root, rootLabel: 'lib', relPath: f }).chunks);
    }
    const scan = scanOf([[[1, 0.95], [2, 0.94]], [[2, 0.93]], []]);
    const d = await buildDrift(chunks, scan, { sample: 10 });
    assert.equal(d.stats.candidates, 3);
    assert.equal(d.stats.renameOnly, 1);
    assert.equal(d.sample.length, 2);
    assert.ok(d.sample.every((p) => p.kind === 'drift' && p.diff && p.chunkA.hash));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pairId differs for two pairs whose partners are identical copies (same hash, other file)', () => {
  const x = mk(0);
  const copy1 = mk(1, { hash: 'same', path: 'r/a.js' });
  const copy2 = mk(2, { hash: 'same', path: 'r/b.js' });
  assert.notEqual(pairId(x, copy1), pairId(x, copy2));
  assert.equal(pairId(x, copy1), pairId(x, { ...copy1 }));
});
