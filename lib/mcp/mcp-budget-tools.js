/**
 * Fit an MCP tool catalog inside a harness's eager schema byte budget.
 *
 * Some ACP/MCP clients (notably Antigravity CLI) pack MCP tools smallest-first
 * up to a fixed ~60 KB schema budget and silently discard larger schemas such
 * as `todo_create`, `delegation_start`, `model_pick`, and `browser_open`.
 *
 * When a budget is active and the full catalog exceeds it, this module:
 * 1. Keeps priority Cretli tools, then external MCP tools, then remaining
 *    builtin tools under the budget using compact schema descriptions.
 * 2. Appends two tiny discovery/invocation meta-tools (`cretli_mcp_search` and
 *    `cretli_mcp_call`) so every omitted builtin or external MCP tool remains
 *    100% reachable through the exact same authorized bridge call path.
 */

import { MCP_ALWAYS_LOADED_TOOLS } from './mcp-deferred-tools.js';

export const BUILTIN_TOOL_PREFIX = 'mcp__cretli_builtincretl__';
export const MCP_SEARCH_TOOL_NAME = 'cretli_mcp_search';
export const MCP_CALL_TOOL_NAME = 'cretli_mcp_call';

/**
 * Default eager schema budget for Antigravity CLI (~8 KB headroom below its
 * observed 60,000-byte cutoff).
 */
export const ANTIGRAVITY_MCP_TOOL_BUDGET_BYTES = 52000;

/**
 * Interactive Cretli tools kept directly callable alongside the standing
 * orchestration set (`MCP_ALWAYS_LOADED_TOOLS`).
 */
const EXTRA_PRIORITY_TOOLS = Object.freeze([
  'browser_open',
  'browser_input',
  'browser_screenshot',
  'browser_elements',
  'browser_dom',
  'browser_console',
  'browser_network',
  'browser_navigate',
  'browser_sessions',
  'browser_tabs',
  'browser_close',
  'mcp_list',
  'mcp_status',
  'mcp_refresh',
  'app_list',
  'app_status',
  'app_start',
  'app_stop',
  'port_status',
  'port_expose',
  'port_close',
  'net_env',
  'chat_list',
  'chat_history',
  'chat_search',
  'chat_find',
  'chat_plan_show',
  'todo_start',
  'todo_move',
  'todo_integration',
  'smart_merge_report',
  'integrate_next',
  'delegation_tree',
  'delegation_cancel',
  'delegation_stop_ok',
  'reviewer_session',
  'doc_list',
  'doc_read',
  'doc_search',
  'voice_reply',
]);

export const MCP_PRIORITY_TOOLS = Object.freeze(new Set([
  ...MCP_ALWAYS_LOADED_TOOLS,
  ...EXTRA_PRIORITY_TOOLS,
]));

/**
 * Measure a tool's serialized declaration size in UTF-8 bytes using the
 * `{ name, description, parameters }` shape persisted by ACP clients.
 *
 * @param {Record<string, any>} tool
 * @returns {number}
 */
export function measureToolSchemaBytes(tool) {
  return Buffer.byteLength(JSON.stringify({
    name: String(tool?.name || ''),
    description: String(tool?.description || ''),
    parameters: tool?.inputSchema || {},
  }), 'utf8');
}

/**
 * @param {unknown} node
 * @param {boolean} stripDescriptions
 * @returns {unknown}
 */
function compactSchemaNode(node, stripDescriptions) {
  if (Array.isArray(node)) {
    return node.map((item) => compactSchemaNode(item, stripDescriptions));
  }
  if (!node || typeof node !== 'object') return node;
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (stripDescriptions && key === 'description') continue;
    out[key] = compactSchemaNode(value, stripDescriptions);
  }
  return out;
}

/**
 * Produce a compact copy of a tool definition while preserving all parameter
 * names, types, enums, items, and required fields.
 *
 * @template {Record<string, any>} T
 * @param {T} tool
 * @param {{ maxDescriptionChars?: number, stripPropertyDescriptions?: boolean }} [options]
 * @returns {T}
 */
