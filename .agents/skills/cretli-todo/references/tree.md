# Tree, order, scopes, track

## Tree and order

Subtasks use `parent_id`. Siblings run **sequentially** in `sibling_index`
order. Parallel needs an explicit `run_mode: parallel` on the parent (an empty
string restores sequential). With `non_blocking: true` a todo still in `idea`
does not hold back later siblings of a sequential parent.

## Leaf scopes and parallel children

A leaf that may run beside siblings declares a `## Leaf scope` section in its
body: one bullet per file or glob. Parallel implement/fix needs the parent's
`run_mode: parallel`, a `## Leaf scope` on every leaf and **disjoint** scopes;
a missing scope or an overlap counts as a collision and the later job is queued
behind the running one. Width and queue rules: `cretli-multi-harness`
(`../../cretli-multi-harness/references/parallelism.md`). Write scopes as real paths; check that each
exists or will be created by that leaf.

## Track and inheritance

`track` is `quick`, `standard` (default) or `sensitive`; `preset` and the axes
`planning` (`none|draft|approve`), `checking` (`none|single|pair`) and `planner`
(`self|delegate`) refine it. A todo's effective mode is the **strictest** value
per axis along its ancestor chain, so a child never weakens its parent; an
unset chain root counts as `standard`. Feedback-derived todos are always
`sensitive`.

- `planning: none` or `draft` does not require human approval of the plan;
  only `approve` does (a plan PASS never replaces it).
- Propose a track on creation: `quick` small work, `standard` by default,
  `sensitive` for approval, security or other high-risk work.
- Agents may only raise a track or axis; lowering it, including by moving a
  subtree, is human-only (`track_downgrade_human_only`).
- `sensitive` (`checking: pair`) needs two independent code reviews per leaf and
  a final root code review. `watcher_phases.review=false` switches off plan
  review only; code review belongs to the implement phase.
