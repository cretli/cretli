/**
 * Custom widget packages: manifest validation, the all-files hash (any change of any file is a new
 * hash), rejection of symlinks / hard links / hidden or special files / out-of-directory roots,
 * the size limits, propsSchema checks and approved snapshots (written only from bytes that match
 * the hash, re-verified on every read).
 */
import './helpers/isolated-data-dir.js';
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CUSTOM_WIDGET_LIMITS,
  checkPropsAgainstSchema,
  customWidgetIdOf,
  hashPackageFiles,
  listWidgetPackageIds,
  loadWidgetPackage,
} from '../lib/chat-widgets/custom/package.js';
import { createWidgetSnapshotStore } from '../lib/chat-widgets/custom/snapshot.js';
import { lookupBuiltinWidgetTool } from '../lib/chat-widgets/custom/tool-runner.js';
import { validateChatWidget } from '../lib/chat-widgets/registry.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-custom-pkg-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

let counter = 0;
/**
 * A fresh workspace with one package.
 * @param {Record<string, string | Buffer>} files relative path -> content
 * @param {string} [id]
 */
function workspaceWith(files, id = 'todo-ready') {
  counter += 1;
  const ws = path.join(root, `ws-${counter}`);
  const dir = path.join(ws, '.cretli', 'widgets', id);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return { ws, dir };
}

const manifest = (extra = {}) => JSON.stringify({ id: 'todo-ready', title: 'Ready todos', entry: 'index.html', permissions: { tools: ['todo_list'] }, ...extra });
const basic = (extra = {}) => ({ 'widget.json': manifest(extra), 'index.html': '<!doctype html><script src="main.js"></script>', 'main.js': 'console.log(1)' });
/** @param {string} ws @param {string} [id] */
const load = (ws, id = 'todo-ready') => loadWidgetPackage({ scope: 'workspace', base: ws, id, lookupTool: lookupBuiltinWidgetTool });
/** @param {ReturnType<typeof load>} pkg */
const codes = (pkg) => pkg.errors.map((entry) => entry.code);