export function compactToolForBudget(tool, options = {}) {
  const maxDescriptionChars = Number(options.maxDescriptionChars) > 0 ? Number(options.maxDescriptionChars) : 140;
  const stripPropertyDescriptions = options.stripPropertyDescriptions !== false;
  const rawDescription = String(tool?.description || '').replace(/\s+/g, ' ').trim();
  const description = rawDescription.length > maxDescriptionChars
    ? `${rawDescription.slice(0, Math.max(1, maxDescriptionChars - 3)).trimEnd()}...`
    : rawDescription;
  return {
    ...tool,
    description,
    inputSchema: tool?.inputSchema
      ? compactSchemaNode(tool.inputSchema, stripPropertyDescriptions)
      : { type: 'object', properties: {} },
  };
}

/**
 * @param {number} omittedCount
 */
function buildMetaTools(omittedCount) {
  const searchTool = {
    name: MCP_SEARCH_TOOL_NAME,
    description: `Search ${omittedCount} additional Cretli and external MCP tools omitted for schema budget; returns full names and parameter schemas.`,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Substring to match against tool name or description (empty lists available tools).' },
        limit: { type: 'number', description: 'Max results (default 12, max 30).' },
      },
    },
  };
  const callTool = {
    name: MCP_CALL_TOOL_NAME,
    description: 'Invoke any Cretli or external MCP tool from the full catalog by full name or unique short name (discover schemas with cretli_mcp_search).',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Tool name from cretli_mcp_search (full name or unique short suffix).' },
        arguments: { type: 'object', description: 'Arguments object matching the target tool schema.' },
      },
      required: ['name'],
    },
  };
  return [searchTool, callTool];
}

/**
 * Pack tools to fit within `budgetBytes`. Returns the original catalog when it
 * already fits; otherwise prioritizes core Cretli tools, then external MCP
 * tools, then remaining builtin tools, and appends `cretli_mcp_search` +
 * `cretli_mcp_call` whenever any tool is omitted.
 *
 * @template {Record<string, any>} T
 * @param {T[]} tools
 * @param {number} budgetBytes
 * @returns {{ tools: Record<string, any>[], omittedCount: number, totalBytes: number }}
 */
export function applyMcpToolBudget(tools, budgetBytes) {
  if (!Array.isArray(tools) || !Number.isFinite(budgetBytes) || budgetBytes <= 0) {
    return { tools: Array.isArray(tools) ? tools : [], omittedCount: 0, totalBytes: 0 };
  }
  const rawTotal = tools.reduce((sum, tool) => sum + measureToolSchemaBytes(tool), 0);
  if (rawTotal <= budgetBytes) {
    return { tools, omittedCount: 0, totalBytes: rawTotal };
  }

  /** @type {T[]} */
  const tier1 = [];
  /** @type {T[]} */
  const tier2 = [];
  /** @type {T[]} */
  const tier3 = [];
  for (const tool of tools) {
    const name = String(tool?.name || '');
    if (name.startsWith(BUILTIN_TOOL_PREFIX)) {
      const shortName = name.slice(BUILTIN_TOOL_PREFIX.length);
      if (MCP_PRIORITY_TOOLS.has(shortName)) tier1.push(tool);
      else tier3.push(tool);
    } else {
      tier2.push(tool);
    }
  }

  const probeMeta = buildMetaTools(tools.length);
  const metaReserve = probeMeta.reduce((sum, tool) => sum + measureToolSchemaBytes(tool), 0);
  const availableBudget = Math.max(0, budgetBytes - metaReserve);

  /** @type {Record<string, any>[]} */
  const packed = [];
  let usedBytes = 0;
  let omittedCount = 0;

  for (const tool of [...tier1, ...tier2, ...tier3]) {
    const compact = compactToolForBudget(tool);
    const size = measureToolSchemaBytes(compact);
    if (usedBytes + size <= availableBudget) {
      packed.push(compact);
      usedBytes += size;
    } else {
      omittedCount += 1;
    }
  }

  if (omittedCount > 0) {
    const metaTools = buildMetaTools(omittedCount);
    const metaBytes = metaTools.reduce((sum, tool) => sum + measureToolSchemaBytes(tool), 0);
    packed.push(...metaTools);
    usedBytes += metaBytes;
  }

  return { tools: packed, omittedCount, totalBytes: usedBytes };
}

