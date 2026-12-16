# ESP32: project firmware, USB provisioning and OTA

Cretli owns board registration, private device tokens, USB transport, generic
provisioning, firmware validation, guarded LAN transport and OTA outcomes.
Applications own their entire firmware source, build toolchain, protocol,
application diagnostics/MCP, test patterns and physical acceptance tests.
Cretli contains no printer firmware or printer commands.

## Project releases

An installable project provides `firmware/esp32/<project-id>/release/` in the
selected workspace. Project ids contain lowercase letters, digits, `_` and `-`.
Cretli lists at most 100 projects and never compiles code from an HTTP request.
No configured workspace/project means no implicit bundled firmware.

`manifest.json` contains `schemaVersion: 1`, `board: "esp32"`, `name`, `version`
and exactly four distinct `parts` with `file`, `address`, `size`, and `sha256`:

| File | Flash address |
| --- | --- |
| bootloader.bin | 0x1000 |
| partitions.bin | 0x8000 |
| boot_app0.bin | 0xe000 |
| firmware.bin | 0x10000 |

The backend verifies fixed filenames, addresses, sizes and hashes; real paths
must remain within the workspace and release directory. Symlink escapes fail.
The browser verifies every downloaded part before touching the board. OTA takes
only the application image, validated by `lib/esp32-ota/image.js`.

Authenticated, workspace-scoped reads:

- `GET /api/esp32-ota/firmwares?workspaceFolder=...`
- `GET /api/esp32-ota/firmwares/<project-id>/manifest.json?workspaceFolder=...`
- `GET /api/esp32-ota/firmwares/<project-id>/<part>?workspaceFolder=...`

The existing register/status/inspect/deploy endpoints remain. Widgets and MCP
integrations cannot use the HTTP device administration API. Uploads retain
confirmation, SHA checks, workspace isolation, bounded network requests and
uncertain outcome reconciliation; they never automatically repeat a flash.

## Declarative application configuration

An optional `provisioning` section in the project manifest describes additional
fields and actions. It contains JSON only; no application JavaScript or HTML is
loaded into Cretli. Labels render as text in existing cr-* components.

```json
{
  "provisioning": {
    "fields": [{ "key": "peerAddress", "label": "Sensor peer", "type": "text", "default": "" }],
    "actions": [{ "label": "Find peers", "command": "scan-peers", "target": "peerAddress", "result": "peers", "value": "address", "labelKey": "name" }],
    "connection": { "port": 1234, "label": "Application connection", "hint": "Use this in the owning application." }
  }
}
```

Up to 12 text/number fields and 8 explicitly clicked actions are supported.
Action params are bounded JSON. `extraFields` can map selected response metadata
to other declared fields. Application fields cannot override Wi-Fi credentials,
token, request ids or core device metadata. USB save still writes once and
reconciles a lost acknowledgement using a persisted configuration receipt.
Diagnostics retain bounded versions/timings/reset codes; configuration values,
raw replies, Wi-Fi names and tokens are excluded. Application command names are
redacted to `application-command` in the generic log.

## Firmware contract

A project firmware implements the existing `cretli-usb-v1` JSON-lines handshake
(`info`, `configure`, request ids, optional configuration receipts) and the
`cretli-esp32-ota-v1` HTTP status/OTA contract. It owns every implementation file,
including Wi-Fi and OTA handlers; Cretli owns only the host-side protocol client.
Keep compatibility identifiers and persisted settings stable when moving source.

Project-owned tooling can import the stable host adapter
`lib/esp32-ota/project-client.js` using an explicitly configured
`CRETLI_ESP32_CLIENT_MODULE` absolute path. This exports the generic device
registry, guarded endpoint resolver and application-image validator. Application
logic stays outside Cretli. The registry never puts tokens in public outputs.

## Application ownership

Application firmware, its tooling and its history live in the project that owns
the device, not in Cretli. Cretli keeps only the generic registry, endpoint
resolver and image validator described above.

## Local scenario simulation

Mixed project scenarios default to `esp32-dry-run` with an explicit
`executionTarget: simulation`. See [project scenarios](project-scenarios.md)
and `docs/examples/project-platforms.js`. There is no live-mode override.

`lib/esp32-ota/dry-run.js` reuses the release reader's fixed four-part contract:
`schemaVersion: 1`, ESP32 board, bounded name/version, exact filenames and flash
addresses, positive bounded sizes and lowercase SHA-256. Manifest reads are
limited to 32 KiB and each part to 2 MiB. Regular-file reads stay bounded even
if the file grows. Paths and real paths are confined before file contents are
read; a layout preflight rejects malformed/oversize/path-escape artifacts before
starting scenario Apps. Missing parts fail preflight; hash failures at the
ordered validation step stop dependent steps and clean up earlier owned runs.

The returned `plan` contains only local read/validation operations and
`deviceWrites: 0`; `validation.ok` and validated part metadata describe the
outcome. This code has no device registry, token, USB, HTTP transport, firmware
build or OTA service dependency. It neither contacts a board nor downloads a
release. Firmware builds remain explicit project Tasks outside the scenario
HTTP request. Existing USB/logs/OTA endpoints and their confirmations remain
unchanged. Tests inject production transport/token/build traps and require zero
calls for success, missing parts and bad checksums.