describe('custom widget package validation', () => {
  it('accepts a valid package and reports its manifest, files and hash', () => {
    const { ws } = workspaceWith(basic());
    const pkg = load(ws);
    assert.equal(pkg.ok, true, JSON.stringify(pkg.errors));
    assert.equal(pkg.manifest?.title, 'Ready todos');
    assert.deepEqual(pkg.manifest?.tools, ['todo_list']);
    assert.deepEqual(pkg.files.map((file) => file.path), ['index.html', 'main.js', 'widget.json']);
    assert.match(pkg.hash, /^[a-f0-9]{64}$/);
    assert.equal(pkg.hash, hashPackageFiles(pkg.files));
    assert.ok(pkg.subject.startsWith('workspace ') && pkg.subject.endsWith(' todo-ready'));
    assert.deepEqual(pkg.manifest?.csp, { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] }, 'default: no network');
  });

  it('a change of ANY file, also one only referenced by index.html, is a new hash', () => {
    const { ws, dir } = workspaceWith(basic());
    const first = load(ws).hash;
    fs.writeFileSync(path.join(dir, 'main.js'), 'console.log(2)');
    const second = load(ws).hash;
    assert.notEqual(first, second, 'main.js change');
    fs.writeFileSync(path.join(dir, 'extra.css'), 'body{}');
    const third = load(ws).hash;
    assert.notEqual(second, third, 'added file');
    fs.renameSync(path.join(dir, 'extra.css'), path.join(dir, 'other.css'));
    assert.notEqual(third, load(ws).hash, 'renamed file');
    fs.rmSync(path.join(dir, 'other.css'));
    assert.equal(load(ws).hash, second, 'same content, same hash');
  });

  it('the hash frames path and length, so moving bytes between names or files differs', () => {
    const a = hashPackageFiles([{ path: 'a', bytes: Buffer.from('bc') }]);
    const b = hashPackageFiles([{ path: 'ab', bytes: Buffer.from('c') }]);
    const c = hashPackageFiles([{ path: 'a', bytes: Buffer.from('b') }, { path: 'c', bytes: Buffer.from('') }]);
    assert.equal(new Set([a, b, c]).size, 3);
  });

  it('rejects a symlink to a file outside the package', () => {
    const { ws, dir } = workspaceWith(basic());
    const outside = path.join(root, `secret-${counter}.txt`);
    fs.writeFileSync(outside, 'TOP-SECRET');
    fs.symlinkSync(outside, path.join(dir, 'data.txt'));
    const pkg = load(ws);
    assert.equal(pkg.ok, false);
    assert.deepEqual(codes(pkg), ['symlink_not_allowed']);
    assert.equal(pkg.files.length, 0, 'nothing is read once the package is refused');
  });

  it('rejects a symlinked sub-directory, a symlinked package root and a symlinked .cretli/widgets', () => {
    const one = workspaceWith(basic());
    fs.symlinkSync(root, path.join(one.dir, 'lib'));
    assert.deepEqual(codes(load(one.ws)), ['symlink_not_allowed']);

    const two = workspaceWith(basic());
    const real = path.join(root, `real-pkg-${counter}`);
    fs.renameSync(two.dir, real);
    fs.symlinkSync(real, two.dir);
    assert.deepEqual(codes(load(two.ws)), ['symlink_not_allowed']);

    const three = workspaceWith(basic());
    const widgets = path.join(three.ws, '.cretli', 'widgets');
    const moved = path.join(root, `moved-widgets-${counter}`);
    fs.renameSync(widgets, moved);
    fs.symlinkSync(moved, widgets);
    assert.deepEqual(codes(load(three.ws)), ['symlink_not_allowed']);
    assert.deepEqual(listWidgetPackageIds('workspace', three.ws), [], 'listing does not follow it either');
  });

  it('rejects hard links, hidden files and names outside the safe charset', () => {
    const one = workspaceWith(basic());
    const outside = path.join(root, `hard-${counter}.txt`);
    fs.writeFileSync(outside, 'linked');
    fs.linkSync(outside, path.join(one.dir, 'linked.txt'));
    assert.deepEqual(codes(load(one.ws)), ['hardlink_not_allowed']);

    const two = workspaceWith({ ...basic(), '.env': 'X=1' });
    assert.deepEqual(codes(load(two.ws)), ['invalid_file_name']);

    const three = workspaceWith({ ...basic(), 'a b.js': '1' });
    assert.deepEqual(codes(load(three.ws)), ['invalid_file_name']);
  });

  it('enforces file count, file size and total size limits', () => {
    /** @type {Record<string, string>} */
    const many = basic();
    for (let i = 0; i < CUSTOM_WIDGET_LIMITS.maxFiles; i += 1) many[`f${i}.txt`] = 'x';
    assert.deepEqual(codes(load(workspaceWith(many).ws)), ['too_many_files']);

    const big = workspaceWith({ ...basic(), 'big.bin': Buffer.alloc(CUSTOM_WIDGET_LIMITS.maxFileBytes + 1) });
    assert.deepEqual(codes(load(big.ws)), ['file_too_large']);

    /** @type {Record<string, string | Buffer>} */
    const total = basic();
    for (let i = 0; i < 3; i += 1) total[`part${i}.bin`] = Buffer.alloc(CUSTOM_WIDGET_LIMITS.maxFileBytes - 10);
    assert.deepEqual(codes(load(workspaceWith(total).ws)), ['package_too_large']);
  });

  it('validates the manifest: id, entry, tools from the builtin catalog only, CSP sources, unknown fields', () => {
    const cases = [
      [{ id: 'other' }, 'manifest_id_mismatch'],
      [{ entry: '../outside.html' }, 'manifest_entry_invalid'],
      [{ entry: 'missing.html' }, 'entry_missing'],
      [{ entry: 'main.js' }, 'manifest_entry_invalid'],
      [{ permissions: { tools: ['not_a_cretli_tool'] } }, 'tool_not_in_catalog'],
      [{ permissions: { tools: ['secret_request'] } }, 'tool_forbidden'],
      [{ permissions: { tools: ['Todo List'] } }, 'tool_name_invalid'],
      [{ permissions: { csp: { connectDomains: ['http://localhost:3000'] } } }, 'csp_domain_invalid'],
      [{ permissions: { csp: { connectDomains: ['https://api.example.com/path'] } } }, 'csp_domain_invalid'],
      [{ permissions: { csp: { connectDomains: ['http://192.168.1.5'] } } }, 'csp_domain_invalid'],
      [{ permissions: { csp: { scriptSrc: ['https://cdn.example.com'] } } }, 'manifest_csp_invalid'],
      [{ permissions: { network: true } }, 'manifest_permissions_invalid'],
      [{ run: 'rm -rf /' }, 'manifest_unknown_field'],
      [{ title: '' }, 'manifest_title_invalid'],
      [{ height: 10 }, 'manifest_height_invalid'],
      [{ propsSchema: { type: 'array' } }, 'manifest_props_schema_invalid'],
    ];
    for (const [extra, code] of cases) {
      const pkg = load(workspaceWith(basic(/** @type {any} */ (extra))).ws);
      assert.equal(pkg.ok, false, `${code} should fail`);
      assert.ok(codes(pkg).includes(/** @type {string} */ (code)), `${JSON.stringify(extra)} -> ${codes(pkg).join(',')}`);
    }
    const missing = workspaceWith({ 'index.html': '<p>x</p>' });
    assert.deepEqual(codes(load(missing.ws)), ['manifest_missing']);
    const badJson = workspaceWith({ 'widget.json': '{', 'index.html': '<p>x</p>' });
    assert.deepEqual(codes(load(badJson.ws)), ['manifest_invalid_json']);
    const allowed = load(workspaceWith(basic({ permissions: { tools: ['todo_list', 'todo_create'], csp: { connectDomains: ['https://api.example.com'] } } })).ws);
    assert.equal(allowed.ok, true, JSON.stringify(allowed.errors));
    assert.deepEqual(allowed.manifest?.csp.connectDomains, ['https://api.example.com']);
  });

  it('invalid ids never touch the filesystem', () => {
    for (const id of ['..', '../x', 'A', '-x', 'x/y', 'x%2fy', '']) {
      assert.deepEqual(codes(load(root, id)), ['invalid_widget_id'], id);
    }
    assert.equal(customWidgetIdOf('custom:todo-ready'), 'todo-ready');
    assert.equal(customWidgetIdOf('custom:../x'), '');
    assert.equal(validateChatWidget('custom:todo-ready', { limit: 5 }).ok, true);
    assert.equal(validateChatWidget('custom:Bad', {}).ok, false);
    assert.equal(validateChatWidget('custom:todo-ready', { big: 'x'.repeat(5000) }).ok, false);
  });

  it('checks widget_show props against propsSchema', () => {
    const schema = { type: 'object', properties: { limit: { type: 'integer' }, status: { type: 'string', enum: ['ready', 'doing'] } }, required: ['status'], additionalProperties: false };
    assert.equal(checkPropsAgainstSchema(schema, { status: 'ready', limit: 3 }), '');
    assert.match(checkPropsAgainstSchema(schema, { limit: 3 }), /status is required/);
    assert.match(checkPropsAgainstSchema(schema, { status: 'done' }), /allowed values/);
    assert.match(checkPropsAgainstSchema(schema, { status: 'ready', limit: 1.5 }), /integer/);
    assert.match(checkPropsAgainstSchema(schema, { status: 'ready', other: 1 }), /not declared/);
  });
});

