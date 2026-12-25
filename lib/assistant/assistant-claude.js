/**
 * One reply of the phone assistant (Crejt AI) on a Claude subscription, through the official
 * Claude Code binary signed in on this computer. It is a chat, not an agent on this computer:
 * no built-in tools, no settings, skills or MCP servers of the host, an empty temporary working
 * directory and no stored session. The only tools are the ones the phone offers for this reply;
 * each call goes to the phone, which runs it (and asks its user) and sends back the result.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { buildClaudeProcessEnv } from '../claude/claude-api-key.ts';
import { resolveClaudeProfileContextById } from '../claude/claude-profile.ts';
import { hasClaudeSubscriptionAuth } from '../claude/claude-subscription.ts';
import { loadClaudeSdk } from '../claude/claude-sdk.ts';

const PHONE_SERVER = 'phone';
const PHONE_TOOL_PREFIX = `mcp__${PHONE_SERVER}__`;
/** A change waits for the person holding the phone. */
export const PHONE_TOOL_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_TURNS = 12;

/** @typedef {{ role: 'user' | 'assistant', content: string }} AssistantMessage */
/** @typedef {{ name: string, description: string, inputSchema: Record<string, any> }} PhoneTool */

function coded(code) {
  return Object.assign(new Error(code), { code });
}

/**
 * The earlier exchanges come from the phone, which owns the conversation. They are quoted as
 * JSON, so no text in them can pass for the current message.
 *
 * @param {AssistantMessage[]} messages the last one is the current question
 */
export function buildAssistantPrompt(messages) {
  const current = messages[messages.length - 1].content;
  const earlier = messages.slice(0, -1);
  if (!earlier.length) return current;
  return `Earlier messages of this conversation, oldest first, as JSON:\n${JSON.stringify(earlier)}\n\nReply to the current message of the user:\n${current}`;
}

/** @param {PhoneTool[]} tools @param {(name: string, args: Record<string, any>) => Promise<string>} callTool */
function createPhoneToolServer(tools, callTool) {
  const names = new Set(tools.map((tool) => tool.name));
  const server = new Server({ name: PHONE_SERVER, version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: /** @type {any} */ ({ ...tool.inputSchema, type: 'object' }),
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (!names.has(request.params.name)) return { isError: true, content: [{ type: 'text', text: 'Unknown tool' }] };
    const text = await callTool(request.params.name, request.params.arguments || {});
    return { content: [{ type: 'text', text }] };
  });
  return server;
}

/** The subscription of the chosen account; never an API key of the host. @param {string} profileId */
function subscriptionEnv(profileId) {
  const profileContext = resolveClaudeProfileContextById(profileId);
  // A pinned account that is no longer available must not fall back to the owner's login.
  if (profileId && profileContext.profileId !== profileId) throw coded('assistant-account-unavailable');
  if (profileContext.legacy && !hasClaudeSubscriptionAuth()) throw coded('assistant-account-signed-out');
  return {
    ...buildClaudeProcessEnv({ profileContext, authMode: 'subscription' }),
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    ENABLE_TOOL_SEARCH: 'false',
  };
}

/**
 * @param {{
 *   profileId: string, model: string, system: string, messages: AssistantMessage[], tools: PhoneTool[],
 *   signal: AbortSignal, onText: (delta: string) => void,
 *   callTool: (name: string, args: Record<string, any>) => Promise<string>,
 *   env?: Record<string, string | undefined>,
 * }} input
 * @returns {Promise<{ text: string, truncated: boolean }>}
 */
export async function runClaudeAssistantReply(input) {
  const env = input.env || subscriptionEnv(input.profileId);
  const sdk = await loadClaudeSdk();
  if (input.signal.aborted) throw coded('assistant-aborted');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-assistant-'));
  const abortController = new AbortController();
  const onAbort = () => abortController.abort();
  input.signal.addEventListener('abort', onAbort, { once: true });
  const allowed = new Set(input.tools.map((tool) => `${PHONE_TOOL_PREFIX}${tool.name}`));
  try {
    const query = sdk.query({
      prompt: buildAssistantPrompt(input.messages),
      options: {
        cwd: scratch,
        model: input.model,
        env,
        abortController,
        systemPrompt: input.system,
        maxTurns: MAX_TURNS,
        tools: [],
        settingSources: [],
        strictMcpConfig: true,
        persistSession: false,
        includePartialMessages: true,
        ...(input.tools.length ? {
          mcpServers: {
            [PHONE_SERVER]: {
              type: 'sdk',
              name: PHONE_SERVER,
              instance: createPhoneToolServer(input.tools, input.callTool),
              timeout: PHONE_TOOL_TIMEOUT_MS,
              alwaysLoad: true,
            },
          },
        } : {}),
        canUseTool: async (name, toolInput) => (allowed.has(name)
          ? { behavior: 'allow', updatedInput: toolInput }
          : { behavior: 'deny', message: 'This tool is not available.' }),
      },
    });
    let text = '';
    let stopReason = '';
    let finished = false;
    for await (const message of query) {
      if (message?.type === 'stream_event' && !message.parent_tool_use_id) {
        const event = message.event;
        if (event?.type === 'message_delta' && event.delta?.stop_reason) stopReason = event.delta.stop_reason;
        // Text before and after a tool call are separate paragraphs.
        const separator = event?.type === 'content_block_start' && event.content_block?.type === 'text' && text && !text.endsWith('\n') ? '\n\n' : '';
        const delta = separator || (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta' ? String(event.delta.text || '') : '');
        if (delta) {
          text += delta;
          input.onText(delta);
        }
      } else if (message?.type === 'result') {
        if (message.is_error === true || message.subtype !== 'success') {
          throw Object.assign(coded('assistant-model-failed'), { detail: String(message.result || message.subtype || '') });
        }
        finished = true;
        if (!text && typeof message.result === 'string') {
          text = message.result;
          if (text) input.onText(text);
        }
      }
    }
    if (!finished) throw coded(input.signal.aborted ? 'assistant-aborted' : 'assistant-model-failed');
    return { text, truncated: stopReason === 'max_tokens' };
  } finally {
    input.signal.removeEventListener('abort', onAbort);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
