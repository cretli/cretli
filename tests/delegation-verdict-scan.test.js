import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDelegationVerdict } from '../lib/delegation-verdict.js';

test('verdict lines are found wherever they are in a report', () => {
  const cases = [
    ['', 'unspecified'],
    ['no keyword here', 'unspecified'],
    ['VERDICT: PASS', 'PASS'],
    ['text\r\n  verdict:fail \r\nmore', 'FAIL'],
    ['the VERDICT: PASS is inside a sentence', 'unspecified'],
    ['a verdict about the verdict\nVERDICT: BLOCKED\n', 'BLOCKED'],
    ['VERDICT: PASS\ntext\nVERDICT: PASS', 'PASS'],
    ['VERDICT: PASS\nVERDICT: FAIL', 'conflict'],
    ['VERDICT:\nPASS', 'unspecified'],
    ['VERDICT: PASS verdict', 'unspecified'],
    ['done. TASK: review VERDICT: FAIL', 'FAIL'],
    ['```findings-json\nVERDICT: FAIL\n```\nVERDICT: PASS', 'PASS'],
  ];
  for (const [text, expected] of cases) assert.equal(parseDelegationVerdict(text), expected, JSON.stringify(text));
});
