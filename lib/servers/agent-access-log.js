import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const SERVER_AGENT_ACCESS_FILE = 'server-agent-access.jsonl';
export const SERVER_AGENT_ACCESS_MAX_ENTRIES = 10_000;
export const SERVER_AGENT_ACCESS_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

/** @param {{ dataDir: string, now?: () => Date }} options */
export function createServerAgentAccessLog({ dataDir, now = () => new Date() }) {
  const file = path.join(dataDir, SERVER_AGENT_ACCESS_FILE);
  function read() {
    try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)); }
    catch (error) { if (error?.code === 'ENOENT') return []; throw new Error('serverAgentAccessLogUnavailable'); }
  }
  function prune() {
    const cutoff = now().getTime() - SERVER_AGENT_ACCESS_MAX_AGE_MS;
    const keep = read().filter((row) => Number.isFinite(Date.parse(row.at)) && Date.parse(row.at) >= cutoff).slice(-SERVER_AGENT_ACCESS_MAX_ENTRIES);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${randomUUID()}.tmp`;
    try { fs.writeFileSync(tmp, keep.map((row) => JSON.stringify(row)).join('\n') + (keep.length ? '\n' : ''), { mode: 0o600, flag: 'wx' }); fs.chmodSync(tmp, 0o600); fs.renameSync(tmp, file); }
    catch (error) { try { fs.unlinkSync(tmp); } catch {} throw new Error('serverAgentAccessLogUnavailable'); }
    return keep;
  }
  return {
    append(row) {
      const rows = prune();
      const next = { ...row, at: now().toISOString() };
      const all = [...rows, next].slice(-SERVER_AGENT_ACCESS_MAX_ENTRIES);
      const tmp = `${file}.${randomUUID()}.tmp`;
      try { fs.writeFileSync(tmp, all.map((item) => JSON.stringify(item)).join('\n') + '\n', { mode: 0o600, flag: 'wx' }); fs.chmodSync(tmp, 0o600); fs.renameSync(tmp, file); }
      catch (error) { try { fs.unlinkSync(tmp); } catch {} throw new Error('serverAgentAccessLogUnavailable'); }
      return next;
    },
    list(hostId, limit = 100) { return read().filter((row) => !hostId || row.hostId === hostId).slice(-Math.min(100, Math.max(1, Number(limit) || 100))).reverse(); },
    file,
  };
}
