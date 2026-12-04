# Automatic local backups

The server schedules a local automatic backup ten minutes after startup and hourly to `data/backups/auto/<timestamp>/`. JSON files are copied hourly. Registry-managed SQLite databases are copied on a daily cycle with SQLite's online backup API in a worker thread. Failed database copies do not advance the successful-copy time, so the next hourly job retries them. Each directory has a manifest with file sizes, SHA-256 digests, and JSON record counts. Files use mode `0600`; directories use `0700` where supported.

Retention keeps up to 24 recent hourly snapshots, 7 daily snapshots, and 4 weekly snapshots. Keep free disk space available; automatic backups remain on the local disk and are not an off-machine backup.

## Settings panel

Settings → Data and backups → Automatic data backups lists published snapshots with dates, available file counts, sizes and retained SQLite counts. The latest data snapshot and latest snapshot containing SQLite files are shown separately. A SQLite copy older than 48 hours, partial copies, unreadable manifests and unfinished directories are identified explicitly. Only the two most recent database snapshots retain their SQLite payloads; older manifests stay on disk, but removed database files are disabled in the file picker.

Create backup now uses the same serialized job as the hourly timer. It starts in the background and the panel polls while the job runs. Files and recovery opens a paged file picker with a download link, the saved SHA-256, available record counts and copyable commands to preview and restore the selected file. Downloads can include credentials and private conversations. Local backup APIs (`GET /api/local-backups`, `POST /api/local-backups/run`, `GET /api/local-backups/:id`, `GET /api/local-backups/:id/file?path=…`) require a signed-in human session; widget, integration, agent and Browser preview sessions are denied. File paths must be manifest members and cannot traverse symlinks.

The panel does not apply a restore while the server is running. Run the generated preview command in the Cretli project directory, preserve the current data, stop Cretli and pause Watchers, then run the restore command. A selected-file restore replaces that file rather than merging it. For disaster recovery of an entire installation use the coordinated offline tools in [the recovery guide](recovery-guide.md).

List snapshots with `node scripts/backup-restore.mjs --list`. Restore is a dry run by default. Stop Cretli and pause Workspace Watchers, inspect the dry run, then add `--apply`; `--only chats.json` limits a restore to one file. Review the manifest and verify the application after restoring.

Large record drops in `chats.json` and todo JSON writes create a sibling `.pre-shrink-<timestamp>` copy and log an alert before the new content is written. Check `operator_server_status.backup` for the last successful automatic backup and the most recent error.
