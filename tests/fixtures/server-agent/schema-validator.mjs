// Minimal JSON Schema (2020-12 subset) validator used by the server-agent tests
// for scripts/server-agent/snapshot.schema.json. It supports exactly the
// keywords that schema uses and reports any other keyword as an error.
const SUPPORTED_KEYWORDS = new Set(['$schema', '$id', 'title', '$defs', '$ref', 'type', 'required', 'properties',
  'additionalProperties', 'propertyNames', 'items', 'enum', 'const', 'minimum', 'maximum', 'maxLength', 'pattern', 'if', 'then']);
export function validate(schema, value, rootSchema = schema, at = '$') {
  const errors = [];
  for (const key of Object.keys(schema)) if (!SUPPORTED_KEYWORDS.has(key)) errors.push(`${at}: unsupported keyword ${key}`);
  if (schema.$ref) {
    const ref = schema.$ref.replace(/^#\//, '').split('/').reduce((node, part) => node[part], rootSchema);
    return errors.concat(validate(ref, value, rootSchema, at));
  }
  const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
  if (schema.type) {
    const types = [].concat(schema.type);
    const t = typeOf(value);
    if (!types.includes(t) && !(t === 'integer' && types.includes('number'))) errors.push(`${at}: expected ${types}, got ${t}`);
  }
  if ('const' in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) errors.push(`${at}: expected const ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) errors.push(`${at}: ${JSON.stringify(value)} not in enum`);
  if (typeof value === 'number') {
    if ('minimum' in schema && value < schema.minimum) errors.push(`${at}: below minimum`);
    if ('maximum' in schema && value > schema.maximum) errors.push(`${at}: above maximum`);
  }
  if (typeof value === 'string') {
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) errors.push(`${at}: ${JSON.stringify(value)} does not match ${schema.pattern}`);
    if ('maxLength' in schema && value.length > schema.maxLength) errors.push(`${at}: longer than ${schema.maxLength}`);
  }
  if (typeOf(value) === 'object') {
    for (const req of schema.required ?? []) if (!(req in value)) errors.push(`${at}: missing ${req}`);
    for (const [key, sub] of Object.entries(value)) {
      if (schema.propertyNames) errors.push(...validate(schema.propertyNames, key, rootSchema, `${at}.${key}`));
      if (schema.properties && key in schema.properties) errors.push(...validate(schema.properties[key], sub, rootSchema, `${at}.${key}`));
      else if (schema.additionalProperties === false) errors.push(`${at}: unexpected property ${key}`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') errors.push(...validate(schema.additionalProperties, sub, rootSchema, `${at}.${key}`));
    }
  }
  if (Array.isArray(value) && schema.items) value.forEach((item, i) => errors.push(...validate(schema.items, item, rootSchema, `${at}[${i}]`)));
  if (schema.if && validate(schema.if, value, rootSchema, at).length === 0 && schema.then) errors.push(...validate(schema.then, value, rootSchema, at));
  return errors;
}
