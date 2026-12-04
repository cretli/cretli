#!/usr/bin/env node
// Repo map stage 2: score model verdicts against blind labels (GO / NO-GO rule, plan 260faddb §9).
// node scripts/repo-map/drift-score.mjs --drift <drift.json> --labels <labels.json> [--stage1 <stage1-top20.json>]
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCORE_RULES = Object.freeze({
  minSample: 20,
  maxBadShare: 0.1,
  goGold: 5,
  goPrecision: 0.6,
  goRecall: 0.5,
  noGoGold: 3,
  noGoPrecision: 0.4,
});

const POSITIVE = new Set(['bug', 'helper']);
/** `<path>#<start>-<end>:<name>` -> `<path>:<name>` (stable when lines shift). */
export const chunkKey = (ref) => {
  const id = typeof ref === 'string' ? ref : ref.id;
  const m = /^(.*)#\d+-\d+:(.*)$/.exec(id);
  return m ? `${m[1]}:${m[2]}` : id;
};

/**
 * @param drift   drift.json ({ sample: [{ id, chunkA, chunkB, skip?, judge?: { verdict } }] })
 * @param labels  { labels: { [pairId]: { label: 'bug'|'helper'|'intentional'|'noise', note? } } }
 * @param stage1  { chunkIds: string[] } — fragments of the stage-1 top 20 (excluded from gold+)
 */
export function score(drift, labels, stage1 = { chunkIds: [] }, rules = SCORE_RULES) {
  const stage1Keys = new Set((stage1.chunkIds ?? []).map(chunkKey));
  const rows = [];
  let bad = 0;
  for (const p of drift.sample ?? []) {
    const label = labels.labels?.[p.id]?.label ?? null;
    const verdict = p.skip ? 'skip' : (p.judge?.verdict ?? 'missing');
    if (p.skip || verdict === 'error' || verdict === 'missing') bad += 1;
    const modelPos = POSITIVE.has(verdict);
    const labelPos = POSITIVE.has(label);
    const inStage1 = stage1Keys.has(chunkKey(p.chunkA)) || stage1Keys.has(chunkKey(p.chunkB));
    rows.push({ id: p.id, sim: p.sim, a: p.chunkA?.path, b: p.chunkB?.path, verdict, label, modelPos, labelPos, inStage1, unlabeled: !label });
  }
  const n = rows.length;
  const labelled = rows.filter((r) => !r.unlabeled && r.verdict !== 'skip');
  const tp = labelled.filter((r) => r.modelPos && r.labelPos).length;
  const modelPos = labelled.filter((r) => r.modelPos).length;
  const labelPos = labelled.filter((r) => r.labelPos).length;
  const goldPlus = labelled.filter((r) => r.labelPos && !r.inStage1).length;
  const precision = modelPos ? tp / modelPos : null;
  const recall = labelPos ? tp / labelPos : null;
  const unlabeled = rows.filter((r) => r.unlabeled && r.verdict !== 'skip').length;
  const usable = rows.filter((r) => r.verdict !== 'skip').length;

  let decision;
  let why;
  // Rule order (plan 260faddb §9): no evidence -> undefined denominators -> GO -> NO-GO -> conditional.
  if (usable < rules.minSample) {
    decision = 'NO-EVIDENCE';
    why = `próbka bez pominiętych ${usable} < ${rules.minSample}`;
  } else if (bad / n > rules.maxBadShare) {
    decision = 'NO-EVIDENCE';
    why = `error+skip ${bad}/${n} > ${rules.maxBadShare * 100}%`;
  } else if (unlabeled) {
    decision = 'NO-EVIDENCE';
    why = `${unlabeled} par bez etykiety`;
  } else if (precision === null) {
    decision = 'NO-GO';
    why = 'model nie wskazał żadnej pary (precision niezdefiniowana)';
  } else if (recall === null) {
    decision = 'NO-GO';
    why = 'brak pozytywnych etykiet';
  } else if (goldPlus >= rules.goGold && precision >= rules.goPrecision && recall >= rules.goRecall) {
    decision = 'GO';
    why = `gold+ ${goldPlus} ≥ ${rules.goGold}, precision ${precision.toFixed(2)}, recall ${recall.toFixed(2)}`;
  } else if (goldPlus < rules.noGoGold || precision < rules.noGoPrecision) {
    decision = 'NO-GO';
    why = `gold+ ${goldPlus}, precision ${precision.toFixed(2)}`;
  } else {
    decision = 'CONDITIONAL';
    why = `gold+ ${goldPlus}, precision ${precision.toFixed(2)}, recall ${recall.toFixed(2)}`;
  }
  return { n, usable, bad, tp, modelPos, labelPos, goldPlus, precision, recall, decision, why, rows };
}

export function formatScore(s) {
  const pct = (x) => (x === null ? '—' : `${Math.round(x * 100)}%`);
  const lines = [
    '| # | sim | A | B | model | etykieta | etap 1 |',
    '|---|---|---|---|---|---|---|',
    ...s.rows.map((r, i) => `| ${i + 1} | ${r.sim ?? ''} | ${r.a ?? ''} | ${r.b ?? ''} | ${r.verdict} | ${r.label ?? '?'} | ${r.inStage1 ? 'tak' : ''} |`),
    '',
    `n=${s.n} error+skip=${s.bad} model+=${s.modelPos} etykieta+=${s.labelPos} TP=${s.tp} gold+=${s.goldPlus}`,
    `precision=${pct(s.precision)} recall=${pct(s.recall)}`,
    `Decyzja: ${s.decision} (${s.why})`,
  ];
  return lines.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const get = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const driftPath = get('--drift');
  const labelsPath = get('--labels');
  if (!driftPath || !labelsPath) {
    console.error('Usage: node scripts/repo-map/drift-score.mjs --drift <drift.json> --labels <labels.json> [--stage1 <stage1-top20.json>]');
    process.exit(2);
  }
  const read = async (p) => JSON.parse(await readFile(p, 'utf8'));
  const stage1Path = get('--stage1');
  const s = score(await read(driftPath), await read(labelsPath), stage1Path ? await read(stage1Path) : undefined);
  console.log(formatScore(s));
}
