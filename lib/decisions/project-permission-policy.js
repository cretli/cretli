/**
 * Only server adapters can register an operation. A new entry automatically inherits
 * the human-only classification, push/gesture restrictions and dedicated-tool gate.
 * Each approval covers one proposed action, never general access to a project.
 */
const operations = {
  project_todo_start: {
    tool: 'todo_start',
    actions: ['start'],
    denied: 'denied',
    directOnly: true,
    intent: ({ subject }) => subject.start,
    validSelection: (card, body) => !card.subject.choices
      || card.subject.choices.some(row => row.id === body?.selectedTodoId),
    async apply(card, optionId, body) {
      const { resolveProjectTodoStart } = await import('./project-todo-start.js');
      return resolveProjectTodoStart(card, optionId, body?.selectedTodoId);
    },
  },
  chat_send: {
    tool: 'chat_send',
    actions: ['send', 'restore_send'],
    denied: 'cancelled',
    directOnly: false,
    intent: ({ subject, summary }) => [subject.source, subject.destination, summary],
    validSelection: () => true,
    async apply(card, optionId) {
      const { resolveChatSend } = await import('./chat-send.js');
      return resolveChatSend(card, optionId);
    },
  },
};

for (const policy of Object.values(operations)) {
  Object.freeze(policy.actions);
  Object.freeze(policy);
}
Object.freeze(operations);

export const PROJECT_PERMISSION_KINDS = Object.freeze(Object.keys(operations));

export function projectPermissionPolicy(kind) {
  return typeof kind === 'string' && Object.hasOwn(operations, kind) ? operations[kind] : null;
}

export function validProjectChoice(card, optionId, body) {
  const policy = projectPermissionPolicy(card.kind);
  return Boolean(policy && card.options.some(row => row.id === optionId)
    && (optionId === 'cancel' || (policy.actions.includes(optionId) && policy.validSelection(card, body))));
}
