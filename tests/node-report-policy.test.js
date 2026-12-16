import assert from 'node:assert/strict';
import test from 'node:test';
import { excludeNetworkFromDiagnosticReports } from '../lib/server-health/node-report-policy.js';

test('diagnostic report policy enables network exclusion during module evaluation', async () => {
  const original = process.report.excludeNetwork;
  try {
    process.report.excludeNetwork = false;
    await import('../lib/server-health/node-report-policy.js?boot-policy-test');
    assert.equal(process.report.excludeNetwork, true);
  } finally {
    process.report.excludeNetwork = original;
  }
});

test('diagnostic report policy tolerates older and read-only report objects', () => {
  assert.equal(excludeNetworkFromDiagnosticReports({}), false);
  const readOnly = Object.freeze({ excludeNetwork: false });
  assert.equal(excludeNetworkFromDiagnosticReports(readOnly), false);
  const report = { excludeNetwork: false };
  assert.equal(excludeNetworkFromDiagnosticReports(report), true);
  assert.equal(report.excludeNetwork, true);
});
