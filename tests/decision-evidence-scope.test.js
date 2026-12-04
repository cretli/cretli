import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { scopeEvidenceUrls } from '../lib/decisions/decision-continuation.js';

// An <img> sends no workspace header: a screenshot of a card from another project must carry its folder.
test('scopeEvidenceUrls pins same-origin API image URLs to the card workspace', () => {
  const evidence = [
    { kind: 'screenshot', screenshotUrl: '/api/decisions/d1/screenshots/s1' },
    { kind: 'image', imageUrl: '/api/todos/t1/attachments/a1?x=1' },
    { kind: 'image', imageUrl: 'https://example.com/a.png' },
    { kind: 'screenshot', screenshotUrl: '/api/decisions/d1/screenshots/s2?workspaceFolder=%2Fother' },
    'plain note',
  ];
  const out = scopeEvidenceUrls(evidence, '/work/my app');
  assert.equal(out[0].screenshotUrl, '/api/decisions/d1/screenshots/s1?workspaceFolder=%2Fwork%2Fmy%20app');
  assert.equal(out[1].imageUrl, '/api/todos/t1/attachments/a1?x=1&workspaceFolder=%2Fwork%2Fmy%20app');
  assert.equal(out[2].imageUrl, 'https://example.com/a.png');
  assert.equal(out[3].screenshotUrl, '/api/decisions/d1/screenshots/s2?workspaceFolder=%2Fother');
  assert.equal(out[4], 'plain note');
  assert.equal(evidence[0].screenshotUrl, '/api/decisions/d1/screenshots/s1', 'stored card is not mutated');
  assert.equal(scopeEvidenceUrls(evidence, ''), evidence);
});
