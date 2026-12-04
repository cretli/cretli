/** Harness-owned entities and normalized adapter inputs; these are never Chat/delegation records. */
export type NativeSubagentStatus = 'unknown' | 'running' | 'waiting' | 'completed' | 'failed' | 'stopped';
export type NativeSubagentCompleteness = 'unknown' | 'complete' | 'partial' | 'unavailable';
export interface NativeSubagentIdentity {
  workspaceId: string;
  parentChatId: string;
  harness: string;
  nativeSessionId: string;
  nativeAgentId: string;
}
export interface NativeSubagentExecution {
  nativeIdentityScope?: 'agent';
  historyImport?: boolean;
  nativeOrder?: number;
  invocationId?: string;
  /** Monotonic harness/adaptor sequence required to promote a resumed invocation. */
  invocationSeq?: number;
}
export type NativeSubagentEvent = Pick<NativeSubagentIdentity, 'harness' | 'nativeSessionId' | 'nativeAgentId'> & NativeSubagentExecution & (
  | { type: 'discovered'; task?: string; title?: string; model?: string; agentType?: string; toolCallAlias?: string; parentNativeAgentId?: string }
  | { type: 'status'; status: NativeSubagentStatus; evidence?: string }
  | { type: 'message'; role: 'assistant' | 'user' | 'thinking'; nativeMessageId?: string; blockIndex?: number; eventId?: string; text: string; final?: boolean; append?: boolean }
  | { type: 'tool_call'; nativeToolId: string; name: string; input: unknown }
  | { type: 'tool_result'; nativeToolId: string; output: unknown; isError?: boolean }
  | { type: 'history_completeness'; completeness: Exclude<NativeSubagentCompleteness, 'unknown'>; reason?: string }
);
export interface NativeSubagentAdapter {
  harness: string;
  capabilities: { discovery: boolean; live: boolean; history: boolean; status: boolean };
  readOnAccess?: boolean;
  readHistory?: (parent: { id: string }) => Promise<NativeSubagentEvent[]>;
}
export interface NativeSubagent extends NativeSubagentIdentity {
  id: string;
  kind: 'native-subagent';
  status: NativeSubagentStatus;
  completeness: NativeSubagentCompleteness;
  currentInvocationId: string;
  currentInvocationSeq?: number;
  invocationAliases?: Record<string, string>;
  invocationCount: number;
  parentSubagentId: string;
  task: string;
  title: string;
  model: string;
  agentType: string;
  toolCallAlias: string;
  headSeq: number;
  entryCount: number;
  revision: number;
}
