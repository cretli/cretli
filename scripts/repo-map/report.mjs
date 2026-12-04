// Repo map experiment, stage 5: report.json + one static report.html (no server, no external assets).
// Chunk text is embedded only for chunks referenced by pairs, clusters or outliers.

export function buildReportData({ chunks, analysis, points, meta }) {
  const referenced = new Set();
  const exact = analysis.exact ?? [];
  for (const g of exact) g.members.slice(0, 4).forEach((i) => referenced.add(i));
  for (const p of analysis.pairs) referenced.add(p.a).add(p.b);
  for (const c of analysis.clusters) c.members.forEach((i) => referenced.add(i));
  for (const o of analysis.outliers) {
    referenced.add(o.i);
    if (o.nearest >= 0) referenced.add(o.nearest);
  }
  return {
    meta,
    chunks: chunks.map((c, i) => ({
      id: c.id,
      root: c.root,
      path: c.path,
      module: c.module,
      kind: c.kind,
      name: c.name,
      startLine: c.startLine,
      endLine: c.endLine,
      ...(referenced.has(i) ? { text: c.text } : {}),
    })),
    exact,
    pairs: analysis.pairs,
    clusters: analysis.clusters,
    outliers: analysis.outliers,
    points: points.map(([x, y]) => [Math.round(x * 1e4) / 1e4, Math.round(y * 1e4) / 1e4]),
  };
}

/** JSON safe to place inside <script>: no `<`, U+2028 or U+2029 survive literally. */
export function jsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

