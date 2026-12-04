/**
 * In-process Cretli MCP tools. Shared by stdio and runtime.
 */

export { mcpTextResult, mcpToolResult } from './builtin/result.js';
export {
  CRETILI_MCP_TOOL_DEFS,
  listCretliMcpToolDefs,
  createCretliMcpToolHandlers,
  listBuiltinMcpReadToolNames,
  listBuiltinMcpMutatingToolNames,
} from './builtin/catalog.js';
export { getBuiltinMcpMutatingTools, getBuiltinMcpReadTools } from './mcp-policy.js';
export { FLEET_SUMMARY_MCP_TOOLS } from './builtin/fleet-summary-tools.js';
export { PROJECT_MCP_TOOLS } from './builtin/project-tools.js';
