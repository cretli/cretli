# Cretli read-only server agent

Scripts installed on customer Debian 12 / Ubuntu 24.04 hosts so Cretli can run a
read-only security audit over SSH with a dedicated, restricted key and, when
installed with `--with-ops`, two approved write operations (security upgrade and
restart of listed services) with a second, separate key. They contain no Cretli
code; the collector, key management and UI live in Cretli itself.

| File | Installed as | Purpose |
| --- | --- | --- |
| `cretli-agent` | `/usr/local/bin/cretli-agent` (root:root 0755) | Forced SSH command of `cretli-audit` |
| `root-helper` | `/usr/local/lib/cretli-agent/root-helper` (root:root 0755) | Privileged read-only collector, reached through one sudoers rule |
| `cretli-ops` | `/usr/local/bin/cretli-ops` (root:root 0755, `--with-ops`) | Forced SSH command of `cretli-ops` |
| `ops-helper` | `/usr/local/lib/cretli-agent/ops-helper` (root:root 0755, `--with-ops`) | Root operations broker: registry, lock, transient unit |
| `ops-exec` | `/usr/local/lib/cretli-agent/ops-exec` (root:root 0755, `--with-ops`) | Runs one operation inside `cretli-op-<id>.service` |
| `apt-ops-main.conf.in` | `/etc/cretli-agent/apt-ops-main.conf.in` (root:root 0644, `--with-ops`) | Template of the APT configuration for `security-upgrade` |
| `install.sh.tmpl` | rendered by Cretli, run once as root | Creates the accounts, sudoers rules, key lines and (bastion) sshd drop-in |
| `uninstall.sh` | run as root | Removes everything the installer created |
| `snapshot.schema.json` | not installed | JSON Schema of `snapshot` output (shared with the Cretli collector) |

## What it does

- `cretli-agent` reads only `SSH_ORIGINAL_COMMAND`, splits it on spaces without
  `eval` or globbing and accepts a fixed grammar; anything else returns
  `{"error":"bad-request"}` with exit code 2 and runs nothing:
  - `version`;
  - `snapshot`;
  - `logs <source> <since> <lines>` with `source` = `auth`, `sshd`, `fail2ban` or
    `unit:<name>` listed in `/etc/cretli-agent/log-units` (root:root 0644, empty
    by default), `since` = `<N>h` or `<N>d` up to 7 days, `lines` up to 500.
- `root-helper` validates the verb and every argument again on its own, refuses
  to run when it or any parent directory is not root-owned or is writable by
  group/others, uses fixed absolute program paths and reads no environment.
  Verbs: `sshd-config`, `authorized-keys`, `ports`, `journal`, `fail2ban`,
  `snapshot`, `ops-history`.
- `ops-history <sinceEpoch>` (audit key) returns the operations registry as
  JSON: `[{ operationId, instanceId, verb, arg, state, reason?, startedAt,
  finishedAt, result, unitActive }]`, oldest first, at most the newest 500
  operations started or finished since `sinceEpoch` (running ones always).
  It never writes the registry; for a `running` record it only asks systemd
  whether `cretli-op-<id>.service` is still `active|activating|deactivating|reloading`
  (`unitActive`). Without `--with-ops` it returns `{"installed":false}`.
- `authorized-keys` covers every account from `getent passwd` (including
  `nologin`/`false` shells; `/etc/passwd` fallback reported as
  `accountsSource: "passwd-only"`) and every path of the effective
  `AuthorizedKeysFile` (`%u`, `%h`, `%%` and relative paths expanded; other
  tokens reported as `unsupported-token`). Files of non-root accounts are read
  **as that account** (`runuser -u <user> -- test -f` then `head -c 262145`,
  each under `timeout 5`), so a symlink to `/etc/shadow` yields only what the
  user could read anyway; FIFOs and devices are rejected, files over 256 KiB are
  `too-large`. Only fingerprints, key types, comments (64 characters) and option
  names (`command`, `from`, `restrict` values) are returned, never key material
  or non-key lines (they are only counted). It also reports alternative sources
  (`AuthorizedKeysCommand`, `AuthorizedPrincipalsFile/Command`,
  `TrustedUserCAKeys`), whether any `Match` block exists in `sshd_config` or an
  `Include`d file (`"unknown"` when an Include cannot be expanded), and a SHA-256
  over all those files (`sshdConfigFilesHash`), because `sshd -T` without `-C`
  shows only the default context.
