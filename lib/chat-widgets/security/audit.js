/**
 * Audit log of the messages between sandboxed widgets (Views) and Cretli.
 *
 * JSON Lines under data/ (`chat-widget-audit.jsonl`), rotated by size (one `.1` generation), like
 * the MCP access log. A record says who (chat, widget, type), which direction and method, the
 * outcome and the size; it never stores message bodies. The only payload kept is the
 * `tools/call` argument object, and only after `redactConfidential` replaced every field marked as
 * confidential (see below) and the result fit a small size cap. Writing never throws.
 *
 * A field is confidential when its JSON Schema (the tool `inputSchema`) marks it with
 * `writeOnly: true`, `format: "password"`, `x-confidential: true` or `confidential: true`, or when
 * its name looks like a credential (password, secret, token, api key, authorization, cookie, …).
 */

import fs from 'node:fs';
import path from 'node:path';

export const WIDGET_AUDIT_FILE = 'chat-widget-audit.jsonl';
export const WIDGET_AUDIT_MAX_BYTES = 2 * 1024 * 1024;
/** Redacted `tools/call` arguments above this size are replaced by `{ truncated: true, bytes }`. */
export const WIDGET_AUDIT_MAX_ARGS_BYTES = 2048;
export const REDACTED = '[redacted]';

const CONFIDENTIAL_NAME_RE = /pass(word|wd|phrase)?$|secret|token|api[-_]?key|apikey|authori[sz]ation|cookie|credential|private[-_]?key|session[-_]?id|^(otp|pin|cvv)$/i;
const DIRECTIONS = Object.freeze(['view->host', 'host->view', 'host->server', 'server->host']);
const MAX_DEPTH = 8;

/**
 * @param {Record<string, any> | null | undefined} schema
 */
function isConfidentialSchema(schema) {
  if (!schema || typeof schema !== 'object') return false;
  return schema.writeOnly === true || schema.format === 'password' || schema['x-confidential'] === true || schema.confidential === true;
}

/**
 * Copy of `value` with confidential fields replaced by `[redacted]`.
 *
 * @param {unknown} value
 * @param {Record<string, any> | null | undefined} [schema] JSON Schema of `value`
 * @param {number} [depth]
 * @returns {unknown}
 */
