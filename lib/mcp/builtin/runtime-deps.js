/**
 * Server maps and resolvers for builtin MCP catalog tools.
 */

/** @type {{
 *   dataDir: string,
 *   apkNetwork?: { port: number, useHttps: boolean },
 *   taskRuns: Map<string, object>,
 *   loadTasksForWorkspace: (input: { workspaceFile?: string, workspaceFolder?: string }) => { tasks: Record<string, any>[] } | null,
 *   workspaceDirForAgent: (workspacePath?: string | null) => string,
 *   appendChatWidgetHistoryRecord?: (chatId: string, widgetId: string) => Promise<{ ok: boolean }>,
 *   chatWidgetStore?: { create: Function, get: Function, list: Function },
 *   appsService?: { status: Function },
 *   netEnvReport?: (opts?: { stale?: boolean }) => Promise<any>,
 *   portExposureService?: { list: Function },
 *   startTodoAgent: (input: { workspaceFolder: string, todoId: string, body?: Record<string, any> }) => Promise<Record<string, any>>,
 *   integrateBatchDeps?: Record<string, any>,
 *   startIntegrateBatch?: (input: { workspaceFolder: string, body: Record<string, any> }) => Promise<{ status: number, body: Record<string, any> }>,
 *   conditionCheck?: Record<string, any>,
 *   todoStartModelPick?: (args: Record<string, any>, context: { client: Record<string, any>, session: Record<string, any> }) => Promise<Record<string, any>>,
 *   planReviewPreflight?: (input: { workspaceFolder: string, coordinatorModel?: string }) => Promise<{ available: number, required: number, satisfiable: boolean, reviewers?: Array<{ harness: string, model: string }> }>,
 *   serverFindingsStore?: ReturnType<typeof import('../../servers/findings-store.js').createFindingsStore>,
 *   serverOperations?: ReturnType<typeof import('../../servers/operations.js').createOperations>,
 *   serverCollector?: ReturnType<typeof import('../../servers/collector.js').createServerCollector>,
 *   serverSnapshotStore?: ReturnType<typeof import('../../servers/snapshot-store.js').createSnapshotStore>,
 *   serverAgentAccessLog?: { append: Function, list: Function },
 *   serverLogRunner?: Function,
 * }} */
let runtimeDeps = {
  dataDir: '',
  apkNetwork: undefined,
  taskRuns: new Map(),
  loadTasksForWorkspace: () => null,
  workspaceDirForAgent: () => '',
  startTodoAgent: async () => { throw new Error('TODO agent start is unavailable'); },
};

/**
 * @param {Partial<typeof runtimeDeps>} next
 */
export function setBuiltinMcpRuntimeDeps(next) {
  runtimeDeps = { ...runtimeDeps, ...next };
}

export function getBuiltinMcpRuntimeDeps() {
  return runtimeDeps;
}
