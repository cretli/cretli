/** Pure projection shared by the selected history backends; no runtime or I/O. */
import crypto from 'node:crypto';
import { MAX_ENTRY_TEXT_BYTES, MAX_ENTRIES_PER_SUBAGENT, NATIVE_SUBAGENT_TERMINAL, PAGE_BYTE_BUDGET, PAGE_DEFAULT_LIMIT, PAGE_MAX_LIMIT, nativeSubagentError, nativeSubagentId } from './contract.js';

export const emptyNativeDocument = (parentChatId) => ({ v: 1, parentChatId, workspaceId: '', agents: {}, entries: {} });
const PUBLIC_FIELDS = ['id', 'harness', 'nativeSessionId', 'nativeAgentId', 'parentNativeAgentId', 'task', 'title', 'model', 'agentType', 'toolCallAlias', 'status', 'statusEvidence', 'currentInvocationId', 'currentInvocationSeq', 'invocationAliases', 'completeness', 'completenessReason', 'createdAt', 'updatedAt', 'revision'];

export function applyNativeEvent(doc, ev, workspaceKey, stamp, bootId) {
  if (doc.workspaceId && doc.workspaceId !== workspaceKey) throw nativeSubagentError('parent_not_found', 'Parent scope changed');
  doc.workspaceId = workspaceKey;
  const id = nativeSubagentId({ workspaceId: workspaceKey, parentChatId: doc.parentChatId, ...ev });
  let agent = doc.agents[id];
  const created = !agent;
  if (!agent) {
    agent = doc.agents[id] = {
      id, harness: ev.harness, nativeSessionId: ev.nativeSessionId, nativeAgentId: ev.nativeAgentId,
      status: 'unknown', statusEvidence: '', currentInvocationId: '', currentInvocationSeq: -1, invocations: [],
      completeness: 'unknown', completenessReason: '', nextSeq: 1, createdAt: stamp, updatedAt: stamp, revision: 0, seenInputs: {},
    };
    doc.entries[id] = [];
  }
  const before = JSON.stringify(agent);
  const entries = doc.entries[id];
  const digest = ['message', 'tool_call', 'tool_result'].includes(ev.type)
    ? crypto.createHash('sha256').update(JSON.stringify(ev)).digest('hex') : '';
  const inputKey = digest ? (ev.eventId ? JSON.stringify(['event', ev.invocationId, ev.eventId]) : digest) : '';
  if (inputKey && agent.seenInputs[inputKey]) {
    if (agent.seenInputs[inputKey] !== digest) throw nativeSubagentError('native_event_conflict', 'A native eventId was reused with different content');
    return { id, changed: false };
  }
  if (inputKey) agent.seenInputs[inputKey] = digest;
  if (ev.harness === 'codex' && ev.invocationId && ev.invocationSeq != null) {
    agent.invocationSeqs ||= {};
    agent.invocationSeqs[ev.invocationId] = ev.invocationSeq;
  }
  let stale = Boolean(!ev.invocationId && agent.currentInvocationId);
  if (ev.invocationId && ev.invocationId !== agent.currentInvocationId) {
    stale = agent.invocations.includes(ev.invocationId)
      || (agent.currentInvocationId && ev.invocationSeq == null)
      || (ev.invocationSeq != null && ev.invocationSeq <= agent.currentInvocationSeq);
    if (!agent.invocations.includes(ev.invocationId)) agent.invocations.push(ev.invocationId);
    if (!stale) {
      agent.currentInvocationId = ev.invocationId;
      agent.currentInvocationSeq = ev.invocationSeq ?? 0;
      agent.status = 'unknown'; agent.statusEvidence = '';
    }
  }
  if (ev.invocationId === agent.currentInvocationId && ev.invocationSeq != null && ev.invocationSeq > agent.currentInvocationSeq) agent.currentInvocationSeq = ev.invocationSeq;
  if (ev.type === 'discovered') {
    if (ev.harness === 'codex' && ev.toolCallAlias) {
      agent.invocationAliases ||= {};
      // Native activity can identify the child before its invocation is known.
      agent.invocationAliases[ev.toolCallAlias] ||= ev.invocationId;
    }
    if (ev.toolCallAlias && ev.invocationId) {
      agent.invocationAliases ||= {};
      agent.invocationAliases[ev.toolCallAlias] = ev.invocationId;
    }
    for (const key of ['task', 'title', 'model', 'agentType', 'toolCallAlias', 'parentNativeAgentId']) {
      if (ev[key] && (!stale || !agent[key])) agent[key] = ev[key];
    }
  } else if (ev.type === 'status') {
    if (!stale && !NATIVE_SUBAGENT_TERMINAL.includes(agent.status)) {
      agent.status = ev.status; agent.statusEvidence = ev.evidence; agent.confirmedBootId = bootId;
    }
  } else if (ev.type === 'history_completeness') {
    if (!stale) { agent.completeness = ev.completeness; agent.completenessReason = ev.reason; }
  } else {
    let entry = entries.find((e) => e.key === ev.key);
    if (!entry && ev.nativeIdentityScope === 'agent') {
      // Upgrade keys produced before Claude UUIDs were shared across live/history runs.
      const target = JSON.parse(ev.key);
      entry = entries.find((e) => {
        const old = JSON.parse(e.key);
        return old[0] === target[0] && old.slice(2).join('\u0000') === target.slice(2).join('\u0000');
      });
      if (entry) entry.key = ev.key;
    }
    if (!entry) { entry = { seq: agent.nextSeq++, key: ev.key, at: stamp }; entries.push(entry); }
    if (ev.nativeOrder != null) entry.nativeOrder = ev.type === 'tool_result' && entry.nativeOrder != null ? Math.min(entry.nativeOrder, ev.nativeOrder) : ev.nativeOrder;
    if (ev.type === 'message') {
      if (!(entry.final && !ev.final)) {
        entry.kind = 'message'; entry.role = ev.role; entry.invocationId = ev.nativeIdentityScope === 'agent' ? entry.invocationId || ev.invocationId : ev.invocationId || entry.invocationId || '';
        entry.idConfidence = ev.idConfidence;
        if (ev.append && !entry.final) entry.text = `${entry.text || ''}${ev.text}`;
        else if (ev.final || !entry.text || !entry.text.startsWith(ev.text)) entry.text = ev.text;
        if (Buffer.byteLength(entry.text || '') > MAX_ENTRY_TEXT_BYTES) throw nativeSubagentError('native_record_too_large', 'Message exceeds the large-record limit');
        entry.final = ev.final || entry.final === true; entry.truncated = ev.truncated;
      }
    } else {
      entry.kind = 'tool'; entry.nativeToolId = ev.nativeToolId; entry.invocationId = ev.nativeIdentityScope === 'agent' ? entry.invocationId || ev.invocationId : ev.invocationId || entry.invocationId || '';
      if (ev.type === 'tool_call') Object.assign(entry, { name: ev.name, input: ev.input, inputTruncated: ev.inputTruncated });
      else Object.assign(entry, { output: ev.output, outputTruncated: ev.outputTruncated, outputBytes: ev.outputBytes, isError: ev.isError, done: true });
    }
    if (Buffer.byteLength(JSON.stringify(entry)) > 3 * 1024 * 1024) throw nativeSubagentError('native_record_too_large', 'Combined block exceeds the large-record limit');
    if (stale) entry.late = true;
    if (entries.length > MAX_ENTRIES_PER_SUBAGENT) {
      entries.splice(0, entries.length - MAX_ENTRIES_PER_SUBAGENT);
      agent.completeness = 'partial'; agent.completenessReason = 'retention';
    }
  }
  const changed = created || JSON.stringify(agent) !== before || Boolean(inputKey);
  if (changed) { agent.updatedAt = stamp; agent.revision += 1; }
  return { id, changed };
}

