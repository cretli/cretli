/**
 * Serialization cache for stores that keep one JSON document `{ v, items: [...] }` and replace rows instead of
 * editing them. Such a store changes one row per save, so only that row has to be serialized again.
 *
 * A row handed to `documentText` must never be mutated afterwards; its text is reused for as long as it lives.
 */
export function createRowJsonCache() {
  /** @type {WeakMap<object, string>} */
  const texts = new WeakMap();
  return {
    /**
     * @param {number} version
     * @param {ReadonlyArray<Record<string, any>>} rows
     * @returns {string} same value as `JSON.stringify({ v: version, items: rows })`
     */
    documentText(version, rows) {
      const parts = rows.map((row) => {
        let text = texts.get(row);
        if (text === undefined) {
          text = JSON.stringify(row);
          texts.set(row, text);
        }
        return text;
      });
      return `{"v":${JSON.stringify(version)},"items":[${parts.join(',')}]}`;
    },
  };
}
