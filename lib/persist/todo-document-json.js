/**
 * Serialization of a todos document that reuses the bytes of unchanged rows.
 *
 * A workspace document can hold thousands of rows (tens of megabytes) while a save changes one or two of them.
 * Serializing and encoding everything again blocked the event loop for a few hundred milliseconds per save.
 *
 * Reuse is safe by construction: a row is reused only when every field is the same primitive or the same object
 * as last time, and every object that went into reused bytes was deep-frozen. An in-place edit of such a value
 * throws (ES modules are strict) instead of being silently lost, so writers must replace nested values.
 */

/** Objects frozen together with everything below them. @type {WeakSet<object>} */
const deepFrozen = new WeakSet();

/**
 * @param {unknown} value
 * @returns {boolean} true for a value `freezeJsonValue` has already frozen completely
 */
export function isFrozenJsonValue(value) {
  return value !== null && typeof value === 'object' && deepFrozen.has(value);
}

/**
 * Deep-freeze plain JSON data. Returns false (and guarantees nothing) for values whose serialization is not
 * determined by frozen plain data alone: accessors, `toJSON`, class instances.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function freezeJsonValue(value) {
  if (value === null || typeof value !== 'object') return typeof value !== 'function';
  if (deepFrozen.has(value)) return true;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== Array.prototype && prototype !== null) return false;
  if (typeof (/** @type {any} */ (value).toJSON) === 'function') return false;
  for (const key of Object.keys(value)) {
    const descriptor = /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(value, key));
    if (!('value' in descriptor) || !freezeJsonValue(descriptor.value)) return false;
  }
  Object.freeze(value);
  deepFrozen.add(value);
  return true;
}

/** @param {any} value @returns {boolean} */
function isMaterialRef(value) {
  return Boolean(value) && typeof value === 'object' && typeof value.$ref === 'string';
}

/**
 * @param {string} key
 * @param {any} previous
 * @param {any} next
 */
function sameField(key, previous, next) {
  if (previous === next) return true;
  // Every save builds new reference objects for externalized material.
  if (key !== 'leafMaterial' || !isMaterialRef(previous) || !isMaterialRef(next)) return false;
  const keys = Object.keys(next);
  return keys.length === Object.keys(previous).length && JSON.stringify(previous) === JSON.stringify(next);
}

/**
 * Freeze the nested values of a freshly read row. The row itself stays editable. Material that was not read yet
 * (an accessor) and operation receipts, which a save completes in place, are left alone.
 * @param {Record<string, any>} row
 */
export function freezeTodoRowValues(row) {
  for (const key of Object.keys(row)) {
    if (key === 'operationReceipts' || key === 'creationOperation') continue;
    const descriptor = /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(row, key));
    if ('value' in descriptor) freezeJsonValue(descriptor.value);
  }
}

/** @typedef {{ keys: string[], values: any[], bytes: Buffer }} RowEntry */

/**
 * @param {RowEntry | undefined} entry
 * @param {Record<string, any>} row
 */
function entryMatches(entry, row) {
  if (!entry) return false;
  const { keys, values } = entry;
  let index = 0;
  for (const key in row) {
    if (key !== keys[index] || !sameField(key, values[index], row[key])) return false;
    index += 1;
  }
  return index === keys.length;
}

/**
 * @param {{ maxFiles?: number }} [options]
 */
export function createTodoDocumentSerializer({ maxFiles = 6 } = {}) {
  /** Row entries by file, least recently written first. @type {Map<string, Map<string, RowEntry>>} */
  const files = new Map();
  const comma = Buffer.from(',');
  return {
    /**
     * @param {string} filePath
     * @param {{ items: Array<Record<string, any>> } & Record<string, any>} doc
     * @returns {Buffer} the UTF-8 bytes of `JSON.stringify(doc)`
     */
    serialize(filePath, doc) {
      const previous = files.get(filePath);
      /** @type {Map<string, RowEntry>} */
      const next = new Map();
      /** @type {Buffer[]} */
      const parts = [];
      let first = true;
      for (const [key, value] of Object.entries(doc)) {
        if (value === undefined) continue;
        const prefix = `${first ? '{' : ','}${JSON.stringify(key)}:`;
        first = false;
        if (key !== 'items') {
          parts.push(Buffer.from(prefix + JSON.stringify(value)));
          continue;
        }
        parts.push(Buffer.from(`${prefix}[`));
        doc.items.forEach((row, index) => {
          if (index) parts.push(comma);
          const id = String(row.id);
          const known = previous?.get(id);
          if (known && entryMatches(known, row)) {
            next.set(id, known);
            parts.push(known.bytes);
            return;
          }
          const bytes = Buffer.from(JSON.stringify(row));
          parts.push(bytes);
          const keys = Object.keys(row);
          const values = keys.map((name) => row[name]);
          if (values.every(freezeJsonValue)) next.set(id, { keys, values, bytes });
        });
        parts.push(Buffer.from(']'));
      }
      parts.push(Buffer.from(first ? '{}' : '}'));
      files.delete(filePath);
      files.set(filePath, next);
      if (files.size > maxFiles) files.delete(/** @type {string} */ (files.keys().next().value));
      return Buffer.concat(parts);
    },
    /** @param {string} filePath */
    forget(filePath) {
      files.delete(filePath);
    },
  };
}
