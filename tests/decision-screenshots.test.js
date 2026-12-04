import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import {
  DECISION_SCREENSHOTS_MAX,
  resolveDecisionScreenshotFile,
  saveDecisionScreenshots,
} from '../lib/decisions/decision-screenshots.js';
import { requestDecision } from '../lib/decisions/decision-request.js';
import { closeDecisionStores } from '../lib/decisions/decision-store.js';
import { integrationContext, planApprovalContext, watcherHumanContext } from '../lib/decisions/decision-context.js';
import { DECISION_MCP_TOOLS } from '../lib/mcp/builtin/decision-tools.js';

// Minimal valid 1x1 transparent PNG.
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const TINY_PNG_BUF = Buffer.from(TINY_PNG_BASE64, 'base64');

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('saveDecisionScreenshots persists base64 and workspace path images and resolves them safely', async () => {
  const dataDir = mkTmp('cretli-dec-shot-data-');
  const workspace = mkTmp('cretli-dec-shot-ws-');
  const fileInWorkspace = path.join(workspace, 'variant-b.png');
  fs.writeFileSync(fileInWorkspace, TINY_PNG_BUF);
  const decisionId = randomUUID();
  try {
    const evidence = await saveDecisionScreenshots(dataDir, decisionId, [
      { base64: TINY_PNG_BASE64, filename: 'variant-a.png', label: 'Variant A', caption: 'Compact header', option_id: 'opt_a' },
      { path: fileInWorkspace, label: 'Variant B', option_id: 'opt_b' },
    ], { workspaceFolder: workspace, optionIds: ['opt_a', 'opt_b'] });

    assert.equal(evidence.length, 2);
    assert.equal(evidence[0].kind, 'screenshot');
    assert.equal(evidence[0].optionId, 'opt_a');
    assert.equal(evidence[0].label, 'Variant A');
    assert.equal(evidence[0].note, 'Compact header');
    assert.equal(evidence[0].screenshotUrl, `/api/decisions/${decisionId}/screenshots/${evidence[0].id}`);
    assert.equal(evidence[1].optionId, 'opt_b');

    const resolved = resolveDecisionScreenshotFile(dataDir, { id: decisionId, evidence }, evidence[0].id);
    assert.equal(resolved.mime, 'image/png');
    assert.equal(fs.existsSync(resolved.filePath), true);
    assert.deepEqual(fs.readFileSync(resolved.filePath), TINY_PNG_BUF);

    assert.throws(() => resolveDecisionScreenshotFile(dataDir, { id: decisionId, evidence }, 'not-a-uuid'));
    assert.throws(() => resolveDecisionScreenshotFile(dataDir, { id: decisionId, evidence }, randomUUID()));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('saveDecisionScreenshots rejects unknown option_id, foreign paths and excessive counts', async () => {
  const dataDir = mkTmp('cretli-dec-shot-err-data-');
  const workspace = mkTmp('cretli-dec-shot-err-ws-');
  const outside = mkTmp('cretli-dec-shot-outside-');
  const outsideFile = path.join(outside, 'secret.png');
  fs.writeFileSync(outsideFile, TINY_PNG_BUF);
  try {
    await assert.rejects(
      () => saveDecisionScreenshots(dataDir, randomUUID(), [{ base64: TINY_PNG_BASE64, option_id: 'missing' }], { workspaceFolder: workspace, optionIds: ['a', 'b'] }),
      /does not match any option/,
    );
    await assert.rejects(
      () => saveDecisionScreenshots(dataDir, randomUUID(), [{ path: outsideFile }], { workspaceFolder: workspace }),
      /inside the workspace folder/,
    );
    const tooMany = Array.from({ length: DECISION_SCREENSHOTS_MAX + 1 }, () => ({ base64: TINY_PNG_BASE64 }));
    await assert.rejects(
      () => saveDecisionScreenshots(dataDir, randomUUID(), tooMany, { workspaceFolder: workspace }),
      /at most/,
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('requestDecision stores screenshots on the created card and exposes screenshots schema in MCP tool', async () => {
  const dataDir = mkTmp('cretli-dec-req-shot-');
  const workspace = mkTmp('cretli-dec-req-ws-');
  try {
    const tool = DECISION_MCP_TOOLS.find((entry) => entry.name === 'decision_request');
    assert.ok(tool?.inputSchema?.properties?.screenshots);

    const result = await requestDecision(dataDir, {
      chatId: 'chat-1',
      workspaceFolder: workspace,
      title: 'Pick header layout',
      idempotencyKey: 'header-layout-1',
      options: [
        { id: 'compact', label: 'Compact', effect: 'Uses single-row header' },
        { id: 'spacious', label: 'Spacious', effect: 'Uses two-row header' },
      ],
      recommended: 'compact',
      why: 'Fits mobile screens better.',
      screenshots: [
        { base64: TINY_PNG_BASE64, label: 'Compact preview', option_id: 'compact' },
      ],
    });
    assert.equal(result.ok, true);
    const shot = result.decision.evidence.find((item) => item.kind === 'screenshot');
    assert.ok(shot);
    assert.equal(shot.optionId, 'compact');
    assert.equal(shot.screenshotUrl, `/api/decisions/${result.decision.id}/screenshots/${shot.id}`);
    const resolved = resolveDecisionScreenshotFile(dataDir, result.decision, shot.id);
    assert.equal(fs.existsSync(resolved.filePath), true);
  } finally {
    await closeDecisionStores();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('todo-derived decision contexts automatically include todo image attachments as screenshot evidence', () => {
  const attId = randomUUID();
  const row = {
    id: 'todo-42',
    title: 'New checkout UI',
    plan: { markdown: 'Step 1' },
    attachments: [{ id: attId, filename: 'mockup.png', mime: 'image/png', bytes: 120, width: 800, height: 600, createdAt: '2026-11-28T00:00:00Z' }],
  };
  const planCtx = planApprovalContext(row, 'rev-1');
  const intCtx = integrationContext(row);
  const humanCtx = watcherHumanContext({ message: 'Need approval', cycleId: 'c1' }, [row]);

  for (const ctx of [planCtx, intCtx, humanCtx]) {
    const shot = ctx.evidence.find((item) => item?.kind === 'screenshot');
    assert.ok(shot);
    assert.equal(shot.label, 'mockup.png');
    assert.equal(shot.screenshotUrl, `/api/todos/todo-42/attachments/${attId}`);
  }
});
