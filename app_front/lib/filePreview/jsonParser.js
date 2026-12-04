/**
 * JSON and JSONL/NDJSON preview parser.
 * Extracts structured values, summary statistics and optional tabular columns
 * for arrays of flat objects.
 */

const MAX_TABULAR_ROWS = 5000;
const MAX_TABULAR_COLUMNS = 64;

/**
 * Detects whether an array of values can be shown as a clean table of objects.
 *
 * @param {unknown[]} list
 * @returns {{ isTabular: boolean, columns: string[], rows: string[][] }}
 */
function extractTabularShape(list) {
  if (!Array.isArray(list) || list.length === 0) {
    return { isTabular: false, columns: [], rows: [] };
  }
  const sample = list.slice(0, MAX_TABULAR_ROWS);
  const columnSet = new Set();
  let objectCount = 0;

  for (const item of sample) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    objectCount += 1;
    for (const key of Object.keys(item)) {
      if (columnSet.size < MAX_TABULAR_COLUMNS) columnSet.add(key);
    }
  }

  if (objectCount === 0 || objectCount < Math.ceil(sample.length * 0.6) || columnSet.size === 0) {
    return { isTabular: false, columns: [], rows: [] };
  }

  const columns = Array.from(columnSet);
  const rows = sample.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return [formatScalar(item), ...new Array(Math.max(0, columns.length - 1)).fill('')];
    }
    const record = /** @type {Record<string, unknown>} */ (item);
    return columns.map((col) => formatScalar(record[col]));
  });

  return { isTabular: true, columns, rows };
}

/**
 * Formats a JSON value concisely for table cells.
 *
 * @param {unknown} value
 * @returns {string}
 */
function formatScalar(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Parses JSON or JSONL/NDJSON text for structured previewing.
 *
 * @param {string} text
 * @param {'json'|'jsonl'} [kind]
 * @returns {{
 *   ok: boolean,
 *   error?: string,
 *   value?: unknown,
 *   pretty?: string,
 *   summary?: string,
 *   isTabular?: boolean,
 *   columns?: string[],
 *   rows?: string[][],
 *   invalidLines?: number,
 * }}
 */
export function parseJsonPreview(text, kind = 'json') {
  const source = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!source) {
    return { ok: false, error: 'Empty file' };
  }

  if (kind === 'jsonl') {
    const lines = source.split(/\r\n|\n|\r/).filter((line) => line.trim().length > 0);
    const items = [];
    let invalidLines = 0;
    for (const line of lines) {
      try {
        items.push(JSON.parse(line));
      } catch {
        invalidLines += 1;
      }
    }
    if (items.length === 0) {
      return { ok: false, error: 'No valid JSON records found' };
    }
    const tabular = extractTabularShape(items);
    return {
      ok: true,
      value: items,
      pretty: JSON.stringify(items, null, 2),
      summary: `${items.length} records`,
      invalidLines,
      ...tabular,
    };
  }

  try {
    const value = JSON.parse(source);
    const pretty = JSON.stringify(value, null, 2);
    const summary = Array.isArray(value)
      ? `[${value.length}]`
      : (value && typeof value === 'object' ? `{${Object.keys(value).length}}` : typeof value);
    const tabular = Array.isArray(value) ? extractTabularShape(value) : { isTabular: false, columns: [], rows: [] };
    return {
      ok: true,
      value,
      pretty,
      summary,
      invalidLines: 0,
      ...tabular,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
