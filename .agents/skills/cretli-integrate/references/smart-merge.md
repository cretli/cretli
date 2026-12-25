# Mode `smart-merge`

The worktree result is applied by you to the main workspace. The server
applies nothing. Order of the prompt's finish steps: commit, report, confirm.
You apply and commit only task paths that are clean in the main folder. You
merge the task change with commits that landed after the base, never with
uncommitted or staged foreign work (`common-rules.md`).

## 1. Scope and hashes

1. Read the authorization scope file named in the prompt and verify
   `patchSha256` against the prepared patch (`common-rules.md`).
2. When the prompt says the patch is missing, unreadable or a hash mismatch,
   do not apply or rebuild that patch: use the worktree fallback (section 3b).
   If the worktree is gone too, report `failed` with that reason.
3. When the prompt lists plain three-way conflicts, they are hints for where
   to look. More than fifty conflicts are in the scope file under `conflicts`.

## 2. Preflight every task path

Run the preflight of "Commit of the clean task paths" in `common-rules.md` for
all `files[].path` and `files[].oldPath`. Report `failed` and change nothing
when:

- a task path (also the old side of a rename) has any staged, unstaged,
  untracked or ignored entry, a mixed file, a foreign index entry, a hidden
  index flag or an obstacle at a new path;
- a merge, rebase, cherry-pick or revert is in progress.

Name the path and the reason in the report. Foreign changes in other files and
other people's staged files are fine: you never touch them.

## 3. Apply and commit

Only after a clean preflight of every path run steps 2 to 4 of the commit
procedure in `common-rules.md`: the plain `git apply` when it passes its check,
otherwise the three-way merge with its gate, then one
`git commit -m "<message>" -- <paths>`. Never `git add -A`, `git add .` or
`git commit -a`, never a path outside the scope. If every task path is already
in HEAD with the task content, skip the commit.

Then inspect the committed diff (`git show --name-status -M HEAD`, conflict
markers, `git diff --check`) and run the relevant cheap tests. If a check
fails after the commit, report the failure and do not rewrite history.

If something fails after files were changed, do not undo it with a destructive
command: report exactly what `common-rules.md` lists.

## 3b. Worktree fallback: no trusted patch

The scope is what the worktree changed against the base commit of the prompt
(`W` is the worktree path, `BASE` the commit). Best effort:

```
git -C W diff --name-status -z -M BASE
git -C W ls-files --others --exclude-standard
```

Those paths, both sides of a rename, are `PATHS`. The path rules, the preflight
(step 1), the gate and the commit of `common-rules.md` apply unchanged; a
symlink, submodule or mode change is a stop. Then carry each path over:

- modified `P`, three-way merge in place (exit status above 0: conflicts to
  resolve by intent; an error such as a binary file: stop):

```
B=$(mktemp)
git cat-file --filters BASE:P > "$B"
git merge-file -L HEAD -L base -L task P "$B" W/P
```

- added `P`: copy `W/P` when `P` does not exist; otherwise merge with an empty
  base file;
- deleted `P`: `git rm -q -- P` when `git diff --quiet BASE HEAD -- P`
  succeeds, otherwise stop;
- renamed `O` to `N`: stop when `N` exists; otherwise merge `W/N` into `O` as
  above (base `BASE:O`), then `git mv -- O N`.

Run `git --literal-pathspecs add -- <added, renamed and resolved paths>`, then
the gate and the commit.

## 4. Report, then confirm

1. Report with the MCP tool `smart_merge_report` (arguments are in the
   prompt; `merged` or `failed`, one short line). Use the curl callback only
   when MCP is unavailable. The todo must still be awaiting integration.
   `failed` puts the todo back to `doing` with the reason
   `smart_merge_failed: <summary>`.
2. On `merged` only, with the change in HEAD: `todo_show` for a fresh
   `expected_updated_at`, check the current branch contains HEAD, then
   `todo_integration` action `confirm` with `proof.simple` true.
3. Confirm is refused with `worktree_changes_not_integrated` when a path
   changed in the live worktree is not yet in HEAD. The server re-runs the
   three-way merge, so it can also refuse when HEAD differs from the worktree
   result. Check for a missed or uncommitted scoped path first; if every path
   is in HEAD, stop and report the refusal instead of working around it.
4. A `merged` report keeps the single-integration lock until the confirm
   releases it. If you cannot confirm, say so in your last message.
5. The commit is an explicit user-requested exception to "agents do not
   commit". It covers only this integration, no push.
