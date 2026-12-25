/**
 * Todo/git agent start modals hide fields their flow never uses:
 * - Name is hidden for all todo-agent start modals (the server names those chats).
 * - Project and folder/worktree are hidden for fixed-target flows (plan review,
 *   code review, verify/smart/batch/worktree merge) and shown only when the caller
 *   opts in with `allowWorkspacePick: true`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const modalSource = fs.readFileSync(
  new URL('../app_front/features/chat/views/newChatModal.js', import.meta.url),
  'utf8',
);
const firstMessageSource = fs.readFileSync(
  new URL('../app_front/features/chat/views/newChatFirstMessage.js', import.meta.url),
  'utf8',
);
const todoStartSource = fs.readFileSync(
  new URL('../app_front/features/todo/services/todoAgentStart.js', import.meta.url),
  'utf8',
);
const harnessStatusSource = fs.readFileSync(
  new URL('../app_front/features/chat/services/newChatHarnessStatus.js', import.meta.url),
  'utf8',
);

test('syncNewChatOptionalFields hides fields and reveal buttons when hideName/hideLocation are set', () => {
  const fnStart = firstMessageSource.indexOf('export function syncNewChatOptionalFields(');
  const fnBody = firstMessageSource.slice(fnStart, fnStart + 900);
  assert.match(fnBody, /hideName = false/);
  assert.match(fnBody, /hideLocation = false/);
  assert.match(fnBody, /nameRow\.hidden = hideName \|\| nameCollapsed/);
  assert.match(fnBody, /nameButton\.hidden = hideName \|\| !nameCollapsed/);
  assert.match(fnBody, /folderRow\.hidden = hideLocation \|\| locationCollapsed/);
  assert.match(fnBody, /locationButton\.hidden = hideLocation \|\| !locationCollapsed/);
});

test('newChatModal anchors workspace and hides name/location for fixed-target or single-folder todo flows', () => {
  assert.match(
    modalSource,
    /function isNewChatWorkspaceAnchored\(\)[\s\S]*newChatModalState\.todoAgentModalSubmit && !newChatModalState\.todoAgentModalAllowWorkspacePick/,
  );
  assert.match(modalSource, /function shouldHideTodoLocationField\(\)[\s\S]*folderCount <= 1/);
  assert.match(modalSource, /syncNewChatWorkspacePicker\(isNewChatWorkspaceAnchored\(\)\)/);
  assert.match(modalSource, /const todoStart = Boolean\(newChatModalState\.todoAgentModalSubmit\);/);
  assert.match(modalSource, /const hideLocation = shouldHideTodoLocationField\(\);/);
  assert.match(modalSource, /hideName: todoStart,/);
  assert.match(modalSource, /hideLocation,/);
});

test('closeNewChatModal resets todo-agent modal overrides', () => {
  const closeBody = modalSource.slice(
    modalSource.indexOf('export function closeNewChatModal('),
    modalSource.indexOf('function restoreNewChatModalFocus('),
  );
  assert.match(closeBody, /newChatModalState\.todoAgentModalAllowWorkspacePick = false;/);
  assert.match(closeBody, /newChatModalState\.todoAgentModalHeading = '';/);
  assert.match(closeBody, /newChatModalState\.todoAgentModalSubmitLabel = '';/);
});

test('applyNewChatModalForkLabels applies todo-agent heading and submit label overrides', () => {
  const fnBody = harnessStatusSource.slice(
    harnessStatusSource.indexOf('export function applyNewChatModalForkLabels('),
    harnessStatusSource.indexOf('export function getNewChatModalSourceChat('),
  );
  assert.match(fnBody, /newChatModalState\.todoAgentModalSubmit/);
  assert.match(fnBody, /newChatModalState\.todoAgentModalHeading/);
  assert.match(fnBody, /newChatModalState\.todoAgentModalSubmitLabel/);
});

test('plan review and review pickers omit workspace pick while full/plan/start pickers opt in', () => {
  const refineBody = todoStartSource.slice(
    todoStartSource.indexOf('export function openTodoRefinePicker('),
    todoStartSource.indexOf('export function onReviewStart('),
  );
  assert.doesNotMatch(refineBody, /allowWorkspacePick:\s*true/);
  assert.match(refineBody, /allowBackground:\s*true/);
  assert.match(refineBody, /heading:\s*t\('todo\.reviewStartPlan'\)/);
  assert.match(refineBody, /\bbackground,/);

  const reviewBody = todoStartSource.slice(
    todoStartSource.indexOf('export function onReviewStart('),
    todoStartSource.indexOf('export async function startTodoReview('),
  );
  assert.doesNotMatch(reviewBody, /allowWorkspacePick:\s*true/);

  for (const fnName of ['openTodoStartPicker', 'openTodoFullPicker', 'openTodoPlanPicker']) {
    const start = todoStartSource.indexOf(`export async function ${fnName}(`);
    const slice = todoStartSource.slice(start, start + 650);
    assert.match(slice, /allowWorkspacePick:\s*true/, `${fnName} should opt in to workspace pick`);
  }
});
