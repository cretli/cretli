/**
 * Audit trail of agent desktop control: one JSONL file per day under `data/desktop-agent-audit/`,
 * kept for 30 days. A record holds the time, chat, consent id, operation, coordinates or key, the
 * LENGTH of typed text, the result and the reason a consent ended. It never holds typed text or images.
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveDataPath } from '../runtime-paths.js';

export const DESKTOP_AGENT_AUDIT_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Fields that may be written; anything else (text, jpeg, ...) is dropped by construction. */
const FIELDS = ['at', 'chatId', 'consentId', 'op', 'level', 'x', 'y', 'x2', 'y2', 'key', 'textLength', 'delta', 'result', 'reason', 'count'];

/**
 * @param {{ dir?: string, now?: () => number, retentionDays?: number }} [options]
 */
export function createDesktopAgentAudit({ dir, now = Date.now, retentionDays = DESKTOP_AGENT_AUDIT_RETENTION_DAYS } = {}) {
  let ensured = null;
  const directory = () => {
    if (!dir) dir = resolveDataPath('desktop-agent-audit');
    return dir;
  };
  const fileFor = (time) => path.join(directory(), `${new Date(time).toISOString().slice(0, 10)}.jsonl`);
  let lastPrune = 0;

  function prune(time) {
    // At most once an hour; cheap directory scan.
    if (time - lastPrune < 60 * 60 * 1000) return;
    lastPrune = time;
    try {
      for (const name of fs.readdirSync(directory())) {
        if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue;
        const day = Date.parse(`${name.slice(0, 10)}T00:00:00Z`);
        if (Number.isFinite(day) && time - day > retentionDays * DAY_MS) fs.rmSync(path.join(directory(), name), { force: true });
      }
    } catch { /* Missing directory or a racing delete: nothing to prune. */ }
  }

  return {
    /**
     * @param {Record<string, unknown>} entry
     * @returns {boolean} false when the record could not be written (the caller decides whether that matters)
     */
    record(entry) {
      const time = now();
      const row = { at: new Date(time).toISOString() };
      for (const field of FIELDS) {
        if (field === 'at') continue;
        const value = entry?.[field];
        if (typeof value === 'string') row[field] = value.slice(0, 200);
        else if (typeof value === 'number' && Number.isFinite(value)) row[field] = value;
      }
      try {
        if (!ensured) { fs.mkdirSync(directory(), { recursive: true, mode: 0o700 }); ensured = directory(); }
        fs.appendFileSync(fileFor(time), `${JSON.stringify(row)}\n`, { mode: 0o600 });
        prune(time);
        return true;
      } catch {
        return false;
      }
    },
    /** @returns {Record<string, any>[]} */
    read(limit = 200) {
      const rows = [];
      try {
        const files = fs.readdirSync(directory()).filter((name) => name.endsWith('.jsonl')).sort().reverse();
        for (const name of files) {
          const lines = fs.readFileSync(path.join(directory(), name), 'utf8').split('\n').filter(Boolean).reverse();
          for (const line of lines) {
            try { rows.push(JSON.parse(line)); } catch { /* skip a torn line */ }
            if (rows.length >= limit) return rows;
          }
        }
      } catch { /* no audit yet */ }
      return rows;
    },
  };
}
