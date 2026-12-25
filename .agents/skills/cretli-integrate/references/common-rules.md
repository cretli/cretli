# Common rules for every mode

## Authorization scope and hashes

- Only paths the task authorized may be touched: `files[].path` and
  `files[].oldPath` of the scope file (a rename has both). Everything else in
  the workspace belongs to someone else.
- The scope file is `<prepared patch path>.files.json`:
  `{ "patchSha256": "<hex>", "files": [{ "path", "oldPath"?, "status", "mode"?, "binary" }], "conflicts": [...] }`.
  The server writes it only after the prepared patch matched the hash stored
  in the registry. Before you trust it, hash the patch yourself
  (`sha256sum <patch>`) and compare with `patchSha256`. A mismatch means the
  patch changed after the scope was written: the scope file does not authorize
  anything and nothing is applied from that patch. `verify` stops; `smart-merge`
  takes the worktree fallback of `smart-merge.md`.
- A scope file with `scopeUnavailable: true` or `patchSha256: null` only lists
  `conflicts`; it authorizes nothing.
- A binary entry (`binary: true`) is applied only by `git apply` from a
  `--binary` patch; when that refuses, stop and report the path.
- Do not widen the scope because a path "obviously belongs" to the task. A
  path outside the scope that must change is a reason to stop and report.

## Other people's changes

Three places can hold someone else's edits: commits that landed after the
worktree base, uncommitted working-tree edits, and the index (staged edits).
All three survive. Uncommitted and staged foreign work is never merged: a task
path is either clean or you stop. Commits that landed after the base are part of
`HEAD` and are combined with the task change ("Combining both sides").

- A file outside the scope: never read-modify-write it, never stage it.
- A scoped path with foreign content (staged, unstaged or untracked, a mixed
  file, a foreign index entry, an obstacle at a new path): **stop and report**
  the path. Do not separate hunks, do not stage part of it, do not merge by
  hand.
- Never use `git add -A`, `git add .`, `git commit -a`, `git stash`, `git
  reset`, `git checkout -- <path>`, `git restore` or `git push`. They remove or
  move foreign work.

### Commit of the clean task paths

