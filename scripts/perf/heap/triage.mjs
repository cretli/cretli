#!/usr/bin/env node
// Render the "Event-loop stall" triage table of docs/perf/2026-12-heap-diagnosis.md (manual use).
//
//   node scripts/perf/heap/triage.mjs <evidence.jsonl>... > table.md
//
// Each input line is one open stall todo with the numbers its watchdog body records (see the
// report for how the evidence was collected with the Cretli MCP todo_list/todo_show tools):
// { id, status, title, stallMs, gcPct, topLibFn, topLibLoc, topLibPct, topOverallFn, topOverallPct, ... }.
// Output: a markdown table (one row per todo) plus a verdict count. Reads only the given files.
import fs from 'node:fs';
import { classifyStall } from './lib.mjs';

const VERDICT_TEXT = {
  gc: 'objaw GC/heapu',
  app: 'osobna przyczyna (CPU w kodzie)',
  native: 'osobna przyczyna (natywne I/O / serializacja)',
  diffuse: 'objaw (brak dominującej ramki)',
  'no-data': 'brak danych',
};

/** @param {string[]} files */
export function renderTriage(files) {
  const rows = [];
  for (const file of files) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      rows.push(JSON.parse(line));
    }
  }
  const seen = new Set();
  const unique = rows.filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)));
  unique.sort((a, b) => String(a.title).localeCompare(String(b.title)) || String(a.id).localeCompare(String(b.id)));
  const counts = {};
  const cell = (v) => (v === null || v === undefined || v === '' ? '–' : String(v).replace(/\|/g, '\\|'));
  const out = ['| # | Todo | Status | Funkcja (plik) | Stall [ms] | Top ramka lib [%] | GC [%] | Werdykt | Uzasadnienie |', '|---:|---|---|---|---:|---:|---:|---|---|'];
  unique.forEach((r, i) => {
    const { verdict, reason } = classifyStall(r);
    counts[verdict] = (counts[verdict] || 0) + 1;
    const fn = String(r.title || '').replace(/^Event-loop stall:\s*/, '');
    const top = r.topLibFn ? `${r.topLibFn} ${cell(r.topLibPct)}` : '–';
    out.push(`| ${i + 1} | \`${String(r.id).slice(0, 8)}\` | ${cell(r.status)} | ${cell(fn)} | ${cell(r.stallMs)} | ${cell(top)} | ${cell(r.gcPct)} | ${VERDICT_TEXT[verdict]} | ${cell(reason)} |`);
  });
  const summary = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${VERDICT_TEXT[k]}: ${n}`).join(', ');
  return { rows: unique.length, counts, markdown: `${out.join('\n')}\n\nRazem ${unique.length} wierszy — ${summary}.\n` };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const files = process.argv.slice(2);
  if (!files.length) { console.error('Usage: node scripts/perf/heap/triage.mjs <evidence.jsonl>...'); process.exit(2); }
  process.stdout.write(renderTriage(files).markdown);
}