/** Lookup of agents by native identity, so parent resolution is O(1) per agent instead of a scan. */
const parentKey = (harness, sessionId, agentId) => JSON.stringify([harness, sessionId, agentId]);
function indexAgents(doc) {
  const index = new Map();
  for (const a of Object.values(doc.agents)) if (!index.has(parentKey(a.harness, a.nativeSessionId, a.nativeAgentId))) index.set(parentKey(a.harness, a.nativeSessionId, a.nativeAgentId), a.id);
  return index;
}

export function nativeDto(agent, doc, bootId, index = indexAgents(doc)) {
  const dto = { kind: 'native-subagent', parentChatId: doc.parentChatId, workspaceId: doc.workspaceId };
  for (const key of PUBLIC_FIELDS) dto[key] = agent[key] ?? '';
  if (['running', 'waiting'].includes(dto.status) && agent.confirmedBootId !== bootId) {
    dto.status = 'unknown'; dto.statusEvidence = ''; dto.unconfirmedSince = agent.updatedAt;
  }
  dto.invocationCount = agent.invocations.length;
  const entries = doc.entries[agent.id] || [];
  dto.entryCount = entries.length;
  dto.headSeq = entries.at(-1)?.seq || 0;
  dto.parentSubagentId = index.get(parentKey(agent.harness, agent.nativeSessionId, agent.parentNativeAgentId)) || '';
  return dto;
}