const CLIENT = String.raw`
const data = JSON.parse(document.getElementById('repo-map-data').textContent);
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const loc = (c) => c.path + ':' + c.startLine;
const modules = [...new Set(data.chunks.map((c) => c.module))].sort();
const hue = new Map(modules.map((m, i) => [m, Math.round((i * 137.508) % 360)]));
const m = data.meta;
$('#meta').textContent = (m.complete ? 'Pełny przebieg' : 'NIEPEŁNY przebieg') + ' · ' + m.chunksEmbedded + '/' + m.chunksExpected
  + ' fragmentów · ' + m.provider + ' · ' + m.projection + ' · ' + m.generatedAt;
const canvas = $('#map');
const ctx = canvas.getContext('2d');
const pts = data.points;
const xs = pts.map((p) => p[0]); const ys = pts.map((p) => p[1]);
const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
let screen = [];
let highlight = new Set();
function draw() {
  const w = canvas.clientWidth; const h = canvas.clientHeight; const r = devicePixelRatio || 1;
  canvas.width = w * r; canvas.height = h * r; ctx.setTransform(r, 0, 0, r, 0, 0);
  ctx.clearRect(0, 0, w, h);
  screen = pts.map(([x, y]) => [12 + ((x - minX) / ((maxX - minX) || 1)) * (w - 24), 12 + ((y - minY) / ((maxY - minY) || 1)) * (h - 24)]);
  screen.forEach(([x, y], i) => {
    const on = highlight.has(i);
    ctx.fillStyle = on ? '#e11' : 'hsla(' + hue.get(data.chunks[i].module) + ',65%,50%,' + (highlight.size ? 0.15 : 0.6) + ')';
    ctx.beginPath(); ctx.arc(x, y, on ? 4 : 2, 0, 7); ctx.fill();
  });
}
const tip = $('#tip');
canvas.addEventListener('mousemove', (e) => {
  const b = canvas.getBoundingClientRect(); const mx = e.clientX - b.left; const my = e.clientY - b.top;
  let best = -1; let bd = 64;
  screen.forEach(([x, y], i) => { const dd = (x - mx) ** 2 + (y - my) ** 2; if (dd < bd) { bd = dd; best = i; } });
  if (best < 0) { tip.hidden = true; return; }
  const c = data.chunks[best];
  tip.hidden = false; tip.style.left = (e.clientX + 12) + 'px'; tip.style.top = (e.clientY + 12) + 'px';
  tip.textContent = loc(c) + ' · ' + c.kind + ' ' + c.name;
});
canvas.addEventListener('mouseleave', () => { tip.hidden = true; });
function show(indices, title) {
  highlight = new Set(indices); draw();
  $('#detail').innerHTML = '<h3>' + esc(title) + '</h3><div class="cols">' + indices.slice(0, 4).map((i) => {
    const c = data.chunks[i];
    return '<div><b>' + esc(loc(c)) + '</b> <small>' + esc(c.kind + ' ' + c.name) + '</small><pre>' + esc(c.text ?? '(brak tekstu)') + '</pre></div>';
  }).join('') + '</div>';
}
function list(sel, items, label, indices) {
  const el = $(sel);
  el.innerHTML = items.length ? '' : '<li>brak</li>';
  items.forEach((item, n) => {
    const li = document.createElement('li');
    li.innerHTML = label(item, n);
    li.addEventListener('click', () => show(indices(item), li.textContent));
    el.appendChild(li);
  });
}
const c = (i) => data.chunks[i];
list('#exact', data.exact, (g) => '<b>' + g.members.length + '×</b> ' + (c(g.members[0]).endLine - c(g.members[0]).startLine + 1) + ' linii · ' + g.files + ' plików · ' + esc(c(g.members[0]).name) + ' (' + esc(loc(c(g.members[0]))) + ')', (g) => g.members);
list('#pairs', data.pairs, (p) => '<b>' + p.sim.toFixed(3) + '</b> ' + esc(loc(c(p.a))) + ' ↔ ' + esc(loc(c(p.b))), (p) => [p.a, p.b]);
list('#clusters', data.clusters, (k, n) => '#' + (n + 1) + ' · ' + k.members.length + ' fragm. · ' + k.files + ' plików · ' + k.modules + ' modułów · ' + esc(c(k.members[0]).name), (k) => k.members);
list('#outliers', data.outliers, (o) => '<b>+' + o.gap.toFixed(2) + '</b> ' + esc(loc(c(o.i))) + ' → ' + esc(o.nearest >= 0 ? loc(c(o.nearest)) : '?'), (o) => (o.nearest >= 0 ? [o.i, o.nearest] : [o.i]));
addEventListener('resize', draw);
draw();
renderDrift();

function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v; else if (k === 'text') node.textContent = v; else node.setAttribute(k, v);
  }
  for (const kid of kids) if (kid != null) node.append(kid);
  return node;
}
function driftMarkdown(p) {
  const j = p.judge ?? {};
  return ['Rozjechane kopie (repo-map): ' + (j.verdict ?? '?'),
    '- A: ' + p.chunkA.path + ':' + p.chunkA.startLine + '-' + p.chunkA.endLine + ' (' + p.chunkA.name + ')',
    '- B: ' + p.chunkB.path + ':' + p.chunkB.startLine + '-' + p.chunkB.endLine + ' (' + p.chunkB.name + ')',
    '- podobieństwo ' + p.sim + (j.suspect ? ', podejrzana strona: ' + j.suspect : ''),
    j.reason ? '- uzasadnienie modelu: ' + j.reason : '',
    '', '\x60\x60\x60diff', p.diff ?? '', '\x60\x60\x60'].filter((l) => l !== '').join('\n');
}
function renderDrift() {
  const box = $('#drift');
  if (!data.drift) { box.hidden = true; return; }
  const dm = data.drift.meta ?? {};
  const sample = data.drift.sample ?? [];
  const counts = {};
  for (const p of sample) { const v = p.skip ? 'skip' : (p.judge?.verdict ?? 'bez oceny'); counts[v] = (counts[v] ?? 0) + 1; }
  $('#drift-meta').textContent = 'pas ' + (dm.band ?? []).join('–') + ' · kandydaci ' + (dm.candidates ?? 0)
    + ' · tylko nazwy (bez modelu) ' + (dm.renameOnly ?? 0) + ' · rodziny ' + (dm.families ?? 0) + ' · próbka ' + sample.length
    + (dm.provider ? ' · ocena ' + dm.provider + ':' + dm.model : ' · bez oceny modelu');
  const filter = $('#drift-filter');
  const options = ['wszystkie', ...Object.keys(counts).sort()];
  for (const o of options) filter.append(el('option', { value: o, text: o + (counts[o] ? ' (' + counts[o] + ')' : '') }));
  const list = $('#drift-list');
  const order = { bug: 0, helper: 1, intentional: 2, noise: 3, error: 4, skip: 5 };
  const sorted = sample.slice().sort((x, y) => (order[x.skip ? 'skip' : x.judge?.verdict] ?? 9) - (order[y.skip ? 'skip' : y.judge?.verdict] ?? 9) || y.sim - x.sim);
  const draw = () => {
    list.replaceChildren();
    const f = filter.value;
    for (const p of sorted) {
      const v = p.skip ? 'skip' : (p.judge?.verdict ?? 'bez oceny');
      if (f !== 'wszystkie' && f !== v) continue;
      const j = p.judge ?? {};
      const copy = el('button', { type: 'button', text: 'Kopiuj jako zadanie' });
      copy.addEventListener('click', () => navigator.clipboard?.writeText(driftMarkdown(p)).then(() => { copy.textContent = 'Skopiowano'; }));
      list.append(el('article', { class: 'drift-card v-' + v },
        el('div', { class: 'drift-head' },
          el('b', { class: 'badge', text: v + (j.confidence != null ? ' ' + Math.round(j.confidence * 100) + '%' : '') }),
          el('span', { text: ' ' + p.sim.toFixed(3) + ' · rodzina ' + (p.familySize ?? 1) })),
        el('div', { text: 'A: ' + p.chunkA.path + ':' + p.chunkA.startLine + ' · ' + p.chunkA.name + (j.suspect === 'a' || j.suspect === 'both' ? '  ⚠' : '') }),
        el('div', { text: 'B: ' + p.chunkB.path + ':' + p.chunkB.startLine + ' · ' + p.chunkB.name + (j.suspect === 'b' || j.suspect === 'both' ? '  ⚠' : '') }),
        j.reason ? el('p', { text: j.reason }) : (j.error ? el('p', { text: 'błąd oceny: ' + j.error }) : null),
        p.skip ? el('p', { text: 'pominięto: ' + p.skip }) : el('details', {}, el('summary', { text: 'diff' }), el('pre', { text: p.diff ?? '' })),
        copy));
    }
    if (!list.children.length) list.append(el('p', { text: 'brak' }));
  };
  filter.addEventListener('change', draw);
  draw();
}
`;

