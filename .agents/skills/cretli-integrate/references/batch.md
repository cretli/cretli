# Bulk integrate (batch)

A batch prompt lists several todos and is driven one entry at a time, each on
top of the already integrated HEAD. The server keeps the queue; the per-todo
instructions are handed out only when it is that todo's turn.

## Protocol

- Ask for the next entry with the MCP tool `integrate_next` (arguments are in
  the prompt: `batch_id`, `epoch`, `token`) without `entry_id`. Use the curl
  `next` call only when MCP is unavailable.
- The answer has an `action`:
  - `entry`: follow its prompt in its mode (`smart-merge.md` or `verify.md`),
    then its `rules` field, for exactly that entry;
  - `pending_confirm`: finish the confirmation and repeat the same report;
  - `resolved`: that entry was already settled (a repeated report); ask for
    the next entry again, without `entry_id`;
  - `stop`: stop immediately and do nothing else (`cancelled`, `paused`,
    `completed`).
- An error (`invalid_token`, `stale_epoch`, `unknown_entry`, `stale_attempt`,
  `entry_not_running`, `batch_paused`) also means stop.
- Report a finished entry with `entry_id`, `attempt` and `outcome` (`merged`,
  `verified`, `no_code` or `failed`) and a one-line summary. The answer then
  carries the next entry.

## Per entry

- Smart-merge entry: commit the listed task paths unless already in HEAD,
  `smart_merge_report` (`merged` or `failed`), on `merged` only the
  `todo_integration` `confirm` (`proof.simple` true) with the change in HEAD,
  then `integrate_next` with `merged` (or `failed`). Only clean
  task paths are committed, with the commit procedure of `common-rules.md`
  (`git commit -- <paths>`); a path with foreign content stops the entry as
  `failed`. A patch that no longer applies because of earlier commits (also
  earlier entries of this batch) is merged three-way as in `smart-merge.md`.
- Verify entry: check HEAD, `confirm` or `no_code`, then `integrate_next` with
  `verified` (or `no_code`, or `failed` when you cannot verify). There is no
  `smart_merge_report` for it.
- The rules in `common-rules.md` hold for every entry: scope, hashes, foreign
  changes, report before confirm.

## What the server checks

- A report of `merged`, `verified` or `no_code` is accepted only when the todo
  reads confirmed (`integrated` or `no_code_changes`). Otherwise the answer is
  `pending_confirm`; the third consecutive one fails the entry as
  `unconfirmed`.
- `no_code` is accepted for a verify entry, or for a smart-merge entry whose
  prepared result has no changed files; otherwise the entry fails as
  `no_code_with_changes`.
- Only the batch chat that owns the workspace lock may confirm or record
  `no_code` through MCP; others get `integration_locked`.
- Work on one entry at a time and in the server's order; a failed entry is
  reported as `failed`, never worked around.
