/**
 * Strict validator of tools/call arguments against a builtin tool's `inputSchema` (JSON Schema
 * subset the catalog actually uses). It runs BEFORE any handler, so a widget cannot reach handler
 * code with a wrong type, a missing required field, an out-of-range value or an unknown key.
 *
 * Supported keywords: type (string or list), enum, const, required, properties,
 * additionalProperties (boolean or schema), items, minItems / maxItems, minLength / maxLength,
 * minimum / maximum, exclusiveMinimum / exclusiveMaximum, anyOf / oneOf / allOf. A schema without
 * `additionalProperties` rejects unknown keys at the TOP level (a widget never passes undeclared
 * parameters), nested objects follow their schema. Unknown schema keywords are ignored.
 *
 * Errors name the JSON path and the rule, never the offending value.
 */

const MAX_DEPTH = 12;
const MAX_ERRORS_LENGTH = 200;

/** @param {unknown} value */
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * @param {unknown} value
 * @param {string} type
 */
function matchesType(value, type) {
  switch (type) {
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'array': return Array.isArray(value);
    case 'object': return isPlainObject(value);
    case 'null': return value === null;
    default: return true;
  }
}

/**
 * @param {unknown} a
 * @param {unknown} b
 */
function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * @param {any} schema
 * @param {unknown} value
 * @param {string} at JSON path
 * @param {number} depth
 * @param {boolean} strictTop reject undeclared keys when the schema does not say
 * @returns {string} '' when valid, else `<path>: <rule>`
 */
function check(schema, value, at, depth, strictTop) {
  if (!isPlainObject(schema)) return '';
  if (depth > MAX_DEPTH) return `${at}: nested too deeply`;
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesType(value, String(type)))) return `${at}: expected ${types.join(' or ')}`;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => deepEqual(entry, value))) return `${at}: not one of the allowed values`;
  if (schema.const !== undefined && !deepEqual(schema.const, value)) return `${at}: must equal the allowed constant`;
  if (typeof value === 'string') {
    if (Number.isInteger(schema.minLength) && value.length < schema.minLength) return `${at}: shorter than ${schema.minLength}`;
    if (Number.isInteger(schema.maxLength) && value.length > schema.maxLength) return `${at}: longer than ${schema.maxLength}`;
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) return `${at}: below ${schema.minimum}`;
    if (typeof schema.maximum === 'number' && value > schema.maximum) return `${at}: above ${schema.maximum}`;
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) return `${at}: not above ${schema.exclusiveMinimum}`;
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) return `${at}: not below ${schema.exclusiveMaximum}`;
  }
  if (Array.isArray(value)) {
    if (Number.isInteger(schema.minItems) && value.length < schema.minItems) return `${at}: fewer than ${schema.minItems} items`;
    if (Number.isInteger(schema.maxItems) && value.length > schema.maxItems) return `${at}: more than ${schema.maxItems} items`;
    if (isPlainObject(schema.items)) {
      for (let index = 0; index < value.length; index += 1) {
        const problem = check(schema.items, value[index], `${at}[${index}]`, depth + 1, false);
        if (problem) return problem;
      }
    }
  }
  if (isPlainObject(value)) {
    const record = /** @type {Record<string, unknown>} */ (value);
    const properties = isPlainObject(schema.properties) ? schema.properties : {};
    for (const name of Array.isArray(schema.required) ? schema.required : []) {
      if (!Object.hasOwn(record, name) || record[name] === undefined) return `${at}.${name}: required`;
    }
    for (const [key, entry] of Object.entries(record)) {
      if (Object.hasOwn(properties, key)) {
        const problem = check(properties[key], entry, `${at}.${key}`, depth + 1, false);
        if (problem) return problem;
        continue;
      }
      if (schema.additionalProperties === false || (schema.additionalProperties === undefined && strictTop)) return `${at}.${key}: unknown parameter`;
      if (isPlainObject(schema.additionalProperties)) {
        const problem = check(schema.additionalProperties, entry, `${at}.${key}`, depth + 1, false);
        if (problem) return problem;
      }
    }
  }
  for (const keyword of /** @type {const} */ (['allOf'])) {
    if (Array.isArray(schema[keyword])) {
      for (const part of schema[keyword]) {
        const problem = check(part, value, at, depth + 1, false);
        if (problem) return problem;
      }
    }
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length && !schema.anyOf.some((part) => !check(part, value, at, depth + 1, false))) return `${at}: matches none of the allowed shapes`;
  if (Array.isArray(schema.oneOf) && schema.oneOf.length) {
    const matching = schema.oneOf.filter((part) => !check(part, value, at, depth + 1, false)).length;
    if (matching !== 1) return `${at}: must match exactly one allowed shape`;
  }
  return '';
}

/**
 * @param {Record<string, any> | null | undefined} schema a tool `inputSchema`
 * @param {unknown} args the arguments object
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
export function validateToolArguments(schema, args) {
  if (!isPlainObject(args)) return { ok: false, message: 'arguments: expected object' };
  const problem = check(schema && typeof schema === 'object' ? schema : { type: 'object' }, args, 'arguments', 0, true);
  return problem ? { ok: false, message: problem.slice(0, MAX_ERRORS_LENGTH) } : { ok: true };
}
