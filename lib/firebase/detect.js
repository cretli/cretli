import path from 'node:path';
import { open, opendir, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { validProjectId } from './bindings.js';

const excluded = new Set(['node_modules', 'build', 'dist', 'vendor', 'data', 'target', 'Pods', 'out', 'coverage']);
const configNames = new Set(['.firebaserc', 'google-services.json', 'build.gradle', 'build.gradle.kts']);
const packageName = /^[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+$/;
const maxBytes = 512 * 1024;

async function readConfig(root, file) {
  const full = path.join(root, file);
  if (await realpath(full) !== full) throw new Error('Config path changed');
  const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('Invalid config size');
    return await handle.readFile('utf8');
  } finally { await handle.close(); }
}

function parseFile(file, text, gradle) {
  const name = path.basename(file);
  if (name.startsWith('build.gradle')) {
    const source = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
    const id = source.match(/\bapplicationId\s*(?:=\s*)?["']([\w.]+)["']/)?.[1];
    if (id && packageName.test(id) && !/\b(applicationIdSuffix|productFlavors)\b/.test(source)) {
      gradle.set(path.dirname(file), id);
    }
    return [];
  }
  const json = JSON.parse(text);
  if (name === '.firebaserc') {
    const aliases = json?.projects || {};
    const ids = aliases.default ? [aliases.default] : Object.values(aliases);
    if (!ids.length || !ids.every(validProjectId)) throw new Error('Invalid project aliases');
    return [...new Set(ids)].map(project => ({ file, project, clients: [] }));
  }
  const project = json?.project_info?.project_id;
  if (!validProjectId(project) || !Array.isArray(json.client)) throw new Error('Invalid Android configuration');
  const clients = json.client.flatMap(({ client_info: info }) => {
    const id = info?.mobilesdk_app_id;
    const namespace = info?.android_client_info?.package_name;
    if (!namespace && !id) return [];
    if (typeof id !== 'string' || typeof namespace !== 'string' || !/^1:\d+:android:[a-z0-9]+$/i.test(id) || !packageName.test(namespace)) throw new Error('Invalid Android client');
    return [{ id, namespace }];
  });
  if (!clients.length) throw new Error('No Android clients');
  return [{ file, project, clients }];
}

// Scan the chat root only, without invoking build scripts or following links.
export async function detectFirebase(folder) {
  const configs = [], errors = [], gradle = new Map();
  const result = { configs, errors, incomplete: false, suggestion: '' };
  if (!folder || !path.isAbsolute(folder)) return { ...result, incomplete: true };
  const root = await realpath(folder).catch(() => '');
  if (!root || root === path.parse(root).root) return { ...result, incomplete: true };
  const queue = [''];
  let entries = 0, files = 0;
  scan: for (let i = 0; i < queue.length; i++) {
    const dir = queue[i];
    try {
      const absolute = path.join(root, dir);
      if (await realpath(absolute) !== absolute) { result.incomplete = true; continue; }
      for await (const item of await opendir(absolute)) {
        if (++entries > 15000 || files >= 80) { result.incomplete = true; break scan; }
        const file = path.join(dir, item.name);
        if (item.isDirectory() && !excluded.has(item.name) && !item.name.startsWith('.')) {
          if (file.split(path.sep).length <= 6 && queue.length < 500) queue.push(file);
          else result.incomplete = true;
        }
        if (!item.isFile() || !configNames.has(item.name)) continue;
        files++;
        try { configs.push(...parseFile(file, await readConfig(root, file), gradle)); }
        catch { errors.push(file); }
      }
    } catch { result.incomplete = true; }
  }
  for (const config of configs) {
    if (!config.clients.length) continue;
    const module = path.dirname(config.file).split(path.sep).filter(Boolean);
    const src = module.lastIndexOf('src');
    config.applicationId = gradle.get(src < 0 ? path.dirname(config.file) : module.slice(0, src).join(path.sep) || '.') || '';
  }
  const ids = new Set(configs.map(config => config.project));
  if (ids.size === 1 && !errors.length) result.suggestion = configs[0].project;
  return result;
}
