import assert from 'node:assert/strict';
import { BASE, SAFE_MODE, autoRoute, canApplyAutoMode, draftAfterFolderChange, draftAfterPackageChange, initialDraft, isBroadAutoMode, resetDraftForTarget } from '../app_front/features/devices/playAutoDraft.js';
import { PLAY_AUTO_WIDGET_MODES } from '../lib/chat-widgets/types/settings.js';
import { AUTO_MODES } from '../lib/android/play/auto-approve.js';

// Every mode the owner route accepts is proposable, and the 5 s preparation is the only non-broad one.
for (const mode of AUTO_MODES) assert.ok(PLAY_AUTO_WIDGET_MODES.includes(mode), `widget mode list misses ${mode}`);
assert.equal(isBroadAutoMode('prepare5s'), false);
for (const mode of ['30m', '1h', '4h', 'eod', 'permanent']) assert.equal(isBroadAutoMode(mode), true, mode);

// A broader mode sends no PUT without the extra confirmation.
const draft = { packageName: 'com.example.app', mode: 'permanent', confirmed: false, worktrees: false };
assert.equal(canApplyAutoMode(draft), false);
assert.equal(canApplyAutoMode({ ...draft, confirmed: true }), true);
assert.equal(canApplyAutoMode({ ...draft, mode: 'prepare5s' }), true);
assert.equal(canApplyAutoMode({ ...draft, mode: 'prepare5s', packageName: '' }), false);
assert.equal(canApplyAutoMode({ ...draft, mode: 'forever', confirmed: true }), false);

// Changing the package or folder returns to the safe mode and clears worktree and confirmation.
assert.deepEqual(resetDraftForTarget({ packageName: 'com.example.other', mode: 'permanent', confirmed: true, worktrees: true }),
  { packageName: 'com.example.other', mode: SAFE_MODE, confirmed: false, worktrees: false });

// The helpers the card calls on field edits: package and folder changes both reset mode and confirmation.
const broad = { packageName: 'com.example.app', mode: 'permanent', confirmed: true, worktrees: true };
assert.deepEqual(draftAfterPackageChange(broad, 'com.example.other'), { packageName: 'com.example.other', mode: SAFE_MODE, confirmed: false, worktrees: false });
assert.equal(draftAfterPackageChange(broad, 'com.example.app'), broad);
assert.deepEqual(draftAfterFolderChange(broad, '/a', '/b'), { packageName: 'com.example.app', mode: SAFE_MODE, confirmed: false, worktrees: false });
assert.equal(draftAfterFolderChange(broad, '/a', '/a'), broad);
assert.equal(canApplyAutoMode(draftAfterFolderChange(broad, '/a', '/b')), true);
assert.equal(draftAfterFolderChange(broad, '/a', '/b').mode, 'prepare5s');

// A mounted proposal never starts confirmed; unknown modes fall back to the safe one.
assert.deepEqual(initialDraft({ packageName: 'com.crejt.shot', mode: 'permanent' }), { packageName: 'com.crejt.shot', mode: 'permanent', confirmed: false, worktrees: false });
assert.equal(canApplyAutoMode(initialDraft({ packageName: 'com.crejt.shot', mode: 'permanent' })), false);
assert.equal(initialDraft({ packageName: 'x', mode: 'forever' }).mode, SAFE_MODE);
assert.equal(initialDraft().confirmed, false);

// Every request is scoped to the chat of the card.
assert.equal(autoRoute('', 'chat-1', { packageName: 'com.example.app' }), `${BASE}?packageName=com.example.app&chatId=chat-1`);
assert.equal(autoRoute('/build-folders', 'chat 2'), `${BASE}/build-folders?chatId=chat+2`);
console.log('play-auto-card: ok');
