# Firebase CLI sign-in

Install the optional CLI once under the server user's home directory. The adapter uses
internal remote login functions from this exact version. It never runs project packages.

```sh
npm install --prefix "$HOME/.local/share/cretli/firebase-cli" --ignore-scripts --no-audit --no-fund firebase-tools@16.0.1
```

Use `firebase_project` to read the calling Cretli project's assigned ID without signing in.
Call `firebase_login` without arguments to use that assignment, or pass an explicit
`project_id` for a one-off check. Repeat with the same ID while the result is `pending`. A live agent can continue
after `ready`. An interrupted turn must call the tool again. Only one host login can
be active. A restart invalidates pending cards.

The owner opens the Firebase link, checks the session prefix and submits the code
in the masked card. The link and code stay out of chat history. Firebase CLI saves
its credentials in its normal host store. The account is shared across workspaces,
and processes with the same filesystem access can read that store. Project-specific
account overrides and service credentials may select another identity in later commands.

`ready` confirms a project metadata read. It grants no deployment approval.
`no_access` leaves the previous default in place. A cancelled or expired card
requires a new request. Login never deploys rules or modifies project resources.

## Settings

The owner can select a Firebase project or enter an ID manually. The picker reads
the default CLI account's Firebase projects on demand. A list failure still allows
a direct project check. Opening Settings checks the assigned project. Selecting another project checks access
without changing the assignment. Neither operation starts interactive sign-in.

After a successful check, the owner can select **Set as default**. The assignment
is stored by Cretli project ID, with a workspace file or unambiguous folder fallback
for legacy chats. **Unlink** removes the default without signing out. A project
without an assignment never inherits the last check from another project.

The server keeps the latest successful check (account email, project ID and time)
in `data/firebase-last-check.json`. This record is shared verification history. It does not change
the CLI's active project. Reconnect starts a new sign-in and only replaces the
default account after verifying access.

## Local detection and diagnostics

Opening Firebase settings scans the active chat folder for `.firebaserc` and
`google-services.json`. A saved assignment wins over local suggestions. The CLI
default alias takes priority over other aliases in the same file. Without a
default, distinct aliases are candidates. Conflicting IDs require a manual choice.
Detection never writes an assignment.

The scanner skips symlinks, hidden directories, dependencies and build output.
It reads at most 80 candidate files of up to 512 KiB each, in up to 500 directories
six levels deep, with a 15,000-entry limit. Partial scans are marked in the UI.
No project code is executed. Only relative file names and identifiers are exposed.
Literal Gradle application IDs are compared when no flavors or suffixes are detected.

After a successful check the owner can see registered Android, iOS and Web apps.
Android client app IDs and package names are checked against Firebase. The scanner
does not infer iOS or Web app IDs from Android files. A failed app listing does
not invalidate the separate project access check.

## Crashlytics and test notifications

After a successful access check, the owner can request the top ten issues
for one registered app over the previous seven days. The worker checks the
project number and reads the Crashlytics v1alpha topIssues report. Only issue
titles, error types and aggregate counts reach the UI. No API is enabled
automatically. Access to project metadata alone may be insufficient.

The FCM form targets one registration token. Validation calls the HTTP v1
send endpoint with validate_only enabled. Sending requires a separate click
and a single-use confirmation bound to the chat, project, device and content.
The server retains only a digest and confirmation metadata for verification.
Confirmations expire after two minutes or on restart. The worker receives
the token through IPC. Provider errors are not forwarded to the browser.
Acceptance does not confirm delivery. Check the device before retrying an
ambiguous result.
