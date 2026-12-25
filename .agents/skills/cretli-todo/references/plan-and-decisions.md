# Plan draft, approval, decisions, widgets

## Saving a plan draft

"Save as a todo" means: a meaningful `body` plus a draft in
`patch.plan.markdown` (scope, acceptance criteria, verification, risks). Keep
the status unchanged and do not set `approvedAt`. Plans are versioned in the
text itself ("Version N", then "Changes since version N-1"), not in a field.

## Approval gate

Only a human approves a plan, in the UI. The `plan_gate` line of `todo_show` is
authoritative: approval on any ancestor opens the gate for the subtree, and
`doing` alone proves nothing. With the gate closed, finish the draft and stop
with "ready for human approval" and a todo widget. A plan review PASS
(`review.plan.state=passed`) only tells the human the plan is worth approving.

## Widgets

After saving a todo and its draft, or whenever a human-only action is needed
(approve a plan, start a todo, confirm closing, choose which todo is next):

```
widget_show({ type: "todo", props: { todo_ids: ["<id>"], mode: "tree" } })
```

`mode` is `card` (one todo), `list` or `tree`; 1-20 ids. Paste the returned
`cretli-widget id=<id>` line verbatim on its own line outside a code block. Do
not add a `cretli-ref todo=` line for a todo the widget already shows.

## Decisions

A human decision that blocks the work becomes a card: `decision_request` (2-4
options, a recommended id, one-sentence `why`) or the `decision.id` of a
`watcher_report` with `needs_human`; then `widget_show({ type: "decision",
props: { decision_id } })`. Wait for the answer before the dependent step.
`todo_show` lists the card holding a leaf in `pending_decision`.
