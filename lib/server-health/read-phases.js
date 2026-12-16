// The isolated benchmark enables this sink only during the load window.
// Callers use fixed labels so neither request data nor identifiers are retained.
let totals;
export function startReadMetrics() {
  totals = Object.create(null);
  return totals;
}

export function recordRead(name, value) {
  if (!totals || !Number.isFinite(value)) return;
  const row = totals[name] ??= { count: 0, sum: 0, max: 0 };
  row.count++;
  row.sum += value;
  row.max = Math.max(row.max, value);
}

export function readTimer(prefix) {
  if (!totals) return null;
  let start = performance.now();
  return (stage) => {
    const end = performance.now();
    recordRead(prefix + stage, end - start);
    start = end;
  };
}

export function observeJson(res, prefix) {
  if (!totals) return;
  const json = res.json;
  const send = res.send;
  let start;
  res.json = function (body) {
    start = performance.now();
    return json.call(this, body);
  };
  res.send = function (body) {
    recordRead(prefix + 'json', performance.now() - start);
    if (typeof body === 'string') recordRead(prefix + 'bytes', Buffer.byteLength(body));
    return send.call(this, body);
  };
}