export function renderHtml(data) {
  const title = `Mapa repozytorium — ${data.meta?.name ?? ''}`;
  return `<!doctype html>
<html lang="pl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title.replace(/[<&]/g, '')}</title>
<style>
body { font: 14px/1.4 system-ui, sans-serif; margin: 0; color: #222; background: #fafafa; }
header { padding: 10px 16px; background: #fff; border-bottom: 1px solid #ddd; }
main { display: grid; grid-template-columns: minmax(0, 3fr) minmax(320px, 2fr); gap: 12px; padding: 12px; }
#map { width: 100%; height: 70vh; background: #fff; border: 1px solid #ddd; border-radius: 6px; }
section { background: #fff; border: 1px solid #ddd; border-radius: 6px; padding: 8px 12px; margin-bottom: 12px; max-height: 30vh; overflow: auto; }
h2 { font-size: 15px; margin: 4px 0 8px; } h3 { font-size: 14px; }
ol { margin: 0; padding-left: 22px; } li { cursor: pointer; padding: 2px 0; font-variant-numeric: tabular-nums; } li:hover { color: #06c; }
#detail { grid-column: 1 / -1; } .cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 12px; }
pre { background: #f4f4f4; padding: 8px; overflow: auto; max-height: 420px; font-size: 12px; }
#tip { position: fixed; background: #222; color: #fff; padding: 4px 8px; border-radius: 4px; font-size: 12px; pointer-events: none; }
.drift { margin: 12px; max-height: none; } #drift-list { display: grid; gap: 8px; margin-top: 8px; }
.drift-card { border: 1px solid #ddd; border-radius: 6px; padding: 8px; overflow-wrap: anywhere; min-width: 0; } .drift-card pre { white-space: pre-wrap; } .drift-card p { margin: 4px 0; }
.badge { padding: 1px 6px; border-radius: 4px; background: #eee; } .v-bug .badge { background: #fdd; } .v-helper .badge { background: #def; }
.drift-card button { margin-top: 4px; }
@media (max-width: 800px) { main { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<header><strong>${title.replace(/[<&]/g, '')}</strong> <span id="meta"></span></header>
<section id="drift" class="drift"><h2>Rozjechane kopie</h2><p id="drift-meta"></p>
<label>Werdykt: <select id="drift-filter"></select></label><div id="drift-list"></div></section>
<main>
<div><canvas id="map"></canvas></div>
<div>
<section><h2>Identyczne kopie</h2><ol id="exact"></ol></section>
<section><h2>Pary podobne (nie identyczne)</h2><ol id="pairs"></ol></section>
<section><h2>Skupiska</h2><ol id="clusters"></ol></section>
<section><h2>Odstające od modułu</h2><ol id="outliers"></ol></section>
</div>
<div id="detail"></div>
</main>
<div id="tip" hidden></div>
<script type="application/json" id="repo-map-data">${jsonForScript(data)}</script>
<script>${CLIENT}</script>
</body>
</html>
`;
}
