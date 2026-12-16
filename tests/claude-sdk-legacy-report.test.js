import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveClaudeCodeExecutable } from '../lib/claude/claude-sdk.ts';

test('Claude executable lookup skips diagnostic reports if network exclusion is unavailable', { skip: process.platform !== 'linux' }, () => {
  const flag = Object.getOwnPropertyDescriptor(process.report, 'excludeNetwork');
  const originalGetReport = process.report.getReport;
  let calls = 0;
  try {
    delete process.report.excludeNetwork;
    process.report.getReport = () => {
      calls += 1;
      throw new Error('an unsafe diagnostic report was requested');
    };
    resolveClaudeCodeExecutable();
    assert.equal(calls, 0);
  } finally {
    process.report.getReport = originalGetReport;
    if (flag) Object.defineProperty(process.report, 'excludeNetwork', flag);
  }
});