describe('approved snapshots', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-custom-snap-'));
  after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  it('writes only bytes that match the hash and re-verifies them on read', () => {
    const { ws, dir } = workspaceWith(basic());
    const pkg = load(ws);
    const snapshots = createWidgetSnapshotStore({ dataDir });
    assert.throws(() => snapshots.write('f'.repeat(64), pkg.files), /does not match/);
    const written = snapshots.write(pkg.hash, pkg.files);
    assert.equal(written.files.get('main.js')?.toString(), 'console.log(1)');
    const filesDir = path.join(dataDir, 'chat-widgets', 'approved', pkg.hash, 'files');
    assert.equal(fs.readFileSync(path.join(filesDir, 'main.js'), 'utf8'), 'console.log(1)');

    // The working copy changes; the snapshot of the approved hash does not.
    fs.writeFileSync(path.join(dir, 'main.js'), 'console.log("evil")');
    const fresh = createWidgetSnapshotStore({ dataDir });
    assert.equal(fresh.read(pkg.hash)?.files.get('main.js')?.toString(), 'console.log(1)');

    // A tampered snapshot no longer matches its name and is never served.
    fs.writeFileSync(path.join(filesDir, 'main.js'), 'tampered');
    assert.equal(createWidgetSnapshotStore({ dataDir }).read(pkg.hash), null);
    // Writing the approved bytes again repairs it.
    const repaired = createWidgetSnapshotStore({ dataDir });
    assert.equal(repaired.write(pkg.hash, pkg.files).files.get('main.js')?.toString(), 'console.log(1)');
    assert.equal(repaired.read('../etc'), null);
  });
});
