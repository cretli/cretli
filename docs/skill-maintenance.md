# Skill maintenance

Maintainer notes for the repo-owned skills in `.agents/skills/`. Operational
instructions stay in the distributed `references/` of each skill, because other
projects receive the skill folder but not this `docs/` directory. This file
keeps measurements, trial logs and reasons.

## Checks

```bash
npm run skills:check            # references, tool names and arguments, UI catalogue
node scripts/check-skills.js --measure   # load sizes, as recorded below
```

The tests run in the standard run (`npm test`, which picks up every
`tests/*.test.js`). To run only the skill tests:

```bash
for t in skills-contract skills-references skills-tools skills-ui-catalog cursor-share; do
  node --import ./tests/helpers/isolated-data-dir.js --test tests/$t.test.js
done
```

What `check-skills.js` covers and what it does not:

- Markdown links resolve from their own file; backticked `../...` or
  `references/...` paths may also be read from the skill folder. Neither may
  leave `.agents/skills`: other projects receive only those folders. Name
  repository docs as plain text instead.
- Calls written as `tool { ... }`, `tool({ ... })` or `` `tool key=value` `` use a
  catalog tool, known argument names (also nested objects) and allowed enum
  literals (also inside arrays), with either quote style. A field the parser
  cannot read is reported. Required arguments are not enforced, because
  examples are partial.
- Former tool names (`MCP_TOOL_LEGACY_NAMES`) are reported wherever they appear.
- A bare backticked name is checked only when its first word is a current tool
  family (`delegation_`, `todo_`, ...). Add a field or error code that shares
  such a prefix to `NON_TOOL_IDENTIFIERS`.
- Prose such as "use `assignment=review`" is not parsed.

After changing a skill, run `--measure` and update the tables below. When a
scenario gains or loses a reference, change `SCENARIOS` in the script.

## Load sizes

Measured on 2026-12-19 in characters (JavaScript string length) of the Markdown
files an agent reads, against baseline commit
`52ae91deaaaf7359808eca3c47372fd753e92aca`, with
`node scripts/check-skills.js --measure`. Server prompts, rules, `CLAUDE.md` and
tool descriptions are not counted, so this is not a token count of a whole run.

| Scenario | Before | After |
| --- | ---: | ---: |
| named entry only | 6319 | 4295 |
| named | 22862 | 10581 |
| loop | 35149 | 23598 |
| Watcher cycle | 38242 | 31898 |
| catalog descriptions (all skills) | 2068 | 2876 |

- `named` is shorter; a test keeps it that way.
- `loop` and the Watcher cycle are recorded only. Both rows are shorter only
  while no conditional reference is needed.
- Conditional references are not counted in the rows: `parallelism.md` (3168) and
  `recovery.md` (3275) of `cretli-multi-harness`, and `recovery.md` (1755) of
  `cretli-watcher`. Before the split that text was inside the listed files. A
  `loop` run that needs both of its two reads 30041 characters (35149 before).
  A Watcher cycle that needs all three reads 40096 characters, which is **more**
  than before (38242).
- The catalog row is added to every prompt in every project. It grew with four
  new skills.

### Loaded files per scenario

