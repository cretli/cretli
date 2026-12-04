import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveWidgetState } from '../app_front/features/chat/widgets/widgetState.js';

assert.deepEqual(resolveWidgetState('live'), { state: 'live', interactive: true, labelKey: '' });
assert.equal(resolveWidgetState(undefined).interactive, true);
for (const state of ['done', 'expired']) {
  const view = resolveWidgetState(state);
  assert.equal(view.state, state);
  assert.equal(view.interactive, false);
  assert.match(view.labelKey, /^chatWidgets\.state/);
}

// The component must apply the state to both the fallback card and registered renderers.
const source = readFileSync(new URL('../app_front/features/chat/widgets/cr-chat-widget.js', import.meta.url), 'utf8');
assert.match(source, /resolveWidgetState\(this\.item\.state\)/);
// Settled cards are inert, except types that render read-only themselves (a settled decision keeps
// its screenshots and details reachable).
assert.match(source, /const inert = !view\.interactive && !SELF_READONLY_TYPES\.has\(this\.item\.type\)/);
assert.match(source, /SELF_READONLY_TYPES = new Set\(\['decision'\]\)/);
assert.match(source, /\?inert=\$\{inert\}/);
// Fallback card, regular renderer card, and the compact + expanded result cards of a settled instance.
assert.equal((source.match(/data-state=\$\{view\.state\}/g) || []).length, 4);
console.log('chat-widgets-state: ok');
