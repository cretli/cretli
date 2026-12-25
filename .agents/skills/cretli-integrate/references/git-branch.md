# Mode `git-branch`

A git-level merge of the task branch into the branch checked out in the main
folder. The server checked a preflight before this prompt was created and
refused with `detached_head`, `branch_missing`, `same_branch`,
`worktree_missing`, `dirty_workspace` (uncommitted files in the main tree),
`merge_in_progress` or `workspace_busy`. That describes the moment of the
preflight, not the moment of the merge: someone may have started editing the
main tree since. Never `stash`, never clean the tree.

## Steps

1. In the worktree check `git status`. A task worktree normally holds only
   task material, but separate unrelated edits first: stage the task paths or
   hunks with targeted `git add <path>` or `git add -p`; never `git add -A`.
   Inspect the complete staged diff and commit with a clear message. A file
   that mixes task and unrelated edits you cannot separate reliably is a reason
   to stop and report.
2. Nothing may stay uncommitted in the worktree. Leftovers make the server
   refuse the report with `worktree_uncommitted`. A change that is not part of
   the task and cannot be committed safely is a reason to stop and report.
3. In the main folder run `git status --porcelain` right before the merge. If
   it is not empty, or a merge is in progress, do not merge: someone else is
   working there; report `failed` with the paths. Otherwise, while the target
   branch is checked out, run `git merge --no-ff <branch>`. Resolve conflicts by intent (both sides, never
   one side wholesale) and complete the merge commit. Do not switch branches.
4. Run the relevant tests and fix what the merge broke.
5. Report with `smart_merge_report` (`merged` or `failed`); curl callback only
   as fallback.

## What the server does with the report

On `merged` the server does not trust the report. It checks in Git that the
branch moved past the frozen base (`nothing_committed` otherwise), nothing is
left uncommitted in the worktree (`worktree_uncommitted`) and the branch tip is
an ancestor of the target branch tip (`not_merged`). Only then it records the
proof and confirms the todo itself. So:

- Do not call `todo_integration` in this mode.
- A refusal leaves the todo awaiting integration with the reason
  `git_merge_unverified: <code>`; fix the cause and report again.

This is an explicit user-requested exception to "agents do not commit or
merge". It covers only this merge. No push, no `reset --hard`, no force, no
deleting the worktree or its branch.
