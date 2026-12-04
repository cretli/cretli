/**
 * Server audit rules (stage 5a) on fixture pairs from
 * `tests/fixtures/server-snapshots/`: `base.json` is a clean host and every
 * `cases/*.json` applies small edits to it for the previous and current
 * snapshot, then lists the rules that must and must not fire.
 *
 * Case format: `{ previous: ops | null, current: ops, history?: [{ at, ops }],
 * collectorHistory?, expectedAccess?: { baselineFrom: 'previous', acknowledged },
 * context?, fires?, notFires?, exact?, severity?, details? }`. `previous: null`
 * is the baseline (first snapshot). Ops: `set`, `push`, `remove` on a dotted
 * path whose segments may be `name[index]` or `name[prop=value]`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { snapshotValidator } from '../lib/servers/collector.js';
import { buildExpectedAccess, grantsFromSnapshot } from '../lib/servers/access-grants.js';
import { RULES, evaluateRules } from '../lib/servers/rules.js';

const fixturesDir = new URL('./fixtures/server-snapshots/', import.meta.url).pathname;
const base = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'base.json'), 'utf8'));
const inventory = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'inventory.json'), 'utf8')).keys;
const PREVIOUS_AT = '2026-11-19T00:00:00.000Z';
const CURRENT_AT = '2026-11-20T00:00:00.000Z';
const validate = snapshotValidator();

/** @param {string} p */
function segments(p) {
  return p.split('.').flatMap((part) => {
    const m = /^([^[]+)((?:\[[^\]]+\])*)$/.exec(part);
    if (!m) throw new Error(`bad path ${p}`);
    return [m[1], ...[...m[2].matchAll(/\[([^\]]+)\]/g)].map((x) => ({ sel: x[1] }))];
  });
}

/** @param {any} node @param {any} seg */
function step(node, seg) {
  if (typeof seg === 'string') return { key: seg };
  const { sel } = seg;
  if (/^\d+$/.test(sel)) return { key: Number(sel) };
  const [prop, value] = sel.split('=');
  const index = node.findIndex((/** @type {any} */ x) => String(x?.[prop]) === value);
  if (index < 0) throw new Error(`selector ${sel} not found`);
  return { key: index };
}

/** @param {any} doc @param {any[]} ops */
function applyOps(doc, ops) {
  const out = structuredClone(doc);
  for (const op of ops || []) {
    const segs = segments(op.path);
    let node = out;
    for (const seg of segs.slice(0, -1)) node = node[step(node, seg).key];
    const { key } = step(node, segs.at(-1));
    if (op.op === 'set') node[key] = structuredClone(op.value);
    else if (op.op === 'push') node[key].push(structuredClone(op.value));
    else if (op.op === 'remove') {
      if (Array.isArray(node)) node.splice(/** @type {number} */ (key), 1);
      else delete node[key];
    } else throw new Error(`unknown op ${op.op}`);
  }
  return out;
}

/** @param {string} name */
function loadCase(name) {
  const c = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'cases', `${name}.json`), 'utf8'));
  const previous = c.previous === null ? null : { at: PREVIOUS_AT, hostId: 'web', snapshot: applyOps(base, c.previous) };
  const current = { at: CURRENT_AT, hostId: 'web', snapshot: applyOps(base, c.current) };
  const snapshotHistory = (c.history || []).map((/** @type {any} */ h) => ({ at: h.at, snapshot: applyOps(base, h.ops) }));
  /** @type {any} */
  const context = { hostId: 'web', keyInventory: inventory, now: new Date(CURRENT_AT), snapshotHistory, ...(c.context || {}) };
  if (c.collectorHistory) context.collectorHistory = c.collectorHistory;
  if (c.expectedAccess) {
    context.expectedAccess = buildExpectedAccess({
      baseline: grantsFromSnapshot(c.expectedAccess.baselineFrom === 'previous' ? previous : current),
      acknowledged: c.expectedAccess.acknowledged,
    });
  }
  return { c, previous, current, snapshotHistory, context };
}

const caseNames = fs.readdirSync(path.join(fixturesDir, 'cases')).filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5)).sort();