- `snapshot` (`schemaVersion: 2`, see `snapshot.schema.json`; version 1 had no
  `ops` field and is still accepted by the schema): OS, kernel,
  uptime, reboot-required, pending updates (all/security and names),
  unattended-upgrades, `openssh-server` version, accounts (uid, shell,
  sudo/wheel/adm/root membership, password locked/set/empty — never hashes),
  authorized keys as above, selected `sshd -T` fields plus hashes, listening
  ports, ufw/nftables, fail2ban jails (counts only), recent successful logins
  and failed logins of the last 24 h aggregated per /24 (IPv4) or /48 (IPv6).
  Full addresses and names typed for non-existent accounts (often mistyped
  passwords) never leave the host. Non-Debian/Ubuntu systems return
  `status: "unsupported"`; a missing tool is reported as `absent`. The `ops`
  field reports `installed`, the `restartUnits` list and the fingerprints of
  the `cretli-ops-managed` key lines (read as `cretli-ops`).
- `journal` masks names in `Invalid user <x>` / `invalid user <x>` lines as
  `<invalid-user>` before output.

## What it does not do

- The audit key has no shell, no write operations, no package installs or
  upgrades, no service restarts and no configuration changes. Write operations
  exist only with `--with-ops`, only through the separate operations key and
  only as described in [Operations](#operations); there is no reboot, no
  package install/removal and no arbitrary command.
- No key material, password hashes, raw failed-login lines or full client
  addresses in any output.
- The installer does not manage Cretli keys or settings; it only installs the
  key line it was rendered with.

## Installation

Cretli renders `install.sh.tmpl` with the audit public key and its instance id
and delivers it together with `cretli-agent` and `root-helper`. Review the
arguments, keep a recovery console open, then run as root:

```sh
sh install.sh --target --from 198.51.100.7                      # audited host
sh install.sh --bastion-for 10.0.0.5:22 --from 198.51.100.7     # jump host only
sh install.sh --target --bastion-for 10.0.0.5:22 --from 198.51.100.7 --from 10.0.0.1
```

- `--from` (repeatable, required) lists the addresses/CIDRs the key may connect
  from: Cretli's own addresses for hosts reached directly, the bastion address
  as seen by the target for hosts behind a bastion. An empty list is refused.
- The account `cretli-audit` is a system user with a locked password and
  `/bin/sh` (needed to run the forced command), not in any sudo group.
- The sudoers rule `cretli-audit ALL=(root) NOPASSWD: /usr/local/lib/cretli-agent/root-helper`
  is validated with `visudo -cf` in a temporary file before it is moved into
  `/etc/sudoers.d/cretli-agent`.
- `authorized_keys` keeps **exactly one** line marked
  `cretli-audit-managed:<instanceId>` and replaces it idempotently (sshd uses the
  first line matching a key). Another line with the same key but without the
  marker makes the installer stop. Line shape:
  - target: `restrict,from="…",command="/usr/local/bin/cretli-agent"`;
  - bastion: `restrict,port-forwarding,permitopen="<host>:<port>",…,from="…",command="<cretli-agent or /bin/false>"`.
- Bastion mode also writes `/etc/ssh/sshd_config.d/50-cretli-audit.conf`
  (`Match User cretli-audit` with `AllowTcpForwarding local`, `PermitListen none`,
  `AllowStreamLocalForwarding no`, `PermitTunnel no`, no X11/agent/TTY), because
  `port-forwarding` would otherwise also allow remote (`-R`) forwarding. The
  installer requires `sshd_config` to `Include /etc/ssh/sshd_config.d/*.conf`,
  runs `sshd -t` (restoring the previous state on failure), verifies the
  effective values with `sshd -T -C user=cretli-audit,…` and only then reloads
  sshd. A `Match` in a drop-in applies until the end of that file; Debian and
  Ubuntu include `sshd_config.d/*.conf` at the top of `sshd_config`, and files
  loaded earlier (for example `50-cloud-init.conf`) win for single values, so the
  `sshd -T -C` verification is the only source of truth.
- If `AllowUsers`/`AllowGroups` is set, the installer prints a reminder to add
  `cretli-audit`.

## Operations

Installed only with `--with-ops --ops-key <file.pub>` (target role):

```sh
sh install.sh --target --from 198.51.100.7 --with-ops --ops-key cretli-ops.pub
```

- Account `cretli-ops` (system user, locked password, `/bin/sh`, home
  `/var/lib/cretli-ops`) with exactly one line marked
  `cretli-ops-managed:<instanceId>`:
  `restrict,from="…",command="/usr/local/bin/cretli-ops"` (same `from=` list as
  the audit key). The operations key must differ from the audit key; the audit
  key never gets access to `cretli-ops` and the operations key never reaches
  `cretli-agent`.
- Sudoers: `cretli-ops ALL=(root) NOPASSWD: /usr/local/lib/cretli-agent/ops-helper`
  in `/etc/sudoers.d/cretli-ops`, validated with `visudo -cf` first.
- The installer is idempotent and running it again with `--with-ops` on a host
  installed earlier only adds the operations part; the audit part is unchanged.
  Without the flag nothing of the operations part is installed.
- Verbs of the `cretli-ops` wrapper (anything else: exit 2, nothing runs; the
  root `ops-helper` validates everything again):
  - `security-upgrade <operationId> <instanceId>`;
  - `restart <operationId> <instanceId> <unit>.service`, only for units listed in
    `/etc/cretli-agent/restart-units`.
  `operationId` is a UUID v4 chosen by Cretli.
- Lifecycle: the registry is `/var/lib/cretli-agent/ops/<operationId>.json`
  (root 0700, files 0600, atomic writes). `ops-helper` takes a `flock` on
  `ops/.lock`, deletes finished records older than 90 days, marks a `running`
  record `failed`/`lost` when it is older than 60 s and its unit
  `cretli-op-<id>` is no longer active, returns the stored state for a known id
  (no second run), answers `busy` (exit 3) while another operation runs, and
  otherwise records `running` and starts the unit with `systemd-run` while still
  holding the lock (`Type=exec`, `KillMode=mixed`, `RuntimeMaxSec=900`,
  `TimeoutStopSec=300`). It then waits up to 16 minutes for the final state and
  returns `running` if the operation is still going (Cretli then asks
  `ops-history`). The unit does not depend on the SSH session: a dropped
  connection does not stop the operation, and repeating the request with the
  same `operationId` waits for the same run.
- `ops-exec` writes the final state (`done`, `failed` with a `reason`, or
  `timeout`). On SIGTERM (after `RuntimeMaxSec`, or a manual
  `systemctl stop cretli-op-<id>`) it forwards the signal to the running child,
  waits until it exits and records `timeout`.
- `security-upgrade` runs `apt-get update` and then `unattended-upgrade`, both
  with `APT_CONFIG=/etc/cretli-agent/apt-ops.conf` and
  `DEBIAN_FRONTEND=noninteractive` and no `-o` options. `apt-ops.conf` only sets
  `Dir::Etc::main` to `/run/cretli-agent/apt-ops-main.conf`, which `ops-exec`
  regenerates every time from `apt-ops-main.conf.in`: it includes
  `/etc/apt/apt.conf` first when that file exists, clears
  `Unattended-Upgrade::Allowed-Origins` and `Origins-Pattern`, allows only the
  distribution security origin and forces `Automatic-Reboot "false"` and the
  three `Remove-*` switches to `"false"`. APT reads that file after
  `apt.conf.d`, so other host settings (proxy and so on) still apply. Result:
  `updatedPackages` (from the unattended-upgrades log) and `rebootRequired`.
- `restart` runs `systemctl restart <unit>`; the result is `activeState` and
  `subState` afterwards.
- Every request is logged as root with `logger -t cretli-ops`
  (`op=… instance=… verb=… arg=… state=…`).

### Allowing a service to be restarted

Add one unit name per line to `/etc/cretli-agent/restart-units` (root-owned,
empty by default), for example:

```sh
printf '%s\n' nginx.service >> /etc/cretli-agent/restart-units
```

Do **not** add `ssh.service` (or `sshd.service`): restarting sshd with a broken
configuration cuts off every SSH access, including Cretli's and yours.

## Uninstall

Run `sh uninstall.sh` as root. It removes the drop-in (only if it still carries
the `cretli-audit-managed` marker; `sshd -t` is checked and the file restored
on failure, then sshd is reloaded), `/etc/sudoers.d/cretli-agent`,
`/etc/sudoers.d/cretli-ops`, `/usr/local/bin/cretli-agent`,
`/usr/local/bin/cretli-ops`, `/usr/local/lib/cretli-agent/`,
`/etc/cretli-agent/`, the operations registry `/var/lib/cretli-agent/`,
`/run/cretli-agent/` and the `cretli-ops` and `cretli-audit` accounts with their
home directories (including `authorized_keys`). To revoke access manually, delete the
`cretli-audit-managed:<instanceId>` line from
`~cretli-audit/.ssh/authorized_keys`.

## Tests

`tests/server-agent.test.js` runs every script with `/bin/sh` against fake
binaries (the `# BEGIN BIN` / `# END BIN` block is the only part a test
replaces; production files have no override mechanism) and the fixtures in
`tests/fixtures/server-agent/`. It also runs `shellcheck` when installed.

`tests/server-agent-ops.test.js` covers the `cretli-ops` wrapper, the
`ops-helper` lifecycle (fake `systemd-run`/`systemctl` that start the real
`ops-exec` copy in the background) and `ops-exec` (SIGTERM, APT argv and
environment, generated APT configuration).

`tests/server-agent-integration.test.js` exercises the real SSH boundary in two
Debian 12 containers (bastion and target) and, for the operations, a Debian 12
container running systemd. It needs Docker or Podman and network access to
build the images, and runs only with `CRETLI_SERVER_AGENT_IT=1`; otherwise it
is skipped with a warning.

## Manual boundary checklist

Use when containers are not available. On two isolated Debian 12 hosts with
OpenSSH, install one as bastion (`--bastion-for <target>:22 --from <your address>`)
and one as target (`--target --from <bastion address>`), then verify:

1. `ssh -J cretli-audit@bastion cretli-audit@target snapshot` returns valid JSON.
2. `ssh -W <other host>:22 cretli-audit@bastion` (destination not in
   `permitopen`) is refused.
3. `ssh -R 0:localhost:22 cretli-audit@bastion` and Unix socket forwarding are
   refused.
4. `ssh cretli-audit@bastion id` prints nothing useful (`/bin/false`), and
   `ssh cretli-audit@target 'snapshot; id'` returns `bad-request`.
5. Make a test user's `~/.ssh/authorized_keys` a symlink to `/etc/shadow`:
   `snapshot` contains no file content for it.
6. Add a known key for a test user: it appears in `snapshot` with the right
   fingerprint. Add `Match User x` / `AuthorizedKeysFile /other` to a file in
   `sshd_config.d`: `sshdConfigFilesHash` changes and `matchBlocks` is `true`.
7. Install the target with `--from <your workstation>` instead of the bastion
   address: the connection through the bastion is refused.
