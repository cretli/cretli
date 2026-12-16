# Projects, environments and hosts

The **Projects** panel keeps a global registry of the projects you work on,
their environments (local, staging, production, other) and the SSH hosts behind
them. A project is one workspace registry row (`workspaceId`; see
[terminology-project.md](./terminology-project.md)); its environments, hosts and
triggers are data of that project, not a separate registry. Agents can read a
reduced view through two read-only MCP tools (`project_list`, `project_show`); the
project row itself is managed with `wsreg_*` / `project_ws_*`. Stage 2
adds the SSH key inventory and the key ↔ host test (see [Keys](#keys)); a later
stage generates an `~/.ssh/config.d/cretli-<instanceId>` file from the registry.

## Storage

| What | Where |
| --- | --- |
| File | `data/projects.json` (global, see `docs/settings-scope.md`) |
| Write | atomic: a temporary file in the same directory, then `rename` |
| Mode | `0o600`; a wider mode is tightened again on the next read |
| Corrupt file | never overwritten; reads and writes fail with `projectStorageUnavailable` (503) until it is repaired |
| Code | `lib/projects/validate.js` (whitelist), `lib/projects/store.js` (persistence, integrity), `lib/projects/service.js` (views, workspace filter) |

The file carries `meta.instanceId`: 16 random hex characters minted on the
first write and kept for the lifetime of the file. Stage 3 uses it to name the
generated SSH config file so two Cretli instances on one machine do not collide.
It is not returned by MCP or by the REST API.

## Migration to the unified project model (v2)

`meta.workspaceModel` switches an install from the legacy model (a folder sees
the projects whose `workspaceFolders` list it) to v2 (one project per registry
row, `workspaceId`; a folder sees the project only as a `repo` folder of that
row). The marker value is the constant `WORKSPACE_MODEL_V2` (`"v2"`) from
`lib/projects/store.js`; the store rejects any other value, so the plan's
"`workspaceModel = 2`" is written as `"v2"`.

Module: `lib/projects/migrate-workspace-model.js`. CLI:

```bash
node scripts/migrate-projects-workspaces.mjs [--data-dir <dir>] --dry-run [--map <file.json>] [--allow-grants]
node scripts/migrate-projects-workspaces.mjs [--data-dir <dir>] --apply   [--map <file.json>] [--allow-grants]
node scripts/migrate-projects-workspaces.mjs [--data-dir <dir>] --rollback [<backupDir>]
```

Exit codes: `0` ok, `1` error, `2` conflicts or an interrupted migration that
cannot be resumed (nothing written), `3` a Cretli server runs on the data dir
(`--apply` and `--rollback` need it stopped; the check uses the
`delegation-owner.lock` owner PID and socket), `4` another migration holds the
migration lock.

- **Migration lock:** `--apply`, `--rollback` and the boot-time apply take
  `<dataDir>/workspace-model-migration.lock` (created exclusively, holding PID and
  process start time) before checking for a running server, and hold it until
  they finish. A lock whose owner died, or whose PID was reused, is reclaimed.
  `--dry-run` takes no lock.

- **Both registries empty:** the marker is set at once. Every other install
  (also one with workspaces and no `projects.json`) runs the full migration.
- **Backup and journal:** `<dataDir>/backups/projects-workspaces-<ISO>/` holds
  a copy of `projects.json`, a `VACUUM INTO` copy of `workspaces.sqlite` and
  `migration.json` (target state and steps `backup` → `workspaces` →
  `projects` → `marker`). Every step is idempotent; an interrupted `--apply`
  resumes from the journal. The journal records a fingerprint of both stores
  (hash of the `projects.json` bytes and of the canonical workspace settings
  view) after each step, plus the store and expected result of a step in flight.
  A resume whose stores differ from that record (someone edited them after the
  interruption) is refused with a pointer to `--rollback`; a dry run over an
  interrupted migration reports `interrupted` instead of planning over it. `--rollback` restores both stores (the newest
  backup by default; stores that did not exist are removed).
- **Rules** (plan v5): 1 a folder in several rows, default of none and in no
  `workspaceFolders` → `context`; 2 project ↔ row by shared folders (rows whose
  default folder the project lists win, then any shared folder; none → a new
  `folders` row); 3 a `repo` candidate in several rows → owned by the row that
  has it as default, `context` elsewhere, losers get `relatedProjectIds`; 4 a
  row without a project → new empty project (name from the overlay label; icon
  and colour stay on the row overlay, the project schema has no such fields);
  5 `#clone-` overlays fold into their base row, the alias is kept in
  `meta.workspaceCloneAliases`; 6 other folders of a paired row are `repo` only
  when they were in `workspaceFolders`; 7 `workspaceFolders` outside the
  registry join the project's row as disabled `repo` folders.
- **Conflicts** block the write: two candidate rows, two projects on one row,
  an empty project, a default folder in several rows or owned by nobody, a
  default folder that would become `context` (I3), and any folder that would
  see a host it did not see before (`visibility_widened`).
- **`--map`:** `{ "resolve": { "projectWorkspace": { "<projectId>": "<workspaceId>" | "new" },
  "folderOwner": { "<folder>": "<workspaceId>" }, "folderRole": { "<workspaceId>": { "<folder>": "repo" | "context" } } },
  "grants": [{ "project": "<projectId>", "folder": "<folder>" }] }`. `grants`
  (a `repo` folder the project did not see before) apply only with
  `--allow-grants` and are reported separately; the boot never grants.
- **Report:** pairs, new rows and projects, roles, narrowed folders (hosts a
  folder no longer sees), grants, and `browserPolicyChanges`: folders whose
  inherited Chrome consent changes because their registry row became unambiguous
  (`lib/browser/policy-store.js` `resolveBrowserPolicy`), and
  `browserPolicyKeyChanges`: folders whose effective policy key
  (`resolveBrowserPolicyKey`) moves, e.g. a folder that inherited row A's policy
  and becomes `context` in A.
- **Server boot** (`runWorkspaceModelStartup`): v2 → invariant check in the log;
  legacy → dry run, written to the log and to
  `data/workspace-model-migration-report.json` (status `pending`,
  `legacy-conflicts`, `migrated`, `v2`, `interrupted` with the journal path, or
  `error`). An in-progress journal is never planned over: without the flag the
  boot reports `interrupted`; with it the boot resumes only when the journal
  fingerprints still match. Applying at boot is opt-in
  with `CRETLI_WORKSPACE_MODEL_AUTO_MIGRATE=1` until the registry write point
  enforces I1-I3 (stage 3); without that enforcement a v2 install would let new
  rows break the invariants. The flag is ignored (with a warning) while another
  live process holds the data dir's `delegation-owner.lock`, because the boot
  runs before the server takes that lock itself; the boot also writes only under
  the migration lock and re-checks the owner lock once it holds it.

## Data model

```text
Project      { id, name, slug, notes, workspaceFolders[], environments[], triggers, createdAt, updatedAt }
  triggers   { packages[], urls[], screens[{ pattern, note }] }   phone context matching (docs/companion.md)
Environment  { id, kind: local|staging|production|other, label, app?, hosts[], access[] }
  app        { workspaceFolder, appId }        link to an app of the apps registry (lib/apps/)
Host         { id, alias, hostname, port = 22, user, jumpHostId?, keyRefs[], hostKeyFingerprints[], keyMatches[]?, notes }
  keyMatches { fingerprint: SHA256:…, at }     written by a successful key test (stage 2)
Access       { person, via: key|password-manager|other, keyRef?, since, revokedAt?, note }
```

- `workspaceFolders` are absolute paths of folders from the workspace registry.
  They decide which chats see the project over MCP.
- `triggers` tell the Cretli Android app which project an open app or page
  belongs to (`lib/projects/triggers.js`): `packages` are Android application
  ids, `urls` are `host[:port][/path]` patterns (`*.` matches subdomains, `*` in
  the path matches the rest; a scheme is stripped), `screens` pair a screen name
  or URL path pattern with a short hint for the agent. Screen notes go through
  the same secret scan as other text. Triggers are not in the agent MCP view.
- `slug` is derived from the name when left blank and must be unique (409 on a
  duplicate).
- `keyRefs` are free text in stage 1: a key name, a file path or a fingerprint.
  From stage 2 a successful key test adds the key's SHA256 fingerprint, which
  points at a record of `data/ssh-keys.json`.
- `hostKeyFingerprints` are confirmed by a human, in `ssh-keygen -l` format
  (`SHA256:<43 chars>` or `MD5:xx:…`).
- `id` of an environment or host may be supplied by the client (`[A-Za-z0-9_-]{1,64}`)
  so edits stay stable; otherwise the server generates one. Host ids are unique
  across the whole registry.

## Validation

Every object is checked against a field whitelist; an unknown field is a 400
(`projectInvalid`). The response names the field path (`environments[0].hosts[1].alias`)
and never echoes the rejected value.

- `alias`: `^[A-Za-z0-9_][A-Za-z0-9._-]{0,62}$`
- `hostname`: `^[A-Za-z0-9_:][A-Za-z0-9._:-]{0,252}$` (DNS name, IPv4 or IPv6)
- `user`: `^[A-Za-z_][A-Za-z0-9._-]{0,63}$` or empty (ssh default)

None of them allows spaces, newlines, `%`, `!`, wildcards or a leading `-`, so a
value cannot inject an `ssh_config` directive or a command-line option when
stage 3 writes the config.

### Bastions (`jumpHostId`)

Exactly one hop is supported:

| Case | Result |
| --- | --- |
| Host points at itself | 400 `projectBastionSelf` |
| Host points at an id that does not exist | 400 `projectBastionUnknown` |
| Bastion has its own `jumpHostId` (A → B → C) | 400 `projectBastionChain` |
| Removing a host (or its project) still used as a bastion | 409 `projectBastionInUse` |

A bastion may live in another project of the same registry.

## Metadata, not secrets

The registry stores *where* things are and *which* key is used, never the
secrets themselves. Every text field is rejected with 400
`projectSecretRejected` when it looks like a secret:

- anything `lib/secret-scan.js` (`findSecretLeaksInText`) flags: API tokens,
  private key headers;
- any PEM block header (`-----BEGIN …-----`), including certificates;
- `password=`, `passwd=` or `secret=` (case-insensitive).

The check is a guard against accidental pastes, not a full scanner. Do not put
passwords, private keys or tokens in notes; use a password manager and record
only a reference (`via: password-manager`).

## REST API

All routes need a signed-in session (401 without one) and the CSRF header for
mutations. Widget and MCP-integration tokens get 403. Responses are `no-store`.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/api/projects` | `{ projects }` (full records) |
| GET | `/api/projects/:id` | `{ project }` or 404 |
| POST | `/api/projects` | 201 `{ project }` |
| PATCH | `/api/projects/:id` | `{ project }`; omitted top-level fields keep their value, `environments` is replaced as a whole |
| DELETE | `/api/projects/:id` | `{ ok: true }`, 404 or 409 |

Errors are `{ ok: false, error, field? }` with the codes listed above.

## What MCP exposes

| Tool | Arguments | Returns |
| --- | --- | --- |
| `project_list` | none | `{ projects: [{ id, name, slug, environments: [{ id, kind, label, hosts: <count> }] }] }` |
| `project_show` | `project`: id or slug | `{ project: { id, name, slug, workspaceFolders, environments: [{ id, kind, label, app?, hosts: [{ id, alias, hostname, port, user, jumpHostId?, hostKeyFingerprints }] }] } }` |

Both tools are read-only (allowed in Plan, Ask and Scout chats) and only see
projects whose `workspaceFolders` include the calling chat's workspace folder
(compared with `samePath`). A project of another workspace is reported as
`NOT_FOUND`. The views are built field by field, so they never contain:

- `access[]` (who has access and since when),
- `notes` of projects and hosts,
- key locations (`keyRefs`, `access[].keyRef`),
- the registry `instanceId`.

This limits noise and casual exposure in agent transcripts. It is **not** a
security boundary: an agent runs as the same OS user and can read
`data/projects.json` directly.

A chat working in a leaf worktree uses the worktree folder as its workspace;
add that path to `workspaceFolders` if agents there need the project.

## Keys

Stage 2: an inventory of the SSH keys of this Cretli instance and a human-run
test of which key opens which host. UI: the **Keys** tab of the Projects panel
(inventory) and **Check key** next to every host on a project card.

### Inventory

**Scan keys** (`POST /api/projects/ssh/keys/refresh`) collects public data only:

| Source | Command / read |
| --- | --- |
| Keys on disk | `ssh-keygen -lf ~/.ssh/<name>.pub` and the `.pub` text |
| Keys in the agent (also the Bitwarden agent) | `ssh-add -L`, then `ssh-keygen -lf` over a temporary file with those public lines |
| Host suggestions | aliases of `~/.ssh/config`, each resolved with `ssh -G -- <alias>`; unhashed `~/.ssh/known_hosts` entries (hashed entries are only counted) |

A private key file is never opened, read or passed to a command by the
inventory. A file that looks like a private key (`id_*`, `*.pem`, `*.key`)
without a `.pub` sibling is reported by name only, with the command the human
can run to create the public key.

Records live in `data/ssh-keys.json` (atomic write, mode `0o600`):

```text
Key { fingerprint: SHA256:…, type, bits?, comment, publicKey,
      location { kind: file|agent|bitwarden|external, path?, itemName?, instance },
      firstSeen, lastSeen }
```

There is one record per fingerprint **and instance**: `instance` is the host
name of the machine (or WSL distribution) running Cretli, and a key test only
uses records of the current instance. A key found on disk is `file` (with the
private key path, which only OpenSSH opens); a key found only in the agent is
`agent`. The human can relabel a non-file key as `bitwarden` or `external` and
give it an item name (`PATCH /api/projects/ssh/keys/:fingerprint`); a later
scan keeps that label.

Files Cretli writes under `~/.ssh` (and nothing else there):

| File | Mode | Purpose |
| --- | --- | --- |
| `~/.ssh/cretli-keys/<hex>.pub` | dir `0o700`, file `0o600` | public key of an agent/Bitwarden key, so `IdentityFile` selects exactly that key from the agent. `<hex>` is the SHA256 digest in hex, so a fingerprint with `/` never becomes a path |
| `~/.ssh/cretli-known_hosts` | `0o600` | host keys a human confirmed in the UI |

`~/.ssh/known_hosts` of the user is never written.

### Key ↔ host test

`POST /api/projects/hosts/:hostId/key-test { keyFingerprint, bastionKeyFingerprint? }`
— a human-only action: there is **no MCP tool** for it, and the route needs a
signed-in session (widget and MCP-integration tokens get 403). The UI suggests
candidates (`GET /api/projects/hosts/:hostId/key-candidates`: `IdentityFile`
entries of `ssh -G <alias>` that match an inventoried key, plus keys that
matched before).

One key per hop. A host with a bastion (`jumpHostId`, one hop only) needs a key
for the bastion as well; without it the result is `jump-needs-key` and nothing
runs. Host, user, alias and key path values with a leading `-`, whitespace, a
line break, `%`, `$`, a quote or `#` are rejected (400 `sshUnsafeValue`) before
anything runs. The same check covers paths Cretli builds itself (the
`~/.ssh/cretli-*` files under `HOME`, key paths on disk, the probe file in the
OS temp dir): a `HOME` or temp directory whose path contains such a character
also gives `sshUnsafeValue`, so key tests cannot run from that account until
the path changes.

A test whose result would be recorded on a host or bastion that already holds
`LIMITS.keyRefs` (20) key references, none of which is the tested fingerprint,
is rejected with 409 `sshKeyRefsFull` (field `target.keyFingerprint` or
`bastion.keyFingerprint`). This check runs before any `ssh` subprocess and
before the per-endpoint rate limit, so it does not use up a test attempt;
remove an unused key reference from that host first.

Every call is `execFile` with an argv array (never a shell) and a temporary
config file: a private directory (`0o700`) under the OS temp dir holding the
config (`0o600`), removed after the attempt also when it fails.

```text
ssh -F <tmp>/config -- <target alias> true
```

```text
Host <bastion alias>                       # only with a bastion
  HostName … / User … / Port …
  IdentityFile <chosen key of this hop>
  IdentitiesOnly yes
  PreferredAuthentications publickey
  BatchMode yes
  StrictHostKeyChecking yes
  UserKnownHostsFile ~/.ssh/cretli-known_hosts
  ConnectTimeout 5
  ConnectionAttempts 1

Host <target alias>
  … the same set with the target's key …
  ProxyJump <bastion alias>
```

The options are in the file rather than in `-o`/`-i` because the ProxyJump
child process inherits `-F`, while command-line options only apply to the
target (ssh(1)). With `-F` neither `~/.ssh/config` nor the system config is
read. For a `file` key `IdentityFile` is the private key path; for an
agent/Bitwarden key it is `~/.ssh/cretli-keys/<hex>.pub`. When a `file` key is
not loaded in the agent, `ssh-keygen -y -P '' -f <key>` checks first whether it
is encrypted (an encrypted key without the agent gives `needs-agent`; the
printed public key is discarded).

Results (each names the hop: `target` or `bastion`):

| Result | Meaning |
| --- | --- |
| `matched` | login succeeded; the fingerprint is added to `keyRefs` and `keyMatches` of the host (and of the bastion with its key) |
| `denied` | the server refused the key |
| `needs-agent` | encrypted key file and the key is not in the agent |
| `jump-needs-key` | no key chosen for the bastion |
| `host-key-unknown` | the host key is not in `cretli-known_hosts`; the response carries its fingerprints |
| `host-key-changed` | the key differs from the confirmed one: hard stop, no override in the UI |
| `timeout` | connection timed out |
| `rate-limited` | the endpoint budget is used up; nothing ran |
| `error` | anything else (refused, DNS…), with the last stderr line |

Classification uses the exit code and stderr; the recognised OpenSSH messages
are frozen in `tests/fixtures/ssh-stderr/`.

### Host keys

Host keys are checked in order: the bastion first, then the target. While the
bastion has no confirmed key, the target is not contacted.

- **Direct host or bastion:** `ssh-keyscan -p <port> -- <hostname>`.
- **Target behind the bastion:** `ssh-keyscan` cannot go through a jump host,
  so Cretli runs the same `-F` config where only the target block has
  `StrictHostKeyChecking accept-new`, `UserKnownHostsFile <empty tmp file,
  0o600>` and `PreferredAuthentications none` (authentication fails on
  purpose), then `ssh-keygen -lf <tmp known_hosts>` gives the fingerprint. The
  bastion block stays strict with `cretli-known_hosts`.

`host-key-unknown` shows the fingerprints; compare them through another channel
(hosting panel, administrator) and press **Trust this host key**
(`POST /api/projects/hosts/:hostId/host-key/confirm { hop, fingerprint }`). Only
then is the key appended to `~/.ssh/cretli-known_hosts` and its fingerprint to
the host's `hostKeyFingerprints`. A fetched key stays confirmable for 15 minutes
in server memory.

### Rate limit

At most **3 connections per real endpoint** (`hostname:port`) in 10 minutes,
host-key fetches included. A connection through a bastion counts for both
endpoints, so two targets behind one bastion share its budget. Over the limit on
any hop the result is `rate-limited` and nothing runs. Tests run one at a time
and are never retried automatically.

### Threat model

- **What Cretli protects:** private key material is never read, copied or sent
  by Cretli. Private key files are opened only by OpenSSH (`ssh` and
  `ssh-keygen -y`); Cretli receives only public keys and fingerprints.
  The registry and `ssh-keys.json` hold public data and locations.
  Tests cannot be started by an agent (no MCP tool), cannot pick extra keys
  (`IdentitiesOnly`, one `IdentityFile` per hop), cannot prompt
  (`BatchMode`), never trust a new host key silently (`StrictHostKeyChecking
  yes`, confirmation in the UI), and cannot hammer a server (rate limit).
- **What it does not protect against:** an agent runs as the same OS user and
  can use `ssh` and the SSH agent directly; the hiding of key data from MCP is
  noise reduction, not a security boundary. A compromised account or agent
  socket is out of scope.
- **Trust in the user's ssh config:** suggestions run `ssh -G <alias>`, which
  evaluates `~/.ssh/config` including `Include` and `Match`. A
  `Match exec "<command>"` line runs that local command. Cretli treats the
  user's own config as trusted (it is the same as running `ssh` in a terminal).
  The key test itself does not read the user's config (`-F`).

### WSL and Windows

WSL and Windows are separate machines for SSH: they have separate HOME folders
(`/home/<user>/.ssh` vs `C:\Users\<user>\.ssh`) and separate agents. Cretli
running in WSL sees only the WSL `~/.ssh` and the agent behind `SSH_AUTH_SOCK`
in WSL. The Bitwarden SSH agent usually runs on the Windows side (a named
pipe); it is visible in WSL only through a bridge (for example `npiperelay` +
`socat` exporting `SSH_AUTH_SOCK`). Without a bridge, `ssh-add -L` in WSL
reports no agent and Bitwarden keys do not appear.

That is why every key record carries `location.instance`: a key seen by the
Windows instance (or another machine) is a different record, and a key test
only uses keys of the instance that runs it.

## Connect

### Generated ssh config

Each Cretli instance writes one file, `~/.ssh/config.d/cretli-<instanceId>`
(`instanceId` is the random id stored in `data/projects.json`, so two instances
never share or overwrite a file). `config.d` is created `0o700`, the file is
written `0o600` atomically (tmp with `O_EXCL|O_NOFOLLOW`, then rename). The
first line is a marker naming the instance; Cretli refuses to overwrite a file
without its own marker, a symlink in place of the file, or a `config.d` that is
a symlink, owned by another user or writable by others.

The file is **self-contained**: every registry host gets a full `Host <alias>`
block with `HostName`, `User`, `Port`, `IdentitiesOnly yes`, `IdentityFile`
(the private key path for a file key; `~/.ssh/cretli-keys/<fp>.pub` for an
agent or Bitwarden key) and `UserKnownHostsFile ~/.ssh/cretli-known_hosts
~/.ssh/known_hosts`. `ProxyJump` only names another alias of the same file, and
the bastion has its own full block. Only that allowlist is ever written:
`ProxyCommand`, `LocalCommand`, `Match`, `Include` and values with `%`, `!`,
wildcards, whitespace or line breaks are refused. A host whose alias is used
twice, whose values are unsafe or whose bastion is unavailable is left out of
the file (the panel shows why).

`~/.ssh/config` is **never written**. The Projects panel shows the line

```
Include ~/.ssh/config.d/cretli-<instanceId>
```

to add at the top of `~/.ssh/config` (before the first `Host`/`Match`) and
reads the file to tell whether the line is there.

### Alias conflicts

Only when the `Include` line is present, Cretli checks whether a block or
pattern of the user's own config captures a Cretli alias (ssh uses the first
value it finds, so a user block above the `Include` wins). It runs `ssh -G`
against a temporary `0o600` copy of `~/.ssh/config` without the Cretli
`Include`, once for the alias and once for a random control alias, replaces
the alias token by the control alias in the first output and compares the full
set of key/value pairs. Any difference (`hostname`, `user`, `port`,
`proxycommand`, `identityagent`, …) is a conflict. A conflict only changes the
manual command shown in the panel; **Connect** is never affected.

### Connect and the manual command

**Connect** (`POST /api/projects/ssh/connect { alias, workspaceFolder?,
workspaceFile? }`) regenerates the file and starts a Cretli task run:

```
ssh -F ~/.ssh/config.d/cretli-<instanceId> -- <alias>
```

The run opens in the Tasks terminal. Its workspace is the current view's
folder when that folder belongs to the project, otherwise the project's first
workspace folder. Errors: alias not in the registry → 400 `sshAliasUnknown`,
project without a workspace folder → 400 `projectNoWorkspace`, alias left out
of the generated file → 409 `sshAliasNotInFile`.

`-F` makes ssh read **only** the generated file: the whole user config
(`~/.ssh/config`) and the system config are skipped, including your own
`IdentityAgent`, `ServerAliveInterval`, `ControlMaster` or `Host *` defaults.
Connect therefore behaves the same with or without the `Include` line and
cannot be redirected by a user block. Use the manual command in your own
terminal when you need those settings.

The first interactive connection to a host whose key is not yet in
`~/.ssh/cretli-known_hosts` or `~/.ssh/known_hosts` asks you to confirm the
host key in the terminal (PTY); the answer `yes` stores it in
`~/.ssh/cretli-known_hosts` (the first `UserKnownHostsFile`). Compare the
fingerprint with one from another channel before you accept it, or confirm it
first with **Check key**.

The panel also shows the command for any terminal: `ssh <alias>` when the
`Include` line is at the top of `~/.ssh/config` and the alias has no conflict,
otherwise `ssh -F ~/.ssh/config.d/cretli-<instanceId> <alias>`.

`POST /api/projects/ssh/config/refresh` regenerates the file and returns
`{ file, displayFile, includeLine, include: { present, beforeFirstHost, line },
conflictCheck: skipped|ok|unavailable, hosts: [{ hostId, alias, inFile,
skippedReason?, conflict, conflictKeys, manualCommand }] }`. Both routes follow
the REST rules above (session, CSRF, no widget/MCP tokens); no MCP tool starts
a connection.

## Mixed platform scenarios

Module `languages`, `platforms` and profile `executionTarget` are independent.
See [mixed project profiles and finite scenarios](project-scenarios.md) for
validated .NET/Linux examples, a shared Android/Web/ESP32 tree, local firmware
simulation, ordered Apps readiness and cleanup of owned runs. New platform
labels do not require changes to project navigation.
