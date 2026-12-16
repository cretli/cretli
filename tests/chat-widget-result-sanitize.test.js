/** Result sanitizer of widget tool calls: keys, depth, cycles, boundaries (review round 4). */
import './helpers/isolated-data-dir.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { sanitizeWidgetToolResult, MAX_DEPTH, MAX_NODES, REDACTED_DEEP, REDACTED_CYCLE, REDACTED_LARGE } from '../lib/chat-widgets/custom/result-sanitize.js';

const ws = '/srv/acme-ws/proj';
const home = os.homedir();
const run = (structuredContent) => sanitizeWidgetToolResult({ content: [], structuredContent }, { workspaceFolder: ws }).structuredContent;

describe('widget result sanitizer', () => {
  it('sanitizes object keys', () => {
    const out = run({ [`${ws}/a.txt`]: 1, [`${home}/x`]: 2 });
    assert.deepEqual(Object.keys(out).sort(), ['<workspace>/a.txt', '~/x'].sort());
  });
  it('fails closed beyond MAX_DEPTH instead of passing the subtree through', () => {
    let deep = { leaf: `${ws}/secret`, [`${ws}/k`]: 1 };
    for (let i = 0; i < MAX_DEPTH + 3; i += 1) deep = { n: deep };
    const json = JSON.stringify(run(deep));
    assert.ok(!json.includes(ws));
    assert.ok(json.includes(REDACTED_DEEP));
  });
  it('sanitizes paths nested in arrays and arrays beyond depth', () => {
    const out = run({ a: [[{ p: `${ws}/x` }]] });
    assert.equal(out.a[0][0].p, '<workspace>/x');
    let deep = [`${ws}/y`];
    for (let i = 0; i < MAX_DEPTH + 3; i += 1) deep = [deep];
    assert.ok(!JSON.stringify(run({ deep })).includes(ws));
  });
  it('keeps both keys when sanitized names collide', () => {
    const out = run({ [`${ws}`]: 'one', '<workspace>': 'two' });
    assert.equal(Object.keys(out).length, 2);
    assert.deepEqual(Object.values(out).sort(), ['one', 'two']);
  });
  it('never sets the prototype through a __proto__ key', () => {
    const src = JSON.parse('{"__proto__":{"polluted":1},"constructor":{"x":2}}');
    const out = run(src);
    assert.equal(Object.getPrototypeOf(out), Object.prototype);
    assert.equal(out.polluted, undefined);
    assert.ok(Object.prototype.hasOwnProperty.call(out, '__proto__'));
    assert.deepEqual(out.constructor, { x: 2 });
    assert.equal({}.polluted, undefined);
  });
  it('redacts cycles but keeps shared non-cyclic references', () => {
    const a = { p: `${ws}/c` }; a.self = a;
    const out = run({ a });
    assert.equal(out.a.self, REDACTED_CYCLE);
    assert.equal(out.a.p, '<workspace>/c');
    const shared = { p: `${ws}/s` };
    const ok = run({ x: shared, y: shared });
    assert.equal(ok.y.p, '<workspace>/s');
  });
  it('caps total work and redacts the rest', () => {
    const wide = Array.from({ length: MAX_NODES + 50 }, () => ({}));
    const out = run(wide);
    assert.ok(out.includes(REDACTED_LARGE));
  });
  it('counts primitive leaves against the work budget', () => {
    const wide = Array.from({ length: MAX_NODES + 50 }, () => 'x');
    const out = run(wide);
    assert.ok(out.includes(REDACTED_LARGE));
  });
  it('replaces only on path-component boundaries', () => {
    const out = run({ s: `${ws}/x ${ws}lication ${ws} "${ws}" ${ws}. /other${ws}` });
    assert.equal(out.s, '<workspace>/x ' + `${ws}lication <workspace> "<workspace>" <workspace>. /other${ws}`);
  });
});
