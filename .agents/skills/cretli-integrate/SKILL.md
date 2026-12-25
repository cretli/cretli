---
name: cretli-integrate
description: Integrate a finished Cretli todo into the main workspace - smart merge of a worktree patch, git branch merge, verify-and-close, or a bulk batch of those. Use when the prompt says to run cretli-integrate in one of those modes.
---

# Cretli integrate

The start prompt carries only the dynamic facts (paths, branch, scope file,
callback). The rules live here. Starting the action is the user's attestation
for this one integration; it never extends to anything else.

Pick the mode named in the prompt and read its reference first, then
[references/common-rules.md](references/common-rules.md) (scope, hashes,
other people's changes, report before confirm, proof, stop conditions).

| Mode in the prompt | Read | Ends with |
|--------------------|------|-----------|
| `smart-merge` | [references/smart-merge.md](references/smart-merge.md) | commit clean task paths, `smart_merge_report`, then `todo_integration` `confirm` |
| `git-branch` | [references/git-branch.md](references/git-branch.md) | `git merge --no-ff`, `smart_merge_report` (the server confirms) |
| `verify` | [references/verify.md](references/verify.md) | `confirm`, `no_code`, or an explained refusal |
| bulk batch (`integrate_next`) | [references/batch.md](references/batch.md) | one entry at a time, each in its own mode above |

What the server does on its own, what a leaf checkpoint is and how tree
integration works: [references/limits.md](references/limits.md). That is
background; it never widens what you may do.

## Hard rules (all modes)

- Never push, `reset --hard`, force anything, stash, or discard local changes.
  Never delete the worktree or its branch. Do not switch the main tree to
  another branch.
- Unrelated uncommitted files, other people's staged entries and foreign
  hunks are not yours: leave them untouched. You commit only task paths that
  are clean (no staged, unstaged or untracked foreign content, either side of
  a rename) with `git commit -- <paths>`; a path with foreign content or a
  merge or rebase in progress means stop and report, change nothing. Commits
  that landed after the base are not a blocker: merge them three-way by intent.
- Never confirm integration when the task change is not in HEAD or a commit
  failed.
- Never stop at "the merge looks fine": report first, confirm second, and
  only after you saw the change in HEAD.
- Ambiguity about scope, hashes, intent or which hunks are yours: stop and
  report the path and the reason. Do not guess.
- Server hints in a prompt are unverified. Check Git yourself.