test('rule fixtures: base snapshot and every case snapshot match the schema', () => {
  assert.ok(validate(base), JSON.stringify(validate.errors));
  for (const name of caseNames) {
    const { previous, current, snapshotHistory } = loadCase(name);
    for (const record of [previous, current, ...snapshotHistory].filter(Boolean)) {
      assert.ok(validate(record.snapshot), `${name}: ${JSON.stringify(validate.errors)}`);
    }
  }
});

for (const name of caseNames) {
  test(`rule case ${name}`, () => {
    const { c, previous, current, context } = loadCase(name);
    const findings = evaluateRules(previous, current, context);
    const fired = findings.map((f) => f.ruleId);
    for (const ruleId of c.fires || []) assert.ok(fired.includes(ruleId), `${name}: expected ${ruleId}, got ${fired.join(', ')}`);
    for (const ruleId of c.notFires || []) assert.ok(!fired.includes(ruleId), `${name}: ${ruleId} must not fire, got ${fired.join(', ')}`);
    if (c.exact) assert.deepEqual([...new Set(fired)].sort(), [...c.exact].sort(), `${name}: exact rule set`);
    for (const [ruleId, severity] of Object.entries(c.severity || {})) {
      assert.ok(findings.filter((f) => f.ruleId === ruleId).every((f) => f.severity === severity), `${name}: ${ruleId} severity ${severity}`);
    }
    for (const [ruleId, partial] of Object.entries(c.details || {})) {
      const finding = findings.find((f) => f.ruleId === ruleId);
      for (const [k, v] of Object.entries(/** @type {any} */ (partial))) assert.deepEqual(finding.details[k], v, `${name}: ${ruleId}.details.${k}`);
    }
    for (const f of findings) {
      assert.equal(f.hostId, 'web');
      assert.equal(f.state, 'open');
      assert.equal(f.episodeId, null);
      assert.match(f.id, /^sf_[0-9a-f]{24}$/);
    }
  });
}

test('every rule has a triggering and a non-triggering fixture case', () => {
  const triggering = new Set();
  const notTriggering = new Set();
  for (const name of caseNames) {
    const { c, previous, current, context } = loadCase(name);
    const fired = new Set(evaluateRules(previous, current, context).map((f) => f.ruleId));
    for (const ruleId of Object.keys(RULES)) (fired.has(ruleId) ? triggering : notTriggering).add(ruleId);
    void c;
  }
  for (const ruleId of Object.keys(RULES)) {
    assert.ok(triggering.has(ruleId), `${ruleId} has no triggering case`);
    assert.ok(notTriggering.has(ruleId), `${ruleId} has no non-triggering case`);
  }
});

test('finding keys: a changed detail is a different finding, the same detail the same id', () => {
  const a = loadCase('acknowledged-grant-from-dropped');
  const b = loadCase('acknowledged-grant-options-changed');
  const fa = evaluateRules(a.previous, a.current, a.context).find((f) => f.details.grant?.account === 'svc');
  const fb = evaluateRules(b.previous, b.current, b.context).find((f) => f.details.grant?.account === 'svc');
  assert.notEqual(fa.key, fb.key);
  assert.notEqual(fa.id, fb.id);
  const again = evaluateRules(a.previous, a.current, a.context).find((f) => f.details.grant?.account === 'svc');
  assert.equal(again.id, fa.id);
});

test('without expectedAccess the previous snapshot grants are expected; null current only runs collector rules', () => {
  const { previous, current } = loadCase('from-removed');
  const fired = evaluateRules(previous, current, { hostId: 'web', keyInventory: inventory }).map((f) => f.ruleId);
  assert.ok(fired.includes('grant-restriction-lost'));
  const onlyCollector = evaluateRules(previous, null, { hostId: 'web', collectorHistory: [{ result: 'host-key-changed' }] });
  assert.deepEqual(onlyCollector.map((f) => f.ruleId), ['host-key-changed']);
});

test('bare snapshots without timestamps: the previous snapshot still counts as seen', () => {
  assert.deepEqual(evaluateRules(base, base, { hostId: 'web', keyInventory: inventory }), []);
});

test('without a key inventory the unknown-key rule is skipped', () => {
  const { previous, current } = loadCase('attacker-key-nologin-unknown');
  const fired = evaluateRules(previous, current, { hostId: 'web' }).map((f) => f.ruleId);
  assert.ok(!fired.includes('grant-unknown-key'));
  assert.ok(fired.includes('grant-new'), 'still a new grant');
});
