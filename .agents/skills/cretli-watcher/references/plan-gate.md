# Plan gate

Read `plan_gate` in `todo_show`. Approval on the leaf **or any ancestor**,
including the top parent, opens the whole subtree; a closer unapproved draft does
not close it. A workspace may not require approval at all: then the prompt says
to implement directly.

Only a human sets `plan.approvedAt`. Chat text and a plan review PASS are not
approval.

## Plan-only cycle

1. Save the draft with `watcher_update` action `save_plan` on the target the
   prompt names (it may be the subtree root, not the picked leaf), with
   `expected_updated_at` from `todo_show`.
2. Show the Todo widget so the human can approve:
   `widget_show { type: "todo", props: { todo_ids: ["<plan target id>"] } }` and
   put its `cretli-widget id=` line in your reply.
3. Report the saved draft and stop. Do not implement.

Waiting for approval is **not** `needs_human`: no `decision_request`, no decision
card. A real question about the content uses a `blocker_key` outside the
`plan_approval:` namespace and the decision widget.

## Plan re-review

The plan changed after its last review (`plan_rereview`). Read it, run exactly
**one** review round with `assignment=review`, `review_subject: "plan"`. No
`save_plan`, no `todo_update` of the plan, no approval, no implementation. Ack
the report, show the Todo widget, report and stop. A finding is for the human or
a later cycle, not a reason to edit the plan now.
