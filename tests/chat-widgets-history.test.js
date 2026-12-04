import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderMarkdownSource } from '../app_front/features/chat/history/services/markdownEngine.js';

const id = '550e8400-e29b-41d4-a716-446655440000';
// The marker must survive markdown as a standalone text node line so replaceWidgetMarkers can find it.
assert.match(renderMarkdownSource(`cretli-widget id=${id}`), new RegExp(`cretli-widget id=${id}`));
assert.match(renderMarkdownSource('cretli-ref todo=todo-123'), /cretli-ref todo=todo-123/);

// The real rendering paths convert markers to cr-chat-widget hosts (assistant text and tool results).
const stream = readFileSync(new URL('../app_front/features/chat/history/services/streamBlocks.js', import.meta.url), 'utf8');
const tools = readFileSync(new URL('../app_front/features/chat/history/views/toolBlocks.js', import.meta.url), 'utf8');
assert.match(stream, /import \{ replaceChatWidgetMarkers \} from '\.\.\/\.\.\/widgets\/widgetMarkers\.js'/);
assert.match(stream, /replaceChatWidgetMarkers\(mdHost, chat\?\.id\)/);
assert.match(tools, /appendChatWidgetMarkers\(body, primaryOutput, rv\.chat\?\.id\)/);
assert.match(tools, /cretli-widget\\s\+id=/);
console.log('chat-widgets-history: ok');
