/**
 * Tests for the slim per-turn prompt decoration: pure decision core, the
 * stateful integration through `applyHarnessOutboundPrompt`, the session-reset
 * hook through the context-restart ledger, and the opt-in measurement log.
 */

import { removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import test, { after } from 'node:test';
import {
  PROMPT_DECORATION_BLOCK,
  PROMPT_DECORATION_DELTA_HINT,
  PROMPT_DECORATION_STATIC_MODE,
  decidePromptDecoration,
  estimatePromptTokens,
  hashPromptContent,
  logPromptDecorationMeasurement,
  resetPromptDecorationStatesForTests,
} from '../lib/sdk/prompt-decoration.ts';
import {
  applyHarnessOutboundPrompt,
  applySdkHarnessOutboundPrompt,
  decorateHarnessPrompt,
  HARNESS_ASK_MODE_HINT,
  HARNESS_PLAN_MODE_HINT,
} from '../lib/sdk/harness-plan-prompt.ts';
import {
  getContextRestartForChat,
  resetContextRestartsForTests,
  recordContextRestart,
} from '../lib/usage/context-restarts.ts';
import { noteQwenSessionIdentity } from '../harnesses/qwen/qwen-agent-ws.js';

const RULE_BODY = 'Keep workspace rules in mind for this test.';

after(() => {
  removeIsolatedDataDir();
});

/**
 * Temp workspace with one alwaysApply rule so the static block is non-empty.
 * @returns {{ root: string, writeRule: (body: string) => void, cleanup: () => void }}
 */
function makeRuleWorkspace() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cr-prompt-decoration-'));
  mkdirSync(path.join(root, '.cursor', 'rules'), { recursive: true });
  const rulePath = path.join(root, '.cursor', 'rules', 'always.mdc');
  const writeRule = (body) => {
    writeFileSync(rulePath, `---\nalwaysApply: true\n---\n${body}\n`, 'utf8');
  };
  writeRule(RULE_BODY);
  return {
    root,
    writeRule,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('hashPromptContent is deterministic and empty-safe', async () => {
  assert.equal(hashPromptContent(''), '0');
  assert.equal(hashPromptContent(null), '0');
  assert.equal(hashPromptContent('abc'), hashPromptContent('abc'));
  assert.notEqual(hashPromptContent('abc'), hashPromptContent('abd'));
  assert.ok(estimatePromptTokens('12345678') === 2);
  assert.equal(estimatePromptTokens(''), 0);
  assert.equal(estimatePromptTokens('abcd efgh'), 3); // ceil(9 / 4), specified independently of the helper
  assert.equal(estimatePromptTokens('a'), 1);
  const src = readFileSync(new URL('../lib/sdk/prompt-decoration.ts', import.meta.url), 'utf8');
  assert.match(src, /import \{ estimateTokensFromText \} from '\.\/sdk-context-advisory\.ts'/);
  assert.doesNotMatch(src, /\.length\s*\/\s*4/);
});

test('first turn of a session emits the full static block and live volatile blocks', async () => {
  const decision = decidePromptDecoration(null, {
    sessionKey: 's1',
    staticBlock: 'STATIC-BLOCK',
    volatile: {
      [PROMPT_DECORATION_BLOCK.MODE_HINT]: 'PLAN-HINT',
      [PROMPT_DECORATION_BLOCK.DELEGATION_REPORTS]: 'REPORT-A',
    },
  });
  assert.equal(decision.staticIncluded, true);
  assert.equal(decision.staticDeltaIncluded, false);
  assert.ok(decision.parts.includes('STATIC-BLOCK'));
  assert.ok(decision.parts.includes('PLAN-HINT'));
  assert.ok(decision.parts.includes('REPORT-A'));
  assert.equal(decision.state.turns, 1);
  assert.ok(decision.measurement.omittedTokens === 0);
});

test('second turn with unchanged content carries only the short delta', async () => {
  const bigStaticBlock = 'STATIC-RULE-LINE\n'.repeat(40);
  const first = decidePromptDecoration(null, {
    staticMode: PROMPT_DECORATION_STATIC_MODE.DEDUPE, sessionKey: 's1',
    staticBlock: bigStaticBlock,
    volatile: { [PROMPT_DECORATION_BLOCK.CHAT_PLAN]: 'PLAN-BODY' },
  });
  const second = decidePromptDecoration(first.state, {
    staticMode: PROMPT_DECORATION_STATIC_MODE.DEDUPE, sessionKey: 's1',
    staticBlock: bigStaticBlock,
    volatile: { [PROMPT_DECORATION_BLOCK.CHAT_PLAN]: 'PLAN-BODY' },
  });
  assert.equal(second.staticIncluded, false);
  assert.equal(second.staticDeltaIncluded, true);
  assert.deepEqual(second.parts, [PROMPT_DECORATION_DELTA_HINT]);
  assert.equal(second.measurement.omittedTokens > 0, true);
  assert.equal(second.state.turns, 2);
});

test('changed static hash re-sends the whole block', async () => {
  const first = decidePromptDecoration(null, { sessionKey: 's1', staticBlock: 'STATIC-ONE' });
  const changed = decidePromptDecoration(first.state, { sessionKey: 's1', staticBlock: 'STATIC-TWO' });
  assert.equal(changed.staticIncluded, true);
  assert.ok(changed.parts.includes('STATIC-TWO'));
  assert.equal(changed.parts.includes(PROMPT_DECORATION_DELTA_HINT), false);
});

test('a new delegation report is included once and not repeated', async () => {
  const first = decidePromptDecoration(null, {
    sessionKey: 's1',
    staticBlock: 'STATIC',
    volatile: { [PROMPT_DECORATION_BLOCK.MODE_HINT]: 'MODE' },
  });
  const withReport = decidePromptDecoration(first.state, {
    sessionKey: 's1',
    staticBlock: 'STATIC',
    volatile: {
      [PROMPT_DECORATION_BLOCK.MODE_HINT]: 'MODE',
      [PROMPT_DECORATION_BLOCK.DELEGATION_REPORTS]: 'REPORT-A',
    },
  });
  assert.ok(withReport.parts.includes('REPORT-A'));
  const repeated = decidePromptDecoration(withReport.state, {
    sessionKey: 's1',
    staticBlock: 'STATIC',
    volatile: {
      [PROMPT_DECORATION_BLOCK.MODE_HINT]: 'MODE',
      [PROMPT_DECORATION_BLOCK.DELEGATION_REPORTS]: 'REPORT-A',
    },
  });
  assert.equal(repeated.parts.includes('REPORT-A'), false);
});

test('a changed delegation report replaces the previous one', async () => {
  const first = decidePromptDecoration(null, {
    sessionKey: 's1',
    volatile: { [PROMPT_DECORATION_BLOCK.DELEGATION_REPORTS]: 'REPORT-A' },
  });
  const changed = decidePromptDecoration(first.state, {
    sessionKey: 's1',
    volatile: { [PROMPT_DECORATION_BLOCK.DELEGATION_REPORTS]: 'REPORT-B' },
  });
  assert.equal(changed.parts.includes('REPORT-A'), false);
  assert.ok(changed.parts.includes('REPORT-B'));
});

test('a new session identity resets the state and re-sends the full block', async () => {
  const first = decidePromptDecoration(null, { sessionKey: 'session-1', staticBlock: 'STATIC' });
  const same = decidePromptDecoration(first.state, { sessionKey: 'session-1', staticBlock: 'STATIC' });
  const reset = decidePromptDecoration(same.state, { sessionKey: 'session-2', staticBlock: 'STATIC' });
  assert.equal(reset.staticIncluded, true);
  assert.ok(reset.parts.includes('STATIC'));
  assert.equal(reset.state.turns, 1);
});

test('mode hints still follow Plan -> Agent -> Plan transitions', async () => {
  const plan = decidePromptDecoration(null, {
    sessionKey: 'm1',
    staticBlock: 'STATIC',
    volatile: { [PROMPT_DECORATION_BLOCK.MODE_HINT]: 'PLAN-HINT' },
  });
  assert.ok(plan.parts.includes('PLAN-HINT'));
  const agent = decidePromptDecoration(plan.state, {
    sessionKey: 'm1',
    staticBlock: 'STATIC',
    volatile: { [PROMPT_DECORATION_BLOCK.MODE_HINT]: '' },
  });
  assert.equal(agent.parts.includes('PLAN-HINT'), false);
  const planAgain = decidePromptDecoration(agent.state, {
    sessionKey: 'm1',
    staticBlock: 'STATIC',
    volatile: { [PROMPT_DECORATION_BLOCK.MODE_HINT]: 'PLAN-HINT' },
  });
  assert.ok(planAgain.parts.includes('PLAN-HINT'));
});

test('an active plan-mode hint is re-emitted on every unchanged turn', async () => {
  const first = decidePromptDecoration(null, {
    staticMode: PROMPT_DECORATION_STATIC_MODE.DEDUPE, sessionKey: 'm-plan',
    staticBlock: 'STATIC',
    volatile: { [PROMPT_DECORATION_BLOCK.MODE_HINT]: 'PLAN-HINT' },
  });
  assert.ok(first.parts.includes('PLAN-HINT'));
  const second = decidePromptDecoration(first.state, {
    staticMode: PROMPT_DECORATION_STATIC_MODE.DEDUPE, sessionKey: 'm-plan',
    staticBlock: 'STATIC',
    volatile: { [PROMPT_DECORATION_BLOCK.MODE_HINT]: 'PLAN-HINT' },
  });
  const third = decidePromptDecoration(second.state, {
    staticMode: PROMPT_DECORATION_STATIC_MODE.DEDUPE, sessionKey: 'm-plan',
    staticBlock: 'STATIC',
    volatile: { [PROMPT_DECORATION_BLOCK.MODE_HINT]: 'PLAN-HINT' },
  });
  assert.ok(second.parts.includes('PLAN-HINT'));
  assert.ok(third.parts.includes('PLAN-HINT'));
  // Only the static block is deduped; the safety hint stays.
  assert.equal(second.staticIncluded, false);
  assert.deepEqual(second.parts, [PROMPT_DECORATION_DELTA_HINT, 'PLAN-HINT']);
});

test('an active ask-mode hint is re-emitted on every unchanged turn', async () => {
  const first = decidePromptDecoration(null, {
    sessionKey: 'm-ask',
    staticBlock: 'STATIC',
    volatile: { [PROMPT_DECORATION_BLOCK.MODE_HINT]: 'ASK-HINT' },
  });
  const second = decidePromptDecoration(first.state, {
    sessionKey: 'm-ask',
    staticBlock: 'STATIC',
    volatile: { [PROMPT_DECORATION_BLOCK.MODE_HINT]: 'ASK-HINT' },
  });
  assert.ok(first.parts.includes('ASK-HINT'));
  assert.ok(second.parts.includes('ASK-HINT'));
});

test('staticMode always re-emits the full static block on an unchanged turn', async () => {
  const first = decidePromptDecoration(null, {
    sessionKey: 'always-1',
    staticBlock: 'STATIC',
    staticMode: PROMPT_DECORATION_STATIC_MODE.ALWAYS,
  });
  const second = decidePromptDecoration(first.state, {
    sessionKey: 'always-1',
    staticBlock: 'STATIC',
    staticMode: PROMPT_DECORATION_STATIC_MODE.ALWAYS,
  });
  assert.equal(first.staticIncluded, true);
  assert.equal(second.staticIncluded, true);
  assert.equal(second.staticDeltaIncluded, false);
  assert.ok(second.parts.includes('STATIC'));
  assert.equal(second.measurement.staticMode, PROMPT_DECORATION_STATIC_MODE.ALWAYS);
});

test('decorateHarnessPrompt repeats plan/ask hints every turn while the mode is active', async () => {
  const workspace = makeRuleWorkspace();
  resetContextRestartsForTests();
  resetPromptDecorationStatesForTests();
  try {
    const planRoom = {
      chatId: 'chat-plan-hint',
      sessionKey: 'chat-plan-hint-session',
      cwd: workspace.root,
      sdkMode: 'plan',
    };
    const planFirst = await decorateHarnessPrompt(planRoom, 'one', 'codex');
    const planSecond = await decorateHarnessPrompt(planRoom, 'two', 'codex');
    assert.ok(planFirst.includes(HARNESS_PLAN_MODE_HINT));
    assert.ok(planSecond.includes(HARNESS_PLAN_MODE_HINT));
    // Fallback delivery: the static block goes out every turn, not only the hint.
    assert.match(planSecond, /WORKSPACE CURSOR RULES/);

    const askRoom = {
      chatId: 'chat-ask-hint',
      sessionKey: 'chat-ask-hint-session',
      cwd: workspace.root,
      sdkMode: 'ask',
    };
    const askFirst = await decorateHarnessPrompt(askRoom, 'one', 'codex');
    const askSecond = await decorateHarnessPrompt(askRoom, 'two', 'codex');
    assert.ok(askFirst.includes(HARNESS_ASK_MODE_HINT));
    assert.ok(askSecond.includes(HARNESS_ASK_MODE_HINT));
  } finally {
    workspace.cleanup();
  }
});

test('all chat harnesses get the decision widget flow without project rules, including follow-ups', () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'decision-prompt-'));
  try {
    for (const transport of ['sdk', 'codex', 'claude', 'opencode', 'qwen', 'deepseek', 'openrouter',
      'antigravity', 'codebuddy', 'mimo', 'mistral', 'zai']) {
      const decorate = transport === 'sdk' ? applySdkHarnessOutboundPrompt : applyHarnessOutboundPrompt;
      for (const mode of ['agent', 'plan', 'ask']) {
        const input = {
          cwd, transport, mode, skipPlanHint: transport === 'opencode',
          sessionKey: `decision-prompt-${transport}-${mode}#g0`,
          staticMode: PROMPT_DECORATION_STATIC_MODE.DEDUPE,
        };
        for (const text of ['[Screenshot: example.jpg]', 'Continue']) {
          const prompt = decorate(text, input);
          assert.equal(prompt.split('In direct Cretli chats').length, 2, input.sessionKey);
          assert.match(prompt, /decision_request.*widget_show.*cretli-widget id=/);
          assert.match(prompt, /Wait for the answer.*Preserve dedicated plan, todo and permission flows/);
          if (transport === 'sdk' || transport === 'opencode') {
            assert.ok(!prompt.includes(HARNESS_PLAN_MODE_HINT) && !prompt.includes(HARNESS_ASK_MODE_HINT));
          }
        }
      }
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('qwen records a context restart when the CLI session identity changes', async () => {
  resetContextRestartsForTests();
  const room = { chatId: 'chat-qwen-identity' };
  noteQwenSessionIdentity(room, 'qwen-session-a');
  assert.equal(getContextRestartForChat('chat-qwen-identity'), null);
  noteQwenSessionIdentity(room, 'qwen-session-a');
  assert.equal(getContextRestartForChat('chat-qwen-identity'), null);
  noteQwenSessionIdentity(room, 'qwen-session-b');
  const entry = getContextRestartForChat('chat-qwen-identity');
  assert.equal(entry.count, 1);
  assert.equal(entry.byReason.session_drop, 1);
});

test('qwen keeps delivering the full static block every turn across a session identity change', async () => {
  const workspace = makeRuleWorkspace();
  resetContextRestartsForTests();
  resetPromptDecorationStatesForTests();
  try {
    const room = {
      chatId: 'chat-qwen-deco',
      sessionKey: 'chat-qwen-deco-session',
      cwd: workspace.root,
      sdkMode: 'agent',
    };
    const first = await decorateHarnessPrompt(room, 'one', 'qwen');
    assert.match(first, /WORKSPACE CURSOR RULES/);
    noteQwenSessionIdentity(room, 'qwen-a');
    const second = await decorateHarnessPrompt(room, 'two', 'qwen');
    // No retention proof for qwen: delivery stays on every turn.
    assert.match(second, /WORKSPACE CURSOR RULES/);
    // A rebuilt CLI session drops the earlier copy; the block is still there.
    noteQwenSessionIdentity(room, 'qwen-b');
    const third = await decorateHarnessPrompt(room, 'three', 'qwen');
    assert.match(third, /WORKSPACE CURSOR RULES/);
  } finally {
    workspace.cleanup();
  }
});

test('openrouter and mistral re-emit the static block every turn (no session identity)', async () => {
  const workspace = makeRuleWorkspace();
  resetContextRestartsForTests();
  resetPromptDecorationStatesForTests();
  try {
    for (const transport of ['openrouter', 'mistral']) {
      const room = {
        chatId: `chat-${transport}-always`,
        sessionKey: `chat-${transport}-always-session`,
        cwd: workspace.root,
        sdkMode: 'agent',
      };
      const first = await decorateHarnessPrompt(room, 'one', transport);
      assert.match(first, /WORKSPACE CURSOR RULES/);
      // No observable session identity: even an unchanged turn keeps the block.
      const second = await decorateHarnessPrompt(room, 'two', transport);
      assert.match(second, /WORKSPACE CURSOR RULES/);
      // A simulated restart also re-emits, so no saving is silently lost.
      recordContextRestart({ chatId: room.chatId, harness: transport, reason: 'session_drop' });
      const third = await decorateHarnessPrompt(room, 'three', transport);
      assert.match(third, /WORKSPACE CURSOR RULES/);
    }
  } finally {
    workspace.cleanup();
  }
});

test('applyHarnessOutboundPrompt keeps the legacy full block without a session key', async () => {
  const workspace = makeRuleWorkspace();
  try {
    const prompt = applyHarnessOutboundPrompt('hello', {
      cwd: workspace.root,
      mode: 'agent',
      transport: 'codex',
      skipPlanHint: true,
    });
    assert.match(prompt, /WORKSPACE CURSOR RULES/);
    assert.ok(prompt.endsWith('hello'));
  } finally {
    workspace.cleanup();
  }
});

test('applyHarnessOutboundPrompt slims the static block across a session', async () => {
  const workspace = makeRuleWorkspace();
  resetPromptDecorationStatesForTests();
  try {
    const common = {
      cwd: workspace.root,
      chatId: 'chat-dedup',
      mode: 'agent',
      transport: 'codex',
      skipPlanHint: true,
      staticMode: PROMPT_DECORATION_STATIC_MODE.DEDUPE, sessionKey: 'chat-dedup#g0',
    };
    const first = applyHarnessOutboundPrompt('first', common);
    assert.match(first, /WORKSPACE CURSOR RULES/);
    const second = applyHarnessOutboundPrompt('second', common);
    assert.equal(second.includes('[WORKSPACE CURSOR RULES]'), false);
    assert.ok(second.includes(PROMPT_DECORATION_DELTA_HINT));
    assert.ok(second.endsWith('second'));
    // A changed rules file must re-send the full block on the next turn.
    workspace.writeRule('Changed rule body for the hash test.');
    const third = applyHarnessOutboundPrompt('third', common);
    assert.match(third, /Changed rule body for the hash test/);
  } finally {
    workspace.cleanup();
  }
});

test('decorateHarnessPrompt keeps the full block every turn, including after a recorded restart', async () => {
  const workspace = makeRuleWorkspace();
  resetContextRestartsForTests();
  resetPromptDecorationStatesForTests();
  try {
    const room = {
      chatId: 'chat-restart',
      sessionKey: 'chat-restart-session',
      cwd: workspace.root,
      sdkMode: 'agent',
    };
    const first = await decorateHarnessPrompt(room, 'one', 'codex');
    assert.match(first, /WORKSPACE CURSOR RULES/);
    const second = await decorateHarnessPrompt(room, 'two', 'codex');
    assert.match(second, /WORKSPACE CURSOR RULES/);
    recordContextRestart({ chatId: room.chatId, harness: 'codex', reason: 'process_recreated' });
    const third = await decorateHarnessPrompt(room, 'three', 'codex');
    assert.match(third, /WORKSPACE CURSOR RULES/);
  } finally {
    workspace.cleanup();
  }
});

test('applySdkHarnessOutboundPrompt slims skills and tracks page context per turn', async () => {
  const workspace = makeRuleWorkspace();
  resetPromptDecorationStatesForTests();
  try {
    const common = {
      cwd: workspace.root,
      chatId: 'chat-sdk',
      mode: 'agent',
      staticMode: PROMPT_DECORATION_STATIC_MODE.DEDUPE, sessionKey: 'chat-sdk#g0',
    };
    const first = applySdkHarnessOutboundPrompt('one', { ...common, pageContext: '[PAGE-ONE]' });
    // The SDK loads workspace rules via settingSources, so they are not injected.
    assert.equal(first.includes('[WORKSPACE CURSOR RULES]'), false);
    assert.match(first, /AVAILABLE AGENT SKILLS/);
    assert.ok(first.includes('[PAGE-ONE]'));
    const second = applySdkHarnessOutboundPrompt('two', { ...common, pageContext: '[PAGE-ONE]' });
    assert.equal(second.includes('[AVAILABLE AGENT SKILLS]'), false);
    assert.equal(second.includes('[PAGE-ONE]'), false);
    assert.ok(second.includes(PROMPT_DECORATION_DELTA_HINT));
    // Page context changed: it must be re-sent even though the static block is unchanged.
    const third = applySdkHarnessOutboundPrompt('three', { ...common, pageContext: '[PAGE-TWO]' });
    assert.ok(third.includes('[PAGE-TWO]'));
    assert.equal(third.includes('[PAGE-ONE]'), false);
  } finally {
    workspace.cleanup();
  }
});

/**
 * Temp workspace with one alwaysApply rule and one skill, so both the catalog
 * and the invoked-skill block are non-empty.
 * @returns {{ root: string, cleanup: () => void }}
 */
function makeSkillWorkspace() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cr-prompt-decoration-skill-'));
  mkdirSync(path.join(root, '.cursor', 'rules'), { recursive: true });
  writeFileSync(
    path.join(root, '.cursor', 'rules', 'always.mdc'),
    `---\nalwaysApply: true\n---\n${RULE_BODY}\n`,
    'utf8',
  );
  const skillDir = path.join(root, '.agents', 'skills', 'demo-skill');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    '---\nname: demo-skill\ndescription: >-\n  Folded demo description.\n---\n\nDEMO-SKILL-BODY\n',
    'utf8',
  );
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('a skill invocation re-sends the skill body without the catalog or the rules', async () => {
  const workspace = makeSkillWorkspace();
  resetPromptDecorationStatesForTests();
  try {
    const common = {
      cwd: workspace.root,
      chatId: 'chat-skill',
      mode: 'agent',
      transport: 'codex',
      staticMode: PROMPT_DECORATION_STATIC_MODE.DEDUPE, sessionKey: 'chat-skill#g0',
      selection: { skillIds: [], parseMentions: true },
    };
    const first = applyHarnessOutboundPrompt('Fix the parser.', common);
    assert.match(first, /AVAILABLE AGENT SKILLS/);
    assert.match(first, /WORKSPACE CURSOR RULES/);
    assert.equal(first.includes('DEMO-SKILL-BODY'), false);

    // Simple fix, no skill named: only the short delta pointer.
    const fixTurn = applyHarnessOutboundPrompt('Now fix the second case.', common);
    assert.equal(fixTurn.includes('[AVAILABLE AGENT SKILLS]'), false);
    assert.equal(fixTurn.includes('[WORKSPACE CURSOR RULES]'), false);
    assert.ok(fixTurn.includes(PROMPT_DECORATION_DELTA_HINT));

    // Skill invocation: the body arrives, the stable blocks do not.
    const invoked = applyHarnessOutboundPrompt('Use @demo-skill for this.', common);
    assert.equal(invoked.includes('[AVAILABLE AGENT SKILLS]'), false);
    assert.equal(invoked.includes('[WORKSPACE CURSOR RULES]'), false);
    assert.ok(invoked.includes('[SKILL: demo-skill]'));
    assert.ok(invoked.includes('DEMO-SKILL-BODY'));

    // Re-invoking the same skill still reaches the model.
    const again = applyHarnessOutboundPrompt('Run @demo-skill once more.', common);
    assert.ok(again.includes('DEMO-SKILL-BODY'));
  } finally {
    workspace.cleanup();
  }
});

test('a session restart restores the catalog and the invoked skill together', async () => {
  const workspace = makeSkillWorkspace();
  resetPromptDecorationStatesForTests();
  try {
    const cwd = workspace.root;
    const first = applyHarnessOutboundPrompt('Use @demo-skill here.', {
      cwd, chatId: 'chat-restart-skill', mode: 'agent', transport: 'codex', selection: { parseMentions: true }, staticMode: PROMPT_DECORATION_STATIC_MODE.DEDUPE, sessionKey: 'chat-restart-skill#g0',
    });
    assert.match(first, /AVAILABLE AGENT SKILLS/);
    const second = applyHarnessOutboundPrompt('Use @demo-skill here.', {
      cwd, chatId: 'chat-restart-skill', mode: 'agent', transport: 'codex', selection: { parseMentions: true }, staticMode: PROMPT_DECORATION_STATIC_MODE.DEDUPE, sessionKey: 'chat-restart-skill#g0',
    });
    assert.equal(second.includes('[AVAILABLE AGENT SKILLS]'), false);
    assert.ok(second.includes('DEMO-SKILL-BODY'));
    // A rebuild bumps the restart counter, so the session key changes.
    const afterRestart = applyHarnessOutboundPrompt('Use @demo-skill here.', {
      cwd, chatId: 'chat-restart-skill', mode: 'agent', transport: 'codex', selection: { parseMentions: true }, staticMode: PROMPT_DECORATION_STATIC_MODE.DEDUPE, sessionKey: 'chat-restart-skill#g1',
    });
    assert.match(afterRestart, /AVAILABLE AGENT SKILLS/);
    assert.match(afterRestart, /WORKSPACE CURSOR RULES/);
    assert.ok(afterRestart.includes('DEMO-SKILL-BODY'));
  } finally {
    workspace.cleanup();
  }
});

test('splitting the skills block reduces the decorated tokens of an invocation turn', async () => {
  const catalog = ['[AVAILABLE AGENT SKILLS]', ...Array(40).fill('- demo-skill: does a thing (read /x)')].join('\n');
  const rules = ['[WORKSPACE CURSOR RULES]', ...Array(40).fill('rule line')].join('\n');
  const skills = ['[SKILL: demo-skill]', ...Array(40).fill('skill instruction line')].join('\n');
  const staticBlock = `${catalog}\n\n${rules}`;
  // Pre-split: the skill body was part of the static block, so naming a skill
  // changed its hash and the whole block went out again.
  const legacyStaticBlock = `${catalog}\n${skills}\n\n${rules}`;

  const first = decidePromptDecoration(null, {
    staticMode: PROMPT_DECORATION_STATIC_MODE.DEDUPE, sessionKey: 's1',
    staticBlock,
    volatile: { [PROMPT_DECORATION_BLOCK.SKILLS]: '' },
  });
  const split = decidePromptDecoration(first.state, {
    staticMode: PROMPT_DECORATION_STATIC_MODE.DEDUPE, sessionKey: 's1',
    staticBlock,
    volatile: { [PROMPT_DECORATION_BLOCK.SKILLS]: skills },
  });
  const legacy = decidePromptDecoration(first.state, {
    staticMode: PROMPT_DECORATION_STATIC_MODE.DEDUPE, sessionKey: 's1',
    staticBlock: legacyStaticBlock,
    volatile: {},
  });

  assert.equal(split.staticIncluded, false);
  assert.ok(split.parts.includes(skills));
  assert.equal(legacy.staticIncluded, true);
  assert.ok(split.measurement.includedTokens < legacy.measurement.includedTokens);
  assert.ok(split.measurement.omittedTokens > 0);
});

test('debug measurement logging is opt-in and carries no prompt text', async () => {
  const restoreTestDir = process.env.CRETLI_TEST_DATA_DIR;
  const restoreDebug = process.env.CRETLI_DEBUG_PROMPT_DECORATION;
  const restoreDebugFn = console.debug;
  const calls = [];
  try {
    delete process.env.CRETLI_TEST_DATA_DIR;
    process.env.CRETLI_DEBUG_PROMPT_DECORATION = '1';
    console.debug = (...args) => calls.push(args);
    logPromptDecorationMeasurement(
      {
        staticTokens: 100,
        fullTokens: 120,
        includedTokens: 20,
        omittedTokens: 100,
        staticIncluded: false,
        staticDeltaIncluded: true,
        volatileIncluded: ['chatPlan'],
      },
      { harness: 'codex', chatId: 'c1', sessionKey: 'c1#g0', turn: 2 },
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], '[prompt-decoration]');
    const payload = JSON.parse(calls[0][1]);
    assert.equal(payload.harness, 'codex');
    assert.equal(payload.turn, 2);
    assert.equal(payload.staticTokens, 100);
    assert.equal(payload.omittedTokens, 100);
    assert.equal('staticBlock' in payload, false);
    assert.equal('prompt' in payload, false);
  } finally {
    console.debug = restoreDebugFn;
    if (restoreTestDir !== undefined) process.env.CRETLI_TEST_DATA_DIR = restoreTestDir;
    if (restoreDebug === undefined) delete process.env.CRETLI_DEBUG_PROMPT_DECORATION;
    else process.env.CRETLI_DEBUG_PROMPT_DECORATION = restoreDebug;
  }
});
