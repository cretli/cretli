/**
 * Workspaces store schema v3: folder role of the unified project model.
 *
 * `role` is `repo` (the folder belongs to the workspace's project and grants the
 * project's agent visibility) or `context` (extra context only). The empty string
 * means "not set" and reads as `context`, so every existing row keeps granting
 * nothing new. Forward-only, additive column on a STRICT table.
 */
export default Object.freeze({
  version: 3,
  name: 'workspace_folder_role',
  sql: `
ALTER TABLE workspace_folders ADD COLUMN role TEXT NOT NULL DEFAULT '' CHECK (role IN ('', 'repo', 'context'));
`,
});
