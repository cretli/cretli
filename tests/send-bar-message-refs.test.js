import assert from 'node:assert/strict';
import test from 'node:test';
import { runRichViewScenario } from './helpers/rich-view-chromium.js';

const CHAT = '11111111-1111-4111-8111-111111111111';
const SOURCE = '22222222-2222-4222-8222-222222222222';

test('send bar preserves text and refs on false or thrown sends, then clears only sent refs', { timeout: 180_000 }, async () => {
  const { result, pageErrors } = await runRichViewScenario(async ({ viewUrl }) => {
    const { createSendBar } = await import(new URL('../features/sendBar/views/sendBar.js', viewUrl));
    const outcomes = [];
    const bar = createSendBar({
      getChatId: () => '11111111-1111-4111-8111-111111111111',
      onSend: (text) => { outcomes.push(text); return false; },
      showArrows: false,
      showStop: false,
    });
    document.body.append(bar.root);
    bar.addMessageRef({ chatId: '22222222-2222-4222-8222-222222222222', seq: 4, label: 'source' });
    bar.input.value = 'draft';
    bar.submit();
    const afterFalse = { text: bar.input.value, refs: bar.root.querySelectorAll('.send-keys-ref-chip').length };
    const original = outcomes.length;
    const throwing = createSendBar({
      getChatId: () => '11111111-1111-4111-8111-111111111112',
      onSend: () => { throw new Error('send failed'); },
      showArrows: false,
      showStop: false,
    });
    document.body.append(throwing.root);
    throwing.addMessageRef({ chatId: '22222222-2222-4222-8222-222222222222', seq: 5, label: 'throwing' });
    throwing.input.value = 'retry';
    throwing.submit();
    const afterThrow = { text: throwing.input.value, refs: throwing.root.querySelectorAll('.send-keys-ref-chip').length };
    const sent = createSendBar({
      getChatId: () => '11111111-1111-4111-8111-111111111113',
      onSend: (text) => { outcomes.push(text); return true; },
      showArrows: false,
      showStop: false,
    });
    document.body.append(sent.root);
    sent.addMessageRef({ chatId: '22222222-2222-4222-8222-222222222222', seq: 6, label: 'sent' });
    sent.addMessageRef({ chatId: '22222222-2222-4222-8222-222222222222', seq: 7, label: 'kept' });
    sent.input.value = 'go';
    sent.submit();
    return { afterFalse, afterThrow, afterSuccess: { text: sent.input.value, refs: sent.root.querySelectorAll('.send-keys-ref-chip').length }, original, outcomes };
  });
  assert.deepEqual(pageErrors, []);
  assert.equal(result.afterFalse.text, 'draft');
  assert.equal(result.afterFalse.refs, 1);
  assert.equal(result.afterThrow.text, 'retry');
  assert.equal(result.afterThrow.refs, 1);
  assert.equal(result.afterSuccess.text, '');
  assert.equal(result.afterSuccess.refs, 0);
  assert.equal(result.outcomes.length, result.original + 1);
});