export function readNativeDocument(doc, options) {
  if (doc.workspaceId && doc.workspaceId !== options.workspaceKey) throw nativeSubagentError('parent_not_found', 'Parent scope changed');
  if (!options.subagentId) {
    const index = indexAgents(doc);
    return { subagents: Object.values(doc.agents).map((agent) => {
      const dto = nativeDto(agent, doc, options.bootId, index);
      if (options.identityMappings && agent.harness === 'codex') dto.invocationSeqs = { ...agent.invocationSeqs, ...(agent.currentInvocationId ? { [agent.currentInvocationId]: agent.currentInvocationSeq } : {}) };
      if (options.identityMappings && agent.harness === 'claude') {
        dto.nativeInvocations = {};
        for (const entry of doc.entries[agent.id] || []) {
          const key = JSON.parse(entry.key);
          if (['message', 'tool'].includes(key[0]) && entry.invocationId) {
            key[1] = ''; dto.nativeInvocations[JSON.stringify(key)] = entry.invocationId;
          }
        }
      }
      return dto;
    }) };
  }
  if (!doc.agents[options.subagentId]) throw nativeSubagentError('subagent_not_found', 'Native subagent not found');
  const query = options.query || {};
  const limit = Math.min(PAGE_MAX_LIMIT, Math.max(1, Number.isInteger(query.limit) ? query.limit : PAGE_DEFAULT_LIMIT));
  for (const key of ['after', 'before']) if (query[key] != null && (!Number.isInteger(query[key]) || query[key] < 0)) throw nativeSubagentError('invalid_request', 'Invalid cursor');
  if (query.after != null && query.before != null) throw nativeSubagentError('invalid_request', 'Use either after or before');
  const all = doc.entries[options.subagentId] || [];
  const slice = query.after != null ? all.filter((e) => e.seq > query.after).slice(0, limit)
    : (query.before != null ? all.filter((e) => e.seq < query.before) : all).slice(-limit);
  const forward = query.after != null;
  const result = []; let bytes = 0;
  for (const entry of forward ? slice : [...slice].reverse()) {
    const { key, ...dto } = entry;
    const size = Buffer.byteLength(JSON.stringify(dto));
    if (result.length && bytes + size > PAGE_BYTE_BUDGET) break;
    bytes += size; result.push(dto);
  }
  if (!forward) result.reverse();
  const first = result[0]?.seq || 0; const last = result.at(-1)?.seq || 0;
  return { entries: result, prevCursor: first > (all[0]?.seq || 0) ? first : null,
    nextCursor: last && last < (all.at(-1)?.seq || 0) ? last : null, headSeq: all.at(-1)?.seq || 0,
    revision: doc.agents[options.subagentId].revision };
}
