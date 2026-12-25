export function apiKeyCycle(today, rows, day, budget) {
  const [year, month] = today.split('-').map(Number);
  function anniversary(index) {
    const last = new Date(Date.UTC(year, index + 1, 0)).getUTCDate();
    return new Date(Date.UTC(year, index, Math.min(last, day))).toISOString().slice(0, 10);
  }
  const start = anniversary(month - 1) <= today ? anniversary(month - 1) : anniversary(month - 2);
  const groups = new Map();
  let micros = 0;
  let missing = 0;
  for (const row of rows) {
    if (row.day < start || row.day > today) continue;
    const id = JSON.stringify([row.keyTag, row.model, row.feature]);
    const group = groups.get(id) || { ...row, micros: 0, tokens: 0, missing: 0 };
    group.micros += row.micros;
    group.tokens += row.tokens;
    group.missing += row.missing;
    groups.set(id, group);
    micros += row.micros;
    missing += row.missing;
  }
  const keys = new Map();
  for (const row of groups.values()) {
    const key = keys.get(row.keyTag) || { tag: row.keyTag, micros: 0, rows: [] };
    key.micros += row.micros;
    key.rows.push(row);
    keys.set(row.keyTag, key);
  }
  const percent = budget > 0 ? Math.floor(micros * 100 / Math.round(budget * 1e6)) : null;
  return { start, micros, missing, percent, keys: [...keys.values()].sort((a, b) => b.micros - a.micros) };
}