/**
 * Search the full uncompacted catalog for `cretli_mcp_search`.
 *
 * @param {Record<string, any>[]} catalog
 * @param {{ query?: unknown, limit?: unknown }} [args]
 * @returns {{ totalCatalogTools: number, matched: number, tools: Array<Record<string, any>> }}
 */
export function searchMcpCatalog(catalog, args = {}) {
  const list = Array.isArray(catalog) ? catalog : [];
  const query = String(args?.query || '').trim().toLowerCase();
  const rawLimit = Number(args?.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(30, Math.floor(rawLimit)) : (query ? 12 : 25);

  if (!query) {
    return {
      totalCatalogTools: list.length,
      matched: list.length,
      tools: list.slice(0, limit).map((tool) => ({
        name: String(tool?.name || ''),
        description: String(tool?.description || '').slice(0, 160),
      })),
    };
  }

  const terms = query.split(/\s+/).filter(Boolean);
  /** @type {Array<{ score: number, tool: Record<string, any> }>} */
  const scored = [];
  for (const tool of list) {
    const name = String(tool?.name || '').toLowerCase();
    const desc = String(tool?.description || '').toLowerCase();
    const haystack = `${name} ${desc}`;
    if (!terms.every((term) => haystack.includes(term))) continue;
    let score = 0;
    if (name === query || name.endsWith(`__${query}`)) score += 100;
    else if (name.includes(query)) score += 50;
    for (const term of terms) {
      if (name.includes(term)) score += 10;
    }
    scored.push({ score, tool });
  }
  scored.sort((a, b) => b.score - a.score || String(a.tool.name).localeCompare(String(b.tool.name)));
  return {
    totalCatalogTools: list.length,
    matched: scored.length,
    tools: scored.slice(0, limit).map(({ tool }) => ({
      name: String(tool?.name || ''),
      description: String(tool?.description || ''),
      inputSchema: tool?.inputSchema || { type: 'object', properties: {} },
    })),
  };
}

/**
 * Resolve a requested tool name for `cretli_mcp_call` against the full catalog.
 * Accepts an exact full name, a builtin short name, or a unique `__<suffix>`.
 *
 * @param {Record<string, any>[]} catalog
 * @param {unknown} requestedName
 * @returns {{ ok: true, name: string } | { ok: false, error: string }}
 */
export function resolveMcpCatalogToolName(catalog, requestedName) {
  const raw = String(requestedName || '').trim();
  if (!raw) return { ok: false, error: 'Tool name is required.' };
  if (raw === MCP_SEARCH_TOOL_NAME || raw === MCP_CALL_TOOL_NAME) {
    return { ok: false, error: `Cannot invoke meta-tool ${raw} recursively.` };
  }
  const list = Array.isArray(catalog) ? catalog : [];
  const exact = list.find((tool) => tool?.name === raw);
  if (exact) return { ok: true, name: exact.name };

  const builtinCandidate = `${BUILTIN_TOOL_PREFIX}${raw}`;
  const builtinMatch = list.find((tool) => tool?.name === builtinCandidate);
  if (builtinMatch) return { ok: true, name: builtinMatch.name };

  const suffixMatches = list.filter((tool) => String(tool?.name || '').endsWith(`__${raw}`));
  if (suffixMatches.length === 1) return { ok: true, name: suffixMatches[0].name };
  if (suffixMatches.length > 1) {
    return {
      ok: false,
      error: `Ambiguous tool name "${raw}". Matches: ${suffixMatches.map((tool) => tool.name).join(', ')}`,
    };
  }
  return {
    ok: false,
    error: `Unknown tool "${raw}". Use ${MCP_SEARCH_TOOL_NAME} to find available tool names.`,
  };
}
