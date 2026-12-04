import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  QUICK_NEW_CHAT_PRESET_LIMIT,
  buildQuickNewChatPresets,
} from '../app_front/features/chat/quickNewChatPresets.js';

const key = (harness, model) => `${harness}\u0000${model}`;

// Order: last modal pick, then most recently used chats, then favourites; unique pairs.
assert.deepEqual(
  buildQuickNewChatPresets({
    lastExecutor: { harness: 'Claude', model: 'opus' },
    recentModels: new Map([
      [key('codex', 'gpt'), 100],
      [key('claude', 'opus'), 300],
      [key('qwen', 'coder'), 200],
    ]),
    favorites: [{ harness: 'deepseek', model: 'v4' }, { harness: 'codex', model: 'gpt' }],
  }),
  [
    { harness: 'claude', model: 'opus' },
    { harness: 'qwen', model: 'coder' },
    { harness: 'codex', model: 'gpt' },
    { harness: 'deepseek', model: 'v4' },
  ],
);

// Limit, disallowed pairs and empty models.
const many = new Map(Array.from({ length: 10 }, (_, i) => [key('claude', `m${i}`), i]));
assert.equal(buildQuickNewChatPresets({ recentModels: many }).length, QUICK_NEW_CHAT_PRESET_LIMIT);
assert.deepEqual(
  buildQuickNewChatPresets({
    lastExecutor: { harness: 'codex', model: '' },
    recentModels: many,
    isAllowed: (p) => p.model !== 'm9',
    limit: 2,
  }),
  [{ harness: 'claude', model: 'm8' }, { harness: 'claude', model: 'm7' }],
);

// A disallowed pair is skipped, not re-added later from favourites.
assert.deepEqual(
  buildQuickNewChatPresets({
    lastExecutor: { harness: 'codex', model: 'gpt' },
    favorites: [{ harness: 'codex', model: 'gpt' }, { model: 'auto' }],
    isAllowed: (p) => p.harness !== 'codex',
  }),
  [{ harness: 'sdk', model: 'auto' }],
);
assert.deepEqual(buildQuickNewChatPresets(), []);

// The header button and its menu exist in the shell with menu semantics.
const shell = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
assert.match(shell, /id="header-new-chat-btn"[^>]*aria-haspopup="menu"/);
assert.match(shell, /id="header-new-chat-items"[^>]*role="menu"/);

console.log('quick-new-chat-presets: ok');
