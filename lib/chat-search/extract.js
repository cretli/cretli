/**
 * Pure projection of persisted chat history into bounded chat-search documents.
 *
 * Contract (chat search leaf 1):
 *  - One history record yields at most one document per role, keyed by (seq, role), so it maps 1:1 onto the
 *    `chat_doc` unique key (chat_id, seq, role).
 *  - seq 0 is reserved for chat metadata: the title document (title, title history, todo title, workspace, harness).
 *    History records start at seq 1, so a record without a valid positive seq produces nothing.
 *  - Indexed: `localUser` text, SDK `user` / `assistant` text blocks, `thinking` (event or content block), tool calls
 *    (`tool_call`, `tool_use` event or content block) as the tool name plus a fixed allow-list of string arguments.
 *  - Never indexed: tool results (`tool_result` events/blocks, `event.result`), `meta` records, usage,
 *    context usage, status and every other event type.
 *  - Limits: general text 8 KiB, thinking 4 KiB, tool documents 512 characters.
 *
 * No I/O, no clock, no ids: the same input always yields the same output.
 */
export const CHAT_SEARCH_TEXT_LIMIT = 8 * 1024;
export const CHAT_SEARCH_THINKING_LIMIT = 4 * 1024;
export const CHAT_SEARCH_TOOL_LIMIT = 512;
export const CHAT_SEARCH_ROLES = Object.freeze(['title', 'user', 'assistant', 'thinking', 'tool']);
export const CHAT_SEARCH_TITLE_SEQ = 0;

/** Tool arguments worth searching; free-form payloads (file contents, patches) are deliberately left out. */
export const CHAT_SEARCH_TOOL_ARG_KEYS = Object.freeze([
  'command', 'file_path', 'path', 'query', 'pattern', 'url', 'title', 'description', 'subagent_type',
]);

const ROLE_LIMITS = Object.freeze({
  title: CHAT_SEARCH_TEXT_LIMIT,
  user: CHAT_SEARCH_TEXT_LIMIT,
  assistant: CHAT_SEARCH_TEXT_LIMIT,
  thinking: CHAT_SEARCH_THINKING_LIMIT,
  tool: CHAT_SEARCH_TOOL_LIMIT,
});

/** @param {unknown} v @returns {v is Record<string, any>} */
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

/** Collapse whitespace and cut to the role limit (by UTF-16 units, never splitting a surrogate pair). */
function bounded(value, limit) {
  let text = String(value ?? '').replace(/\s+/gu, ' ').trim();
  if (text.length > limit) {
    text = text.slice(0, limit);
    const last = text.charCodeAt(text.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
  }
  return text;
}

/** @param {Record<string, any>} tool @returns {string} */
function toolSummary(tool) {
  const name = [tool.name, tool.toolName, tool.tool].find((v) => typeof v === 'string' && v.trim()) || '';
  const args = [tool.args, tool.arguments, tool.input].find(isObj) || {};
  const selected = CHAT_SEARCH_TOOL_ARG_KEYS.flatMap((key) => (typeof args[key] === 'string' && args[key].trim() ? [`${key}: ${args[key]}`] : []));
  return [name, ...selected].join(' ');
}

/**
 * Split SDK message content into per-role fragments. Only `text`, `thinking` and `tool_use` blocks count;
 * `tool_result`, images and unknown blocks are skipped.
 *
 * @param {unknown} content
 * @param {'user' | 'assistant'} textRole
 * @param {(role: string, text: string) => void} push
 */
function collectContent(content, textRole, push) {
  if (typeof content === 'string') { push(textRole, content); return; }
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (typeof block === 'string') { push(textRole, block); continue; }
    if (!isObj(block)) continue;
    const type = block.type ?? 'text';
    if (type === 'text' && typeof block.text === 'string') push(textRole, block.text);
    else if (type === 'thinking') push('thinking', typeof block.thinking === 'string' ? block.thinking : block.text);
    else if (type === 'tool_use') push('tool', toolSummary(block));
  }
}

/**
 * @param {Record<string, any>} event SDK event
 * @param {(role: string, text: string) => void} push
 */
function collectSdkEvent(event, push) {
  const type = event.type;
  if (type === 'user' || type === 'assistant') {
    if (typeof event.text === 'string') push(type, event.text);
    const message = isObj(event.message) ? event.message : null;
    if (message) {
      if (typeof message.text === 'string') push(type, message.text);
      collectContent(message.content, type, push);
    } else if (event.content !== undefined) {
      collectContent(event.content, type, push);
    }
    return;
  }
  if (type === 'thinking') { push('thinking', event.text ?? event.thinking); return; }
  if (type === 'tool_call' || type === 'tool_use') push('tool', toolSummary(event));
  // Everything else (tool_result, result, usage, context_usage, status, system, meta, ...) is not searchable.
}

/** @param {unknown} entry @returns {number | null} */
function readSeq(entry) {
  if (!isObj(entry)) return null;
  const seq = entry.seq;
  return Number.isSafeInteger(seq) && seq >= 0 ? seq : null;
}

/**
 * The seq-0 metadata document of a chat.
 *
 * @param {Record<string, any> | null | undefined} chat
 * @returns {Array<{ seq: number, role: 'title', text: string, createdAt: string }>}
 */
export function extractChatTitleDocuments(chat) {
  if (!isObj(chat)) return [];
  const history = Array.isArray(chat.titleHistory) ? chat.titleHistory : [];
  const parts = [chat.title, ...history.map((h) => (isObj(h) ? h.title : h)), chat.todoTitle, chat.workspace, chat.harness]
    .filter((v) => typeof v === 'string' && v.trim());
  const text = bounded([...new Set(parts)].join('\n'), ROLE_LIMITS.title);
  if (!text) return [];
  return [{ seq: CHAT_SEARCH_TITLE_SEQ, role: 'title', text, createdAt: typeof chat.createdAt === 'string' ? chat.createdAt : '' }];
}

/**
 * Documents of one history entry. Accepts the persisted envelope `{ seq, rec }` or a record carrying `seq` itself.
 * seq 0 yields the chat title document (from `chat`).
 *
 * @param {unknown} entry
 * @param {Record<string, any>} [chat]
 * @returns {Array<{ seq: number, role: string, text: string, createdAt: string }>}
 */
export function extractChatSearchDocuments(entry, chat = {}) {
  const seq = readSeq(entry);
  if (seq === null) return [];
  if (seq === CHAT_SEARCH_TITLE_SEQ) return extractChatTitleDocuments(chat);
  const env = /** @type {Record<string, any>} */ (entry);
  const rec = isObj(env.rec) ? env.rec : env;
  const createdAt = typeof rec.createdAt === 'string' ? rec.createdAt : (typeof env.createdAt === 'string' ? env.createdAt : '');

  /** @type {Map<string, string[]>} */
  const fragments = new Map();
  const push = (role, value) => {
    if (typeof value !== 'string' || !value.trim()) return;
    const list = fragments.get(role) || [];
    list.push(value);
    fragments.set(role, list);
  };

  if (rec.kind === 'localUser') push('user', rec.text);
  else if (rec.kind === 'sdk' && isObj(rec.event)) collectSdkEvent(rec.event, push);
  // `meta` records and unknown kinds are never indexed.

  const docs = [];
  for (const role of CHAT_SEARCH_ROLES) {
    const list = fragments.get(role);
    if (!list) continue;
    const text = bounded(list.join('\n'), ROLE_LIMITS[role]);
    if (text) docs.push({ seq, role, text, createdAt });
  }
  return docs;
}
