// Declarative project metadata only: no imported scripts, HTML or executable UI.
const keyPattern = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const reserved = new Set(['name', 'room', 'ssid', 'password', 'token', 'configurationId', 'cmd', 'requestId', 'constructor', 'prototype', '__proto__']);
const safeProperty = (key) => keyPattern.test(key) && !['constructor', 'prototype', '__proto__'].includes(key);
const label = (v) => String(v || '').slice(0, 200);
export function applicationForm(manifest) {
  const value = manifest?.provisioning;
  const fields = (Array.isArray(value?.fields) ? value.fields : []).slice(0, 12).filter((f) => keyPattern.test(f?.key) && !reserved.has(f.key) && ['text', 'number'].includes(f.type)).map((f) => ({ key: f.key, label: label(f.label || f.key), type: f.type, default: f.default ?? '' }));
  if (new Set(fields.map((f) => f.key)).size !== fields.length) throw new Error('invalid-application-fields');
  const actions = (Array.isArray(value?.actions) ? value.actions : []).slice(0, 8).filter((a) => /^[a-z][a-z0-9-]{0,39}$/.test(a?.command) && fields.some((f) => f.key === a.target) && [a.result, a.value, a.labelKey].every(safeProperty)).map((a) => ({ command: a.command, label: label(a.label), target: a.target, result: a.result, value: a.value, labelKey: a.labelKey, params: JSON.stringify(a.params || {}).length <= 256 ? a.params || {} : {}, extraFields: Object.fromEntries(Object.entries(a.extraFields || {}).filter(([key, from]) => fields.some((f) => f.key === key) && keyPattern.test(from) && !reserved.has(from))) }));
  return { fields, actions, connection: { port: Number.isInteger(value?.connection?.port) && value.connection.port > 0 && value.connection.port <= 65535 ? value.connection.port : 80, label: label(value?.connection?.label), hint: label(value?.connection?.hint) } };
}
export function applicationValues(form, values) {
  return Object.fromEntries(form.fields.map((f) => {
    const value = f.type === 'number' ? Number(values[f.key] ?? f.default) : String(values[f.key] ?? f.default).slice(0, 128);
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('invalid-application-value');
    return [f.key, value];
  }));
}
