import test from 'node:test';
import assert from 'node:assert/strict';
import { installOpenCodeInteractive } from '../app_front/features/chat/history/views/openCodeInteractive.js';

/** @param {{ requestId: string, classes?: string[] }} spec */
function fakeCard({ requestId, classes = [] }) {
  return { dataset: { requestId }, classList: { contains: (name) => classes.includes(name) } };
}

function fakeView(cards) {
  const created = [];
  const rv = {
    stream: { querySelectorAll: () => cards },
    realStream: null,
    openCodeQuestionByRequestId: new Map(),
    openCodePermissionByRequestId: new Map(),
    stopTimeoutProgressSeries: () => {},
    createSdkBlock: (opts) => { created.push(opts); throw new Error('no second card expected'); },
  };
  installOpenCodeInteractive(/** @type {any} */ (rv));
  return { rv, created };
}

const event = { type: 'opencode_question', requestId: 'q-1', questions: [{ question: 'When?', options: [{ label: 'Monday' }] }] };

test('a replayed question already answered in the history is not drawn again below later replies', () => {
  const answered = fakeCard({ requestId: 'q-1', classes: ['sdk-rich-opencode-question--resolved', 'sdk-rich-opencode-question--answered'] });
  const { rv, created } = fakeView([answered]);
  rv.renderOpenCodeQuestion(event);
  assert.equal(created.length, 0);
  assert.equal(rv.openCodeQuestionByRequestId.has('q-1'), false, 'an answered card is not re-registered as open');
});

test('a replayed question that is still open re-uses its card in place', () => {
  const open = fakeCard({ requestId: 'q-1' });
  const { rv, created } = fakeView([open]);
  rv.renderOpenCodeQuestion(event);
  assert.equal(created.length, 0);
  assert.equal(rv.openCodeQuestionByRequestId.get('q-1'), open);
});