- named entry only, before: `cretli-multi-harness/SKILL.md` 6319
- named entry only, after: `cretli-multi-harness/SKILL.md` 4295
- named, before: `cretli-multi-harness/SKILL.md` 6319, `cretli-multi-harness/references/loop-protocol.md` 16543
- named, after: `cretli-multi-harness/SKILL.md` 4295, `cretli-multi-harness/references/delegation-cycle.md` 5155, `cretli-multi-harness/references/ratings.md` 1131
- loop, before: `cretli-multi-harness/SKILL.md` 6319, `cretli-multi-harness/references/loop-protocol.md` 16543, `cretli-multi-harness/references/model-picking.md` 12287
- loop, after: `cretli-multi-harness/SKILL.md` 4295, `cretli-multi-harness/references/delegation-cycle.md` 5155, `cretli-multi-harness/references/ratings.md` 1131, `cretli-multi-harness/references/loop-protocol.md` 4110, `cretli-multi-harness/references/model-picking.md` 4047, `cretli-multi-harness/references/review.md` 4860
- Watcher cycle, before: `cretli-multi-harness/SKILL.md` 6319, `cretli-multi-harness/references/loop-protocol.md` 16543, `cretli-multi-harness/references/model-picking.md` 12287, `cretli-multi-harness/references/watcher-autopilot.md` 3093
- Watcher cycle, after: `cretli-watcher/SKILL.md` 1798, `cretli-watcher/references/plan-gate.md` 1404, `cretli-watcher/references/cycle.md` 2745, `cretli-watcher/references/worktree.md` 2353, `cretli-multi-harness/SKILL.md` 4295, `cretli-multi-harness/references/delegation-cycle.md` 5155, `cretli-multi-harness/references/ratings.md` 1131, `cretli-multi-harness/references/loop-protocol.md` 4110, `cretli-multi-harness/references/model-picking.md` 4047, `cretli-multi-harness/references/review.md` 4860

### All skill files

| File | Before | After |
| --- | ---: | ---: |
| `cretli-android-devices/SKILL.md` | 4303 | 5078 |
| `cretli-apps/SKILL.md` | 3058 | 3050 |
| `cretli-browser/SKILL.md` | 9822 | 10584 |
| `cretli-browser/references/debugger.md` | - | 3101 |
| `cretli-chrome-ext/SKILL.md` | 7221 | 7750 |
| `cretli-diagnostics/SKILL.md` | - | 2292 |
| `cretli-integrate/SKILL.md` | 7164 | 2576 |
| `cretli-integrate/references/batch.md` | - | 2813 |
| `cretli-integrate/references/common-rules.md` | - | 9272 |
| `cretli-integrate/references/git-branch.md` | - | 2494 |
| `cretli-integrate/references/limits.md` | - | 3997 |
| `cretli-integrate/references/smart-merge.md` | - | 4654 |
| `cretli-integrate/references/verify.md` | - | 5033 |
| `cretli-multi-harness/SKILL.md` | 6319 | 4295 |
| `cretli-multi-harness/references/delegation-cycle.md` | - | 5155 |
| `cretli-multi-harness/references/loop-protocol.md` | 16543 | 4110 |
| `cretli-multi-harness/references/model-picking.md` | 12287 | 4047 |
| `cretli-multi-harness/references/parallelism.md` | - | 3168 |
| `cretli-multi-harness/references/ratings.md` | - | 1131 |
| `cretli-multi-harness/references/recovery.md` | - | 3275 |
| `cretli-multi-harness/references/review.md` | - | 4860 |
| `cretli-multi-harness/references/watcher-autopilot.md` | 3093 | 259 |
| `cretli-release/SKILL.md` | 1570 | 1878 |
| `cretli-release/references/mcp-changes.md` | - | 1432 |
| `cretli-release/references/release-checks.md` | - | 1613 |
| `cretli-todo-refine-loop/SKILL.md` | 8177 | 9109 |
| `cretli-todo-refine-loop/references/decomposition.md` | 2064 | 2064 |
| `cretli-todo-refine-loop/references/round-protocol.md` | 11263 | 11471 |
| `cretli-todo/SKILL.md` | - | 1969 |
| `cretli-todo/references/plan-and-decisions.md` | - | 1620 |
| `cretli-todo/references/tools.md` | - | 3760 |
| `cretli-todo/references/tree.md` | - | 1948 |
| `cretli-ui/SKILL.md` | 11554 | 3468 |
| `cretli-ui/references/chat-widgets.md` | - | 2141 |
| `cretli-ui/references/components.md` | - | 15293 |
| `cretli-ui/references/dialogs-forms.md` | - | 2683 |
| `cretli-ui/references/layouts.md` | - | 2671 |
| `cretli-ui/references/mobile.md` | - | 1824 |
| `cretli-ui/references/pre-auth.md` | - | 2606 |
| `cretli-ui/references/tokens-typography.md` | - | 5333 |
| `cretli-watcher/SKILL.md` | - | 1798 |
| `cretli-watcher/references/cycle.md` | - | 2745 |
| `cretli-watcher/references/plan-gate.md` | - | 1404 |
| `cretli-watcher/references/recovery.md` | - | 1755 |
| `cretli-watcher/references/worktree.md` | - | 2353 |
| `cretli-widgets/SKILL.md` | - | 2400 |

