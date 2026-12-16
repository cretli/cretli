import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWorkspaceWatcherCyclePromptPlan } from '../lib/workspace-watcher-prompt.js';
import { buildScoutPrompt, buildScoutPromptForProfile } from '../lib/workspace-watcher-scout.js';
import { getScoutTemplate } from '../lib/workspace-scout-templates.js';
import { PLAN_EFFECT_PROMPT } from '../lib/plan-effect-prompt.ts';

test('planner and both Scout submission prompts require the shared Effect contract', () => {
  assert.match(PLAN_EFFECT_PROMPT, /## Effect/);
  for (const label of ['Area:', 'Change:', 'Risk:', 'Dotyczy:', 'Zmieni:', 'Może zepsuć:']) assert.ok(PLAN_EFFECT_PROMPT.includes(label));
  assert.match(PLAN_EFFECT_PROMPT, /refactor.*behavior stays unchanged/);
  const { prompt } = buildWorkspaceWatcherCyclePromptPlan({
    workspaceFolder: '/w', watcher: { policy: {} }, decision: { planOnly: true },
    todo: { id: 'todo', title: 'Saving' }, cycleId: 'cycle',
    orchestrator: { harness: 'codex', model: 'm', source: 'test' },
  });
  assert.ok(prompt.includes(PLAN_EFFECT_PROMPT));
  assert.ok(buildScoutPrompt({ workspaceFolder: '/w' }).includes(PLAN_EFFECT_PROMPT));
  assert.ok(buildScoutPromptForProfile({ id: 'custom', instructions: 'Inspect saving.' }, { workspaceFolder: '/w' }).includes(PLAN_EFFECT_PROMPT));
  assert.ok(getScoutTemplate('general').instructions.includes(PLAN_EFFECT_PROMPT));
});
