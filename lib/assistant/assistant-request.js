/** Checks of what a phone of Crejt AI sends, shared by the written and the spoken chat. */

const MAX_CHARS = 200_000;
export const MAX_SYSTEM_CHARS = 8_000;
const MAX_MESSAGES = 200;
const MAX_TOOLS = 128;
const MAX_TOOLS_CHARS = 1_000_000;
export const MAX_RESULT_CHARS = 100_000;
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** @returns {value is string} */
export const isText = (/** @type {unknown} */ value, /** @type {number} */ max) => typeof value === 'string' && value.length <= max;

/** @param {any} messages @returns {{ role: 'user' | 'assistant', content: string }[] | null} */
export function checkedMessages(messages) {
  if (!Array.isArray(messages) || messages.length > MAX_MESSAGES) return null;
  if (!messages.every((m) => (m?.role === 'user' || m?.role === 'assistant') && isText(m.content, MAX_CHARS))) return null;
  if (messages.reduce((sum, m) => sum + m.content.length, 0) > MAX_CHARS) return null;
  return messages.map(({ role, content }) => ({ role, content }));
}

/** @param {any} tools @returns {{ name: string, description: string, inputSchema: Record<string, any> }[] | null} */
export function checkedTools(tools) {
  if (!Array.isArray(tools) || tools.length > MAX_TOOLS) return null;
  const valid = tools.every((tool) => typeof tool?.name === 'string' && TOOL_NAME.test(tool.name) && isText(tool.description, 20_000)
    && tool.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema));
  if (!valid || new Set(tools.map((tool) => tool.name)).size !== tools.length || JSON.stringify(tools).length > MAX_TOOLS_CHARS) return null;
  return tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}