`cretli-multi-harness/SKILL.md` is 80 lines (limit 80, kept by a test).

## Tool and release skills

Characters before (commit `312aac144230e5f5740e6354b122dc864c63c600`) and after.

| Skill | `SKILL.md` before | `SKILL.md` after | On-demand references |
| --- | ---: | ---: | --- |
| `cretli-browser` | 9822 | 10584 | `debugger.md` 3101 |
| `cretli-apps` | 3058 | 3050 | none (checked against the tool schemas; only the repository-docs link changed) |
| `cretli-chrome-ext` | 7221 | 7750 | none |
| `cretli-android-devices` | 4303 | 5078 | none |
| `cretli-release` | 1570 | 1878 | `release-checks.md` 1613, `mcp-changes.md` 1432 |
| `cretli-diagnostics` | new | 2292 | none |
| `cretli-widgets` | new | 2400 | none |

## Separate skill or section

Each catalog line is added to every prompt in every project, because the bundled
`.agents/skills` are listed for all workspaces. A new skill therefore needs a
trigger of its own that is useful outside this repository.

| Candidate | Decision | Reason |
| --- | --- | --- |
| `cretli-diagnostics` | separate skill | Its own trigger ("Cretli itself fails") in any project; no existing skill routes it. It links to the recovery sections instead of repeating them. |
| `cretli-widgets` | separate skill | Its own trigger ("build a widget") and procedure (package, validation, human trust) in any project. |
| `cretli-mcp-development` | section: `cretli-release/references/mcp-changes.md` | Only useful in the Cretli repository, so a catalog line in every project is not worth it. The release checks and `cretli-diagnostics` link to it. |

The two new lines cost about 540 characters of catalog (relative paths; the
absolute install path adds to it). `cretli-release` is described as a release
review, so during development `mcp-changes.md` is found through the
`cretli-diagnostics` link or by reading the file.

## `delegation_wait` client timeout trials

`delegation_wait` waits at most 25 s unless the calling harness is listed in
`DELEGATION_WAIT_EXTENDED_HARNESSES` (`lib/mcp/builtin/delegation-wait.js`,
keyed by `session.harness`), in which case it may wait up to 55 s. The bridge
raises its HTTP limit to 60 s for `delegation_wait`.

A harness is added only after a live trial in which a 50 s wait returned
`pending` through that harness's MCP client without a client-side timeout.
Record every trial here.

| Date | Client | Result |
| --- | --- | --- |
| 2026-11-01 | Claude Code CLI from optional-packages | `status=pending waited_ms=50005` |
| 2026-11-01 | Codex CLI 0.160.0 | `status=pending waited_ms=50051` |

Both trials were run by the parent with real MCP clients and default tool limits
against a stdio MCP stub waiting 50 s. They confirm the client budget, not the
full Cretli server path. The automated delegation-wait test covers the handler
through the HTTP bridge client. Current allowlist: `claude`, `codex`.

## Where the reasons live

- Ranking weights, tiers and rotation: `lib/model-role-profiles.js`,
  `lib/model-score-heuristics.js`, `data/model-role-profiles.json` overrides,
  and the `model_pick` tool description (`lib/mcp/builtin/catalog-tools.js`).
- `pick_id`, start context and complexity: `docs/model-pick-decisions.md`.
- Cost ceilings: `lib/model-pick-cost-policy.js`.
- Workflow state, reviewer policy, session continuation, verify handoff:
  `docs/delegation-workflow-per-leaf.md`.
- Tree limits and cancellation: `docs/delegation-tree-controls.md`.
- Server-written review state: `docs/todo-review-contract.md`.

Do not copy weights, model identifiers or trial results back into a skill: they
change with the server and the catalog, and the tool responses carry the current
values.
