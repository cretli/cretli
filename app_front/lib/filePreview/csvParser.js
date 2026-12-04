/**
 * RFC 4180 CSV/TSV parser with delimiter auto-detection, sorting and filtering.
 * Handles quoted fields, escaped quotes, embedded newlines, BOMs and ragged
 * bank-statement preambles without external dependencies.
 */

export const CSV_DELIMITERS = Object.freeze([',', ';', '\t', '|']);

/**
 * Counts unquoted occurrences of a candidate delimiter on one line.
 *
 * @param {string} line
 * @param {string} delimiter
 * @returns {number}
 */
function countDelimiterOutsideQuotes(line, delimiter) {
  let count = 0;
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (!inQuotes && ch === delimiter) {
      count += 1;
    }
  }
  return count;
}

/**
 * Auto-detects the most likely field delimiter by scoring consistency and
 * frequency across the first non-empty lines.
 *
 * @param {string} text
 * @param {string} [ext]
 * @returns {string}
 */
export function detectCsvDelimiter(text, ext = '') {
  if (String(ext || '').toLowerCase() === 'tsv') return '\t';
  const raw = String(text || '').replace(/^\uFEFF/, '');
  const lines = raw.split(/\r\n|\n|\r/).filter((line) => line.trim().length > 0).slice(0, 30);
  if (lines.length === 0) return ',';

  let bestDelimiter = ',';
  let bestScore = -1;

  for (const delimiter of CSV_DELIMITERS) {
    const counts = lines.map((line) => countDelimiterOutsideQuotes(line, delimiter));
    const nonZero = counts.filter((c) => c > 0);
    if (nonZero.length === 0) continue;

    // Mode frequency among lines that contain this delimiter rewards consistent column counts
    // even when a bank statement starts with a few metadata lines.
    const freq = new Map();
    for (const c of nonZero) freq.set(c, (freq.get(c) || 0) + 1);
    let modeCount = 0;
    let modeCols = 0;
    for (const [cols, occurrences] of freq.entries()) {
      if (occurrences > modeCount || (occurrences === modeCount && cols > modeCols)) {
        modeCount = occurrences;
        modeCols = cols;
      }
    }
    const consistency = modeCount / nonZero.length;
    const coverage = nonZero.length / lines.length;
    const score = modeCount * Math.min(modeCols, 24) * (0.5 + consistency) * (0.4 + coverage);
    if (score > bestScore) {
      bestScore = score;
      bestDelimiter = delimiter;
    }
  }

  return bestDelimiter;
}

/**
 * Parses CSV/TSV text into a matrix of strings.
 *
 * @param {string} text
 * @param {{ delimiter?: string, ext?: string, maxRows?: number }} [options]
 * @returns {{
 *   delimiter: string,
 *   rows: string[][],
 *   columnCount: number,
 *   totalRows: number,
 *   truncated: boolean,
 *   suggestedHeaderRow: number,
 * }}
 */
export function parseCsv(text, { delimiter = 'auto', ext = '', maxRows = 5000 } = {}) {
  const source = String(text || '').replace(/^\uFEFF/, '');
  const resolvedDelimiter = !delimiter || delimiter === 'auto'
    ? detectCsvDelimiter(source, ext)
    : delimiter;

  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let truncated = false;
  let totalRows = 0;

  const pushRow = () => {
    row.push(field);
    field = '';
    totalRows += 1;
    if (rows.length < maxRows) {
      rows.push(row);
    } else {
      truncated = true;
    }
    row = [];
  };

  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === resolvedDelimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (source[i + 1] === '\n') i += 1;
      pushRow();
    } else if (ch === '\n') {
      pushRow();
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    pushRow();
  }

  // Drop trailing blank lines (common trailing newline artifact).
  while (rows.length > 0 && rows[rows.length - 1].every((cell) => cell === '')) {
    rows.pop();
    totalRows = Math.max(rows.length, totalRows - 1);
  }

  let columnCount = 0;
  for (const r of rows) {
    if (r.length > columnCount) columnCount = r.length;
  }

  // Detect if the table starts after a short metadata preamble (e.g. bank exports).
  let suggestedHeaderRow = 0;
  if (rows.length > 2 && columnCount >= 3) {
    const firstNonTrivial = rows.findIndex((r) => r.filter((c) => c.trim() !== '').length >= Math.min(3, columnCount));
    if (firstNonTrivial > 0 && firstNonTrivial <= 25) {
      suggestedHeaderRow = firstNonTrivial;
    }
  }

  return {
    delimiter: resolvedDelimiter,
    rows,
    columnCount,
    totalRows,
    truncated,
    suggestedHeaderRow,
  };
}

/**
 * Parses a numeric value from standard or European formatted CSV cells
 * (e.g. `1 234,56`, `-42.50`, `1,234.56 PLN`).
 *
 * @param {string} raw
 * @returns {number | null}
 */
function parseNumericCell(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  const cleaned = value.replace(/[\s\u00A0]+/g, '');
  if (/^[+-]?\d+(?:\.\d+)?$/.test(cleaned)) return Number(cleaned);
  if (/^[+-]?\d+,\d+$/.test(cleaned)) return Number(cleaned.replace(',', '.'));
  return null;
}

/**
 * Returns rows filtered by a case-insensitive substring query.
 *
 * @param {Array<{ index: number, cells: string[] }>} indexedRows
 * @param {string} query
 * @returns {Array<{ index: number, cells: string[] }>}
 */
export function filterCsvRows(indexedRows, query) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return indexedRows;
  return indexedRows.filter((entry) => entry.cells.some((cell) => String(cell || '').toLowerCase().includes(needle)));
}

/**
 * Sorts indexed rows by a column with numeric-aware comparison.
 *
 * @param {Array<{ index: number, cells: string[] }>} indexedRows
 * @param {number} colIndex
 * @param {'asc'|'desc'} direction
 * @returns {Array<{ index: number, cells: string[] }>}
 */
export function sortCsvRows(indexedRows, colIndex, direction = 'asc') {
  const factor = direction === 'desc' ? -1 : 1;
  return [...indexedRows].sort((a, b) => {
    const av = String(a.cells[colIndex] ?? '');
    const bv = String(b.cells[colIndex] ?? '');
    if (av === bv) return a.index - b.index;
    if (!av) return 1;
    if (!bv) return -1;
    const an = parseNumericCell(av);
    const bn = parseNumericCell(bv);
    if (an !== null && bn !== null && !Number.isNaN(an) && !Number.isNaN(bn)) {
      return (an - bn) * factor;
    }
    return av.localeCompare(bv, undefined, { numeric: true, sensitivity: 'base' }) * factor;
  });
}
