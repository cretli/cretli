/** Correlated tool aliases are scoped to the owning parent chat, never inferred from tool names. */
const agentsByParent = new Map();
const listeners = new Map();
export function publishNativeSubagentAliases(parentId, agents) {
  agentsByParent.set(parentId, agents);
  for (const listener of listeners.get(parentId) || []) listener();
}
export function resolveNativeSubagentAlias(parentId, alias) {
  const matches = (agentsByParent.get(parentId) || []).filter((agent) => agent.toolCallAlias === alias || Object.hasOwn(agent.invocationAliases || {}, alias));
  return matches.length === 1 ? matches[0] : null;
}
export function subscribeNativeSubagentAliases(parentId, listener) {
  if (!listeners.has(parentId)) listeners.set(parentId, new Set());
  listeners.get(parentId).add(listener);
  return () => listeners.get(parentId)?.delete(listener);
}
