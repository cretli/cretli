# Limits: automatic integrator, checkpoints, tree integration

Background for what you may find in the repository and in the todo. It does
not extend your authority: the modes above are the only integration you do.

## The automatic integrator (server worker, no agent)

- It does not run this skill. It is off unless the workspace policy
  `autoIntegrate` is on, and it only takes a prepared result (`integration.state`
  `ready`, a patch path) with an independent, verified code review PASS. A
  result with no review PASS waits for a human or one of the modes here.
- The patch path, its SHA-256 and the base commit must match the registry;
  otherwise it stops with `patch_invalid`.
- It applies the patch to a temporary index (`git apply --cached --3way`), runs
  the gates on disposable copies and builds the commit from an index of its own,
  so the user's staging area is never the source of the commit. The branch ref
  moves with the previous HEAD as a guard (`head_changed` when HEAD or the
  branch moved meanwhile). It then writes the committed files into the working
  tree and updates the user's index only for the integrated paths, keeping
  their other staged work.
- A scoped file whose only foreign change is a plain unstaged modification of a
  tracked regular file is merged three-way and the foreign hunks stay
  uncommitted. Overlapping hunks, or a scoped path that is staged, untracked,
  deleted or otherwise not a plain modification, refuse with
  `protected_workspace_change` (an index lock held meanwhile:
  `protected_workspace_index_lock`; a symlink: `unsupported_symlink` or
  `protected_workspace_symlink`); a patch that does not apply gives
  `integration_conflict`. A failure before publication
  rejects the result back to `ready` and keeps the worktree.
- A patch that renames or deletes a file is not integrated by it: the final
  `git add -A` on the removed path fails with `WORKTREE_GIT_FAILED`, the result
  is rejected back to `ready` and nothing in the workspace changes (checked
  with Git 2.53). Such a result is integrated with `smart-merge`.
- It never pushes, merges, rebases, resets or cherry-picks. Attempts are capped
  (`autoIntegrateMaxPerHour`, `autoIntegrateMaxFailures`) and pausing the
  workspace suspends it.
- The agent modes never merge a mixed scoped file or a path with a foreign
  index entry: `smart-merge` stops and reports it (`common-rules.md`). Its own
  three-way merge covers committed history only. The server integrator's merge
  of an unstaged foreign change above is its own behavior; it does not extend
  to the agent.

## Leaf checkpoints

After an independent code review PASS the server may commit a leaf checkpoint
on the prepared worktree branch (never on the main or target branch). It is
not a parent commit, not a push and not proof of integration. It is visible in
`leafMaterial.lastCheckpoint.commit`. `verify` treats it only as a hint to diff
against the working tree. `git-branch` merges these commits together with the
rest of the branch; `smart-merge` merges the prepared patch, not the branch.

## Tree integration

- Integration of a node under an ancestor with a live worktree is recorded on
  that ancestor (the worktree owner). A tree leaf closes `done` without its own
  integration; the work waits for root-level integration.
- While the owner is open, `proof.simple` refuses with
  `target_commit_not_on_branch`, and a `done` parent whose subtree has an
  unintegrated live worktree is not verified (`descendants_awaiting`).
- A tree todo reads integrated only when its required leaves have current
  proof for the same target (or one proof of scope `tree` covers it).
  `no_code` leaves are excluded from that count.
- A batch of a subtree queues its eligible leaves in tree order; leaves that
  resolve to no mode are left out.

## What you never do here

Push, merge a branch outside `git-branch`, rebase, reset, cherry-pick, clean,
stash, delete a worktree or its branch, or write under `data/`.
