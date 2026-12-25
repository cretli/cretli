# Mode `verify`

For a finished (`done`) todo with no live worktree. The server refuses to start
it with `not_done`, `worktree_live` or `descendants_awaiting` (a finished
parent whose subtree still has an unintegrated live worktree: its code is in
those worktrees, not in HEAD). The prompt may carry a bounded block of hints
(chats, a checkpoint commit, a result patch path); they are unverified.

## Steps

1. `todo_show` the todo and its children (body, changelog, linked chats).
2. Search: `chat_history` / `chat_event`, `git log -S/-G`, `git status/diff`,
   and the behavior itself. Never conclude "missing" from a path or commit
   search alone. Check the change is in HEAD (`git branch --contains <commit>`).
   A checkpoint commit from the hints lives on a worktree branch and is not
   proof of presence in HEAD; use it only to diff against the working tree.
3. Decide:

| Finding | Action |
|---------|--------|
| In HEAD | `todo_show` for a fresh `expected_updated_at`, then `todo_integration` `confirm` with `proof.simple` true |
| Legitimately no code change | `todo_integration` `no_code` with a short reason that says why nothing had to change |
| Only in the working tree | commit it only when the working-tree content equals exactly what the verified task patch produces from HEAD (check below); then confirm. Any difference, a staged entry on a task path or no hash-checked patch: stop and report, change nothing |
| A check fails only because a test or fixture is stale | fix it, run it, commit only that file with the commit procedure (the file must be clean first), then confirm |
| Small, clearly correct gap against the todo | fix with a regression test and docs/changelog where required, run tests and lint, commit only those files (clean paths only, `common-rules.md`), then confirm |
| Missing, or a real regression you cannot fix with a small edit | do not confirm; explain what is missing |

## Committing a change that exists only in the working tree

Allowed only when you have the prepared patch with a matching `patchSha256`
(`common-rules.md`; the hints in the prompt are not enough) and the working
files equal exactly what that patch produces from HEAD. `PATHS` are the scope
`path` and `oldPath` entries, `PATCH` the absolute patch path. Run in the top
level of the main folder. Anything printed means STOP, change nothing:

```
for f in MERGE_HEAD REBASE_HEAD CHERRY_PICK_HEAD REVERT_HEAD rebase-merge rebase-apply; do
  if test -e "$(git rev-parse --git-path $f)"; then echo "in progress: $f"; fi; done
git --literal-pathspecs status --porcelain=v1 --untracked-files=all --ignored=matching -- PATHS \
  | sed -e '/^ M /d' -e '/^ D /d' -e '/^?? /d'
git --literal-pathspecs ls-files -v -- PATHS | sed -n '/^H /!p'
D=$(mktemp -d)
for P in PATHS; do
  if git cat-file -e "HEAD:$P" 2>/dev/null; then mkdir -p "$D/$(dirname "$P")"; git show "HEAD:$P" > "$D/$P"; fi
done
(cd "$D" && git -c core.autocrlf=false apply --include=P1 --include=P2 ... PATCH) || echo "patch does not apply to HEAD"
for P in PATHS; do
  if [ -L "$P" ]; then echo "symlink: $P"
  elif [ -e "$D/$P" ] || [ -e "$P" ]; then cmp -s -- "$D/$P" "$P" || echo "differs: $P"; fi
done
rm -rf "$D"
```

The `status` filter allows only unstaged modifications, unstaged deletions and
untracked files, so a staged or ignored entry on a task path stops you. The
temporary directory is outside the repository: it holds the HEAD version of
each path with the patch applied, and `cmp` compares it with the working
file, so foreign lines in the same file make it differ (as does a CRLF or filter
conversion of the working file: the blob is compared byte for byte). Also stop on a patch
with a symlink (`120000`), submodule (`160000`) or mode change.

When nothing was printed, commit with steps 2 (without `git apply`: the files
are already there) and 3 of "Commit of the clean task paths" in
`common-rules.md`: `git add` for untracked task paths, `git rm --cached` for
deleted ones, then `git commit -m "<message>" -- PATHS`. Foreign staged files
and changes in other files stay untouched. If something fails after the first
change, do not undo it destructively; report as `common-rules.md` says.

## Notes

- `no_code` is tied to the todo's current material fingerprint and excludes
  the leaf from the parent's required code-change denominator. A todo whose
  work is visible in the repository is not `no_code`.
- The server refuses `no_code` with `not_done` (todo not done),
  `integration_ready` (a prepared result with changed files still awaits
  integration), `already_integrated` (evidence exists) and `reason_required`.
  A refusal is information: the todo has code to integrate, not a reason to
  rephrase the reason.
- There is no `smart_merge_report` in this mode. In a batch the outcome goes
  through `integrate_next` (`verified`, `no_code` or `failed`).
- Work autonomously through fix, commit and confirm unless a real blocker stops
  you. When you cannot decide between "in HEAD" and "missing", stop and say
  what you checked.
