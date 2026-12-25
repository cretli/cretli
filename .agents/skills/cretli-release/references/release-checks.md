# Release checks by area

Read the diff and the files; report what you could not verify. Apply only the
areas the release touches. Tests are evidence only when their output is
available; run them only if the user asks, and never against real data.

## MCP tools

- Follow [mcp-changes.md](mcp-changes.md): name, schema, read-only flag, gates,
  callers and tests.
- A renamed or removed tool keeps its alias or is called out as breaking in
  `CHANGELOG.md`.

## Data migrations

- Storage schema changes are new files or steps (`lib/storage/schema/`); an
  already released migration is not edited.
- A change in the logic of a migration step bumps its `version` (function bodies
  are not part of the checksum). Steps that touch user data declare it, so a
  backup is required.
- The step resumes safely after a crash and old data still loads.

## Configuration

- A new or renamed setting or environment variable has a safe default, keeps old
  stored values working and is documented.
- No default widens access: bind address, exposure policy, approval or consent,
  sandbox and read-only guarantees.
- Never open `.env`, `config.json` or files under `data/`; use names and Git
  metadata only.

## Skills

- Each `.agents/skills/<name>/SKILL.md` has a `name` equal to its folder and a
  one-line description that states when to use it.
- Relative links resolve; tool names, parameters, error codes and consents match
  the server code.
- Skills reach other projects without the repository `docs/`, so what an agent
  needs to act is inside the skill folder. A new skill adds a catalog line to
  every prompt.
