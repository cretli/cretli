/**
 * Generated ssh config status and "Connect" for registry hosts.
 *
 * `status()` regenerates `~/.ssh/config.d/cretli-<instanceId>`, reports
 * whether `~/.ssh/config` includes it (read only), and — only when it does —
 * runs the alias conflict check. The manual command is `ssh <alias>` when
 * the Include is present at the top of the file and the alias has no
 * conflict, `ssh -F ~/.ssh/config.d/cretli-<instanceId> <alias>` otherwise.
 *
 * `connect()` always starts `ssh -F <file> -- <alias>` as a task run, so it
 * neither depends on the Include line nor on any user block: `-F` makes ssh
 * skip the user's and the system config entirely. The first interactive
 * connection asks about the host key in the PTY and stores it in
 * `~/.ssh/cretli-known_hosts` (first entry of `UserKnownHostsFile`).
 */

import fs from 'node:fs';
import os from 'node:os';
import { samePath } from '../same-path.js';
import { ProjectStoreError } from './validate.js';
import { createSshKeyInventory, defaultSshRunner } from './ssh-keys.js';
import {
  collectConfigHosts, cretliConfigPaths, detectInclude, renderCretliSshConfig, writeCretliSshConfig,
} from './ssh-config.js';
import { detectAliasConflicts } from './ssh-config-conflicts.js';
import { loadWorkspaceModelContext, projectRepoFolders, storeDataDir } from './workspace-model.js';

/**
 * Workspace folder for the run: the folder of the current UI view when it
 * belongs to the project, else the project's first folder. The project's
 * folders come from the shared resolver (legacy: `workspaceFolders`; v2: the
 * `repo` folders of its registry row, default folder first).
 * @param {any} project
 * @param {string} [currentFolder]
 * @param {import('./workspace-model.js').WorkspaceModelContext} [workspaceModel]
 */
export function pickConnectWorkspace(project, currentFolder, workspaceModel = {}) {
  const folders = projectRepoFolders(project, workspaceModel);
  if (!folders.length) return '';
  const current = String(currentFolder || '').trim();
  if (current) {
    const match = folders.find((folder) => samePath(folder, current));
    if (match) return match;
  }
  return folders[0];
}

/**
 * @param {{
 *   projectStore: ReturnType<typeof import('./store.js').createProjectStore>,
 *   homeDir?: string, dataDir?: string, tmpRoot?: string,
 *   runner?: import('./ssh-keys.js').SshRunner, instance?: string,
 *   launchTask?: ReturnType<typeof import('../apps/task-launcher.js').createTaskLauncher> | null,
 *   uid?: number | null,
 * }} opts
 */
export function createSshConnectService({ projectStore, homeDir, dataDir, tmpRoot, runner = defaultSshRunner, instance, launchTask = null, uid }) {
  const home = homeDir || os.homedir();
  const inventory = createSshKeyInventory({ homeDir: home, dataDir, tmpRoot, runner, instance });

  /** Render and write the file; returns paths and the render result. */
  function regenerate() {
    const instanceId = projectStore.ensureInstanceId();
    const paths = cretliConfigPaths({ homeDir: home, instanceId });
    const projects = projectStore.list();
    const { hosts, pubKeys } = collectConfigHosts({
      projects, keys: inventory.keyStore.list(), instance: inventory.instance, cretliKeysDir: paths.cretliKeysDir,
    });
    for (const record of pubKeys) {
      // An agent key needs its public half on disk so `IdentityFile` can pick it.
      try { inventory.ensureCretliKeyFile(record); } catch { /* A broken record only loses that IdentityFile line's target. */ }
    }
    const rendered = renderCretliSshConfig({ instanceId, hosts, homeDir: home });
    const written = writeCretliSshConfig({ homeDir: home, instanceId, text: rendered.text, uid });
    return { instanceId, paths, projects, rendered, changed: written.changed };
  }

  /** @param {string} file */
  function readUserConfig(file) {
    try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
  }

  return {
    regenerate,
    async status() {
      const { paths, projects, rendered, changed } = regenerate();
      const userConfigText = readUserConfig(paths.userConfig);
      const include = detectInclude({ userConfigText, homeDir: home, file: paths.file });
      let check = { state: 'skipped', conflicts: /** @type {Array<{ alias: string, keys: string[] }>} */ ([]), errors: /** @type {string[]} */ ([]) };
      if (include.present && rendered.aliases.length) {
        const res = await detectAliasConflicts({ aliases: rendered.aliases, userConfigText, homeDir: home, file: paths.file, runner, tmpRoot });
        check = { state: res.available ? 'ok' : 'unavailable', conflicts: res.conflicts, errors: res.errors };
      }
      const inFile = new Set(rendered.aliases);
      const conflictOf = new Map(check.conflicts.map((c) => [c.alias, c.keys]));
      const plainOk = include.present && include.beforeFirstHost && check.state === 'ok';
      const hosts = projects.flatMap((project) => (project.environments || []).flatMap((env) => (env.hosts || []).map((host) => {
        const skip = rendered.skipped.find((s) => s.hostId === host.id);
        const conflictKeys = conflictOf.get(host.alias) || [];
        const plain = plainOk && inFile.has(host.alias) && !conflictKeys.length && !check.errors.includes(host.alias);
        return {
          hostId: host.id,
          projectId: project.id,
          alias: host.alias,
          inFile: inFile.has(host.alias) && !skip,
          ...(skip ? { skippedReason: skip.reason } : {}),
          conflict: conflictKeys.length > 0,
          conflictKeys,
          manualCommand: plain ? `ssh ${host.alias}` : `ssh -F ${paths.displayFile} ${host.alias}`,
        };
      })));
      return {
        file: paths.file,
        displayFile: paths.displayFile,
        includeLine: paths.includeLine,
        include,
        changed,
        conflictCheck: check.state,
        hosts,
      };
    },
    /**
     * Start `ssh -F <file> -- <alias>` in a task run scoped to the chosen workspace.
     * @param {{ alias: unknown, workspaceFolder?: unknown, workspaceFile?: unknown }} input
     */
    connect(input) {
      const alias = String(input?.alias || '').trim();
      const owners = [];
      for (const project of projectStore.list()) {
        for (const env of project.environments || []) {
          for (const host of env.hosts || []) if (alias && host.alias === alias) owners.push({ project, host });
        }
      }
      if (!owners.length) throw new ProjectStoreError('sshAliasUnknown', 400, 'alias');
      const currentFolder = String(input?.workspaceFolder || '').trim();
      const workspaceDir = pickConnectWorkspace(owners[0].project, currentFolder,
        loadWorkspaceModelContext(storeDataDir(projectStore) || dataDir));
      if (!workspaceDir) throw new ProjectStoreError('projectNoWorkspace', 400, 'workspaceFolders');
      const { paths, rendered } = regenerate();
      if (!rendered.aliases.includes(alias)) throw new ProjectStoreError('sshAliasNotInFile', 409, 'alias');
      if (typeof launchTask !== 'function') throw new ProjectStoreError('connectUnavailable', 503);
      // Same scope as a task started from the current view, so the run shows up there.
      const sameView = currentFolder && samePath(currentFolder, workspaceDir);
      const scope = { workspaceFile: sameView ? String(input?.workspaceFile || '').trim() : '', cwd: workspaceDir };
      const { runId } = launchTask({
        label: `ssh ${alias}`,
        type: 'process',
        command: 'ssh',
        args: ['-F', paths.file, '--', alias],
        cwd: workspaceDir,
        workspaceDir,
        scope,
      });
      return { runId, alias, workspaceDir, file: paths.file };
    },
  };
}