Used by every mode that commits in the main folder (`smart-merge`, a `verify`
fix, a batch entry). Run it in the top level of the main folder. `PATHS` is
every `files[].path` and `files[].oldPath` of the trusted scope (both sides of a
rename); `PATCH` is the hash-checked prepared patch. Stop and report when a
path contains a glob character (`* ? [ \`) or the patch has a symlink (mode
`120000`), submodule (`160000`) or mode change.

**1. Preflight (read-only). Anything printed, a git error included, means STOP,
change nothing.** A clean repository prints nothing and every command exits 0.

```
for f in MERGE_HEAD REBASE_HEAD CHERRY_PICK_HEAD REVERT_HEAD rebase-merge rebase-apply; do
  if test -e "$(git rev-parse --git-path $f)"; then echo "in progress: $f"; fi; done
git --literal-pathspecs status --porcelain=v1 --untracked-files=all --ignored=matching -- PATHS
git --literal-pathspecs ls-files -v -- PATHS | sed -n '/^H /!p'
```

The first command catches a merge, rebase, cherry-pick or revert. The `status`
must print nothing: no staged, unstaged, untracked or ignored entry on any
task path. The `ls-files` line catches hidden changes (assume-unchanged,
skip-worktree). Foreign staged entries and foreign changes in other files do
not matter here and are never touched.

**2. Does the patch apply as it is?** Only after a clean preflight. This check
is read-only; its failure is not a stop.

```
git apply --check --include=P1 --include=P2 ... PATCH
```

Exit 0: step 3a. Otherwise `HEAD` changed those lines after the base: step 3b.

**3a. Apply and commit.** `git apply` writes only the working tree and is
all-or-nothing:

```
git apply --include=P1 --include=P2 ... PATCH
git --literal-pathspecs add -- <added paths and the new side of each rename>
git --literal-pathspecs rm -q --cached -- <deleted paths and the old side of each rename>
git --literal-pathspecs commit -m "<message>" -- PATHS
```

`commit -- PATHS` records only those paths; the rest of the index (other
people's staged files) and the working tree stay as they were. A modified path
needs no `add` first. Run `add` and `rm` only on task paths, never on a
directory or `.`.

**3b. Three-way merge** (base / worktree result / current `HEAD`). First,
`RENAME_TARGETS` is the `path` of every rename entry (skip when there is none).
A target that already exists in `HEAD` is a STOP: the three-way apply would
overwrite it without a conflict.

```
for P in RENAME_TARGETS; do
  if git cat-file -e "HEAD:$P" 2>/dev/null; then echo "rename target exists in HEAD: $P"; fi; done
```

```
git apply --3way --include=P1 --include=P2 ... PATCH
```

It writes the working tree **and** the index, only for the patch paths.

- Exit 0: merged and staged.
- Exit 1 with `with conflicts`: those paths hold `<<<<<<< ours` (`HEAD`) /
  `>>>>>>> theirs` (task) markers and unmerged index entries; the other task
  paths are staged.
- An error and nothing changed in `git status` (for example `does not exist in
  index`: `HEAD` deleted or renamed a path the task changes): nothing was
  written. Stop and report.

Resolve each conflict by reading both changes and the code around them
(`git log -p BASE..HEAD -- <path>`, tests, callers, the todo). Keep both
behaviors; keep both changelog entries; never take one side wholesale. A binary
conflict has no markers: stop. When the intent is genuinely ambiguous, stop.
After resolving, `git --literal-pathspecs add -- <resolved paths>`.

**Gate before the commit. Anything printed means do not commit.** Git itself
would commit a file that still has markers.

```
git --literal-pathspecs ls-files -u -- PATHS
git --literal-pathspecs grep --untracked -nE '^(<<<<<<<|>>>>>>>)( |$)' -- PATHS || test $? = 1
```

Read `git diff --cached HEAD -- PATHS`: it must add the task change and keep
what `HEAD` had. When it is empty, the change is already in `HEAD`: skip the
commit. Otherwise:

```
git --literal-pathspecs commit -m "<message>" -- PATHS
```

**4. Check.** `git show --name-status -M HEAD` lists only the task paths;
`git status --porcelain` still shows the foreign entries as before.

**If you stop or something fails after step 3 started** (`apply`, `add`, `rm`,
an unresolved conflict or `commit`): do not try to undo it, no `reset`,
`checkout`, `restore`, `clean` or `stash`. Report `failed` with the failing
command and its message, the output of `git status --porcelain -- PATHS`,
`git ls-files -u -- PATHS` and `git log -1 --format=%H` so a person can finish.
Say that conflict markers and unmerged entries are left in place when they are:
until resolved, a commit of the whole index is refused. A task of several paths
is one commit: either it is in HEAD or the report says what was already written.

## Report before confirm

- Smart-merge and git-branch report the outcome (`smart_merge_report`, prompt
  arguments, one short line) while the todo is still awaiting integration. The
  server answers `not_ready` once it is no longer awaiting, for example after a
  confirm.
- Only on `merged`, and only with the change in HEAD, does smart-merge
  confirm. A `failed` report ends the flow; do not confirm after it.
- Confirmation is evidence, not a git action: it never commits, merges or
  pushes.

## Proof: HEAD, or a justified `no_code`

- Proof means the task change is in `HEAD` of the checked-out branch
  (`git branch --contains <commit>`; for a path-level check compare
  `git show HEAD:<path>` with the expected content).
- A leaf checkpoint commit on a worktree branch, a patch file or a worktree
  state is not proof of presence in HEAD.
- `todo_integration` action `no_code` (MCP name; the REST action is spelled
  `no-code`) needs a short reason and is valid only for a todo that really
  changed no code. A todo with changed files is never `no_code`.
- `todo_integration` `confirm` with `proof.simple` true needs a fresh
  `expected_updated_at` from `todo_show`. The server refuses it, among
  others, with `worktree_changes_not_integrated`, `target_commit_not_on_branch`
  or `target_ref_missing` (detached HEAD). Do not retry blindly; fix the cause
  or report it.

## Stop and report

Stop without confirming and say which path and why when:

- the scope cannot be established (no trusted patch and no worktree);
- a task path (either side of a rename) is not clean: staged, unstaged or
  untracked foreign content, a mixed file, a foreign index entry, an
  obstacle at a new path; a merge or rebase is in progress;
- intent of a conflict is genuinely ambiguous, or the combined result cannot
  be made safe;
- the commit failed, or the change is not in HEAD;
- the worktree is gone and the scope has to be derived from it.

## Combining both sides

A workspace ahead of the worktree base is normal, and a patch that does not
apply to `HEAD` as it is does not block the integration: on task paths that are
clean in the main folder, do the three-way merge (step 3b). Stop only when the
intent is genuinely ambiguous or the combined result cannot be made safe. This
covers committed history only, never uncommitted or staged foreign content.