export function redactConfidential(value, schema, depth = 0) {
  if (isConfidentialSchema(schema)) return REDACTED;
  if (depth >= MAX_DEPTH) return '[depth]';
  if (Array.isArray(value)) {
    const itemSchema = schema && typeof schema.items === 'object' ? schema.items : null;
    return value.map((entry) => redactConfidential(entry, itemSchema, depth + 1));
  }
  if (value && typeof value === 'object') {
    const props = schema && typeof schema.properties === 'object' ? schema.properties : {};
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [key, entry] of Object.entries(/** @type {Record<string, unknown>} */ (value))) {
      const childSchema = props?.[key] || null;
      out[key] = CONFIDENTIAL_NAME_RE.test(key) || isConfidentialSchema(childSchema)
        ? REDACTED
        : redactConfidential(entry, childSchema, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Redacted arguments ready for the log, or a size marker when they are too large.
 * @param {unknown} args
 * @param {Record<string, any> | null | undefined} schema
 */
export function auditArguments(args, schema) {
  const redacted = redactConfidential(args, schema);
  let text = '';
  try { text = JSON.stringify(redacted); } catch { return { unserializable: true }; }
  const bytes = Buffer.byteLength(text, 'utf8');
  return bytes > WIDGET_AUDIT_MAX_ARGS_BYTES ? { truncated: true, bytes } : redacted;
}

/**
 * Argument shape without any value, for refusals logged before the tool schema is resolved: the
 * schema is the only source of schema-level confidentiality marks, so without it no value is safe.
 * @param {unknown} args
 */
export function auditArgumentKeys(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { valuesOmitted: true };
  const keys = Object.keys(/** @type {Record<string, unknown>} */ (args)).slice(0, 32).map((key) => key.slice(0, 64));
  return { keys, valuesOmitted: true };
}

/** @param {unknown} value @param {number} max */
function clip(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

/**
 * @param {{ dataDir: string, maxBytes?: number, now?: () => Date }} options
 */
export function createWidgetAuditLog({ dataDir, maxBytes = WIDGET_AUDIT_MAX_BYTES, now = () => new Date() }) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) throw new TypeError('Widget audit log needs dataDir');
  const file = path.join(path.resolve(dataDir), WIDGET_AUDIT_FILE);

  function rotateIfNeeded() {
    try {
      if (fs.statSync(file).size < maxBytes) return;
      fs.renameSync(file, `${file}.1`);
    } catch {
      // Missing file: nothing to rotate.
    }
  }

  return Object.freeze({
    file,
    /**
     * @param {{
     *   chatId: string, widgetId: string, type?: string, dir: string, method?: string,
     *   kind?: string, outcome: string, code?: string | number, bytes?: number,
     *   tool?: string, serverId?: string, args?: unknown,
     * }} entry `args` must already be redacted (`auditArguments`)
     */
    append(entry) {
      try {
        const record = {
          at: now().toISOString(),
          chatId: clip(entry.chatId, 128),
          widgetId: clip(entry.widgetId, 128),
          type: clip(entry.type, 80) || undefined,
          dir: DIRECTIONS.includes(entry.dir) ? entry.dir : 'view->host',
          method: clip(entry.method, 128) || undefined,
          kind: clip(entry.kind, 20) || undefined,
          outcome: clip(entry.outcome, 40) || 'unknown',
          code: typeof entry.code === 'number' && Number.isFinite(entry.code) ? entry.code : (clip(entry.code, 80) || undefined),
          bytes: Number.isFinite(entry.bytes) ? Math.max(0, Math.round(/** @type {number} */ (entry.bytes))) : undefined,
          serverId: clip(entry.serverId, 128) || undefined,
          tool: clip(entry.tool, 256) || undefined,
          args: entry.args === undefined ? undefined : entry.args,
        };
        fs.mkdirSync(path.dirname(file), { recursive: true });
        rotateIfNeeded();
        fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
        return true;
      } catch {
        return false;
      }
    },
    /**
     * Newest records first (tests, diagnostics).
     * @param {{ limit?: number }} [options]
     */
    read({ limit = 200 } = {}) {
      try {
        const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
        return lines.slice(-limit).reverse().map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
      } catch {
        return [];
      }
    },
  });
}

/**
 * Validates one audit entry reported by the host page (front bridge). Only metadata survives;
 * anything else in the entry (params, results, text) is dropped.
 *
 * @param {unknown} raw
 * @returns {{ dir: string, method?: string, kind?: string, outcome: string, code?: string | number, bytes?: number } | null}
 */
export function normalizeFrontAuditEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entry = /** @type {Record<string, unknown>} */ (raw);
  const dir = entry.dir === 'host->view' ? 'host->view' : entry.dir === 'view->host' ? 'view->host' : '';
  if (!dir) return null;
  const method = typeof entry.method === 'string' && /^[A-Za-z][A-Za-z0-9/_.-]{0,127}$/.test(entry.method) ? entry.method : undefined;
  const kind = ['request', 'notification', 'response', 'invalid'].includes(/** @type {string} */ (entry.kind)) ? /** @type {string} */ (entry.kind) : undefined;
  const outcome = typeof entry.outcome === 'string' && /^[a-z_]{1,40}$/.test(entry.outcome) ? entry.outcome : 'unknown';
  const code = typeof entry.code === 'number' && Number.isInteger(entry.code) ? entry.code
    : typeof entry.code === 'string' && /^[a-z0-9_-]{1,80}$/i.test(entry.code) ? entry.code : undefined;
  const bytes = typeof entry.bytes === 'number' && Number.isFinite(entry.bytes) && entry.bytes >= 0 ? Math.round(entry.bytes) : undefined;
  return { dir, ...(method ? { method } : {}), ...(kind ? { kind } : {}), outcome, ...(code !== undefined ? { code } : {}), ...(bytes !== undefined ? { bytes } : {}) };
}
