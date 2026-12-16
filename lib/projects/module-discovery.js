/**
 * Bounded, zero-execution module discovery for project repositories.
 *
 * Inspects static marker files only (Gradle Android scripts, AndroidManifest,
 * package.json web scripts/configs/manifests, PlatformIO / ESP-IDF / Zephyr /
 * Arduino firmware definitions). Never executes any command or code from the
 * scanned repository, skips dependency/build directories, respects depth/dir/
 * file/byte budgets, and never follows symlinks outside the repository root.
 */

import fs from 'node:fs';
import path from 'node:path';
import { samePath } from '../same-path.js';
import {
  buildCandidateKey,
  getProjectModuleManifest,
  isPathInsideRoot,
  normalizeRelativeModulePath,
} from './modules.js';

export const DEFAULT_DISCOVERY_LIMITS = Object.freeze({
  maxDepth: 4,
  maxDirs: 400,
  maxFiles: 2000,
  maxFileBytes: 65536,
});

export const IGNORED_DISCOVERY_DIRS = Object.freeze(new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'build',
  'dist',
  'out',
  'target',
  'bin',
  'obj',
  '.gradle',
  '.idea',
  '.vscode',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.pio',
  '.pioenvs',
  'managed_components',
  'venv',
  '.venv',
  '__pycache__',
  'vendor',
  'Pods',
  'DerivedData',
  '.dart_tool',
  'coverage',
  'tmp',
  '.cretli-worktrees',
  'data',
]));

const WEB_DEPS = new Set([
  'vite', 'next', 'nuxt', 'react', 'react-dom', 'vue', 'svelte', 'lit',
  'webpack', 'astro', '@angular/core', 'solid-js', 'preact', 'tailwindcss',
  'parcel', 'esbuild', 'rollup', 'gatsby', 'remix',
]);

const WEB_SCRIPT_NAMES = ['dev', 'start', 'build', 'preview', 'serve', 'build:front', 'watch:front'];
const WEB_CONFIG_RE = /^(?:vite|next|nuxt|webpack|svelte|astro|angular)\.config\.(?:js|cjs|mjs|ts|mts)$/i;
const WEB_MANIFEST_FILES = new Set(['manifest.webmanifest', 'manifest.json']);
const GRADLE_FILES = new Set(['build.gradle', 'build.gradle.kts']);
const ANDROID_PLUGIN_APP_RE = /\bcom\.android\.application\b|libs\.plugins\.android\.application\b/;
const ANDROID_PLUGIN_LIB_RE = /\bcom\.android\.library\b|libs\.plugins\.android\.library\b/;
const ANDROID_BLOCK_RE = /\bandroid\s*\{[\s\S]{0,2000}?\b(?:compileSdk|namespace|applicationId)\b/;
const ANDROID_APP_ID_RE = /\bapplicationId\s*(?:=|\s)\s*["']([A-Za-z0-9._-]+)["']/;
const ESP_IDF_CMAKE_RE = /\b(?:idf_component_register|IDF_PATH|project\.cmake)\b/;
const PIO_ENV_RE = /^\s*\[env:([A-Za-z0-9._-]+)\]/gm;

/**
 * Read up to `maxBytes` of a UTF-8 file without executing anything.
 * @param {string} filePath
 * @param {number} maxBytes
 * @returns {string}
 */
function readFileBounded(filePath, maxBytes) {
  let fd = -1;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** @param {string} raw */
function toSafeId(raw) {
  const clean = String(raw || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-._]+$/g, '')
    .slice(0, 60);
  return clean || 'module';
}

/**
 * @param {string} repoFolder
 * @param {string} relativePath
 * @param {string} capability
 * @param {string} [hintName]
 */
function suggestModuleId(repoFolder, relativePath, capability, hintName = '') {
  const base = relativePath === '.'
    ? (hintName || path.basename(repoFolder) || capability)
    : relativePath.replace(/\//g, '-');
  const slug = toSafeId(base);
  if (slug === capability || slug.startsWith(`${capability}-`) || slug.endsWith(`-${capability}`)) {
    return slug;
  }
  return toSafeId(`${capability}-${slug}`);
}

/**
 * @param {string} repoFolder
 * @param {string} relativePath
 * @param {string} capability
 * @param {string} [hintName]
 */
function suggestModuleName(repoFolder, relativePath, capability, hintName = '') {
  if (hintName) return hintName;
  const labelCap = capability === 'android' ? 'Android' : capability === 'web' ? 'Web' : capability === 'firmware' ? 'Firmware' : capability;
  if (relativePath === '.') {
    const repoBase = path.basename(repoFolder);
    return repoBase ? `${repoBase} (${labelCap})` : labelCap;
  }
  return `${relativePath} (${labelCap})`;
}

/**
 * Inspect one directory's immediate files for Android, Web, and Firmware markers.
 *
 * @param {{
 *   repoFolder: string,
 *   realRepoRoot: string,
 *   dirPath: string,
 *   relativePath: string,
 *   fileNames: string[],
 *   subDirNames: Set<string>,
 *   maxFileBytes: number,
 * }} ctx
 */
function detectInDirectory(ctx) {
  const { repoFolder, realRepoRoot, dirPath, relativePath, fileNames, subDirNames, maxFileBytes } = ctx;
  const fileSet = new Set(fileNames);
  const detected = [];

  /**
   * Read a file inside `dirPath` only if its realpath stays inside `realRepoRoot`.
   * @param {string} relFile
   */
  const safeRead = (relFile) => {
    const full = path.join(dirPath, relFile);
    try {
      const real = fs.realpathSync(full);
      if (!isPathInsideRoot(realRepoRoot, real)) return '';
      return readFileBounded(real, maxFileBytes);
    } catch {
      return '';
    }
  };

  /**
   * Check whether a nested file exists safely inside `realRepoRoot`.
   * @param {string} relFile
   */
  const safeFileExists = (relFile) => {
    const full = path.join(dirPath, relFile);
    try {
      const real = fs.realpathSync(full);
      if (!isPathInsideRoot(realRepoRoot, real)) return false;
      return fs.statSync(real).isFile();
    } catch {
      return false;
    }
  };

  // 1. Android (Gradle Android plugin markers & AndroidManifest.xml)
  const androidEvidence = [];
  let androidIsApp = false;
  let androidIsLib = false;
  let androidAppId = '';

  for (const gradleName of GRADLE_FILES) {
    if (!fileSet.has(gradleName)) continue;
    const text = safeRead(gradleName);
    if (!text) continue;
    if (ANDROID_PLUGIN_APP_RE.test(text)) {
      androidIsApp = true;
      androidEvidence.push(`${gradleName}: com.android.application`);
    } else if (ANDROID_PLUGIN_LIB_RE.test(text)) {
      androidIsLib = true;
      androidEvidence.push(`${gradleName}: com.android.library`);
    } else if (ANDROID_BLOCK_RE.test(text)) {
      androidIsApp = true;
      androidEvidence.push(`${gradleName}: android { ... }`);
    }
    const appIdMatch = text.match(ANDROID_APP_ID_RE);
    if (appIdMatch?.[1]) {
      androidAppId = appIdMatch[1];
      androidEvidence.push(`applicationId: ${androidAppId}`);
    }
  }

  const isGradleSourceSet = /(?:^|\/)src\/(?:main|debug|release|androidTest|test)$/.test(relativePath);
  if (fileSet.has('AndroidManifest.xml') && !isGradleSourceSet) {
    androidEvidence.push('AndroidManifest.xml');
  } else if (subDirNames.has('src') && safeFileExists(path.join('src', 'main', 'AndroidManifest.xml'))) {
    androidEvidence.push('src/main/AndroidManifest.xml');
  }

  if (androidEvidence.length > 0 && (androidIsApp || androidIsLib || androidEvidence.some((e) => e.includes('AndroidManifest.xml')))) {
    const gradlePath = relativePath === '.' ? '' : `:${relativePath.replace(/\//g, ':')}`;
    const runProfiles = androidIsLib && !androidIsApp
      ? [{ id: 'test-debug', label: 'Unit tests', kind: 'test', command: `./gradlew ${gradlePath}:testDebugUnitTest` }]
      : [
        { id: 'assemble-debug', label: 'Assemble Debug', kind: 'build', command: `./gradlew ${gradlePath}:assembleDebug` },
        { id: 'test-debug', label: 'Unit tests', kind: 'test', command: `./gradlew ${gradlePath}:testDebugUnitTest` },
      ];
    detected.push({
      capability: 'android',
      capabilities: ['android'],
      repoFolder,
      relativePath,
      suggestedId: suggestModuleId(repoFolder, relativePath, 'android'),
      suggestedName: suggestModuleName(repoFolder, relativePath, 'android'),
      evidence: [...new Set(androidEvidence)],
      runProfiles,
    });
  }

  // 2. Web (package.json web scripts/dependencies, web configs, web manifests)
  const webEvidence = [];
  /** @type {Array<{ id: string, label: string, kind: string, command: string }>} */
  const webProfiles = [];
  let pkgName = '';

  if (fileSet.has('package.json')) {
    const rawPkg = safeRead('package.json');
    if (rawPkg) {
      try {
        const pkg = JSON.parse(rawPkg);
        if (pkg && typeof pkg === 'object') {
          if (typeof pkg.name === 'string' && pkg.name.trim()) pkgName = pkg.name.trim();
          const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
          const matchedScripts = WEB_SCRIPT_NAMES.filter((name) => typeof scripts[name] === 'string' && scripts[name].trim());
          const allDeps = {
            ...(pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}),
            ...(pkg.devDependencies && typeof pkg.devDependencies === 'object' ? pkg.devDependencies : {}),
          };
          const matchedDeps = Object.keys(allDeps).filter((dep) => WEB_DEPS.has(dep));
          const hasExplicitWebScript = matchedScripts.some((name) => ['dev', 'preview', 'serve', 'build:front', 'watch:front'].includes(name));
          if (matchedDeps.length > 0) {
            webEvidence.push(`package.json deps: ${matchedDeps.slice(0, 4).join(', ')}`);
          }
          if (matchedScripts.length > 0 && (matchedDeps.length > 0 || hasExplicitWebScript || fileSet.has('index.html'))) {
            webEvidence.push(`package.json scripts: ${matchedScripts.slice(0, 5).join(', ')}`);
            for (const scriptName of matchedScripts.slice(0, 4)) {
              const kind = scriptName.includes('dev') || scriptName.includes('watch') || scriptName === 'serve'
                ? 'dev'
                : scriptName.includes('build')
                  ? 'build'
                  : 'run';
              webProfiles.push({
                id: toSafeId(scriptName),
                label: scriptName,
                kind,
                command: `npm run ${scriptName}`,
              });
            }
          }
          if (typeof scripts.test === 'string' && scripts.test.trim() && webEvidence.length > 0) {
            webProfiles.push({ id: 'test', label: 'test', kind: 'test', command: 'npm test' });
          }
        }
      } catch {
        // Invalid JSON is skipped safely without failing the scan.
      }
    }
  }

  for (const name of fileNames) {
    if (WEB_CONFIG_RE.test(name)) webEvidence.push(name);
    else if (WEB_MANIFEST_FILES.has(name)) webEvidence.push(name);
  }
  if (fileSet.has('index.html') && (webEvidence.length > 0 || fileSet.has('package.json'))) {
    webEvidence.push('index.html');
  }
  if (subDirNames.has('public')) {
    if (safeFileExists(path.join('public', 'manifest.json'))) webEvidence.push('public/manifest.json');
    if (safeFileExists(path.join('public', 'manifest.webmanifest'))) webEvidence.push('public/manifest.webmanifest');
  }

  if (webEvidence.length > 0) {
    detected.push({
      capability: 'web',
      capabilities: ['web'],
      repoFolder,
      relativePath,
      suggestedId: suggestModuleId(repoFolder, relativePath, 'web', relativePath === '.' ? pkgName : ''),
      suggestedName: suggestModuleName(repoFolder, relativePath, 'web', relativePath === '.' ? pkgName : ''),
      evidence: [...new Set(webEvidence)],
      runProfiles: webProfiles,
    });
  }

  // 3. Firmware (PlatformIO, ESP-IDF, Zephyr, Arduino)
  const firmwareEvidence = [];
  /** @type {Array<{ id: string, label: string, kind: string, command: string, target?: string }>} */
  const firmwareProfiles = [];

  if (fileSet.has('platformio.ini')) {
    const pioText = safeRead('platformio.ini');
    const envs = [];
    for (const match of pioText.matchAll(PIO_ENV_RE)) {
      if (match[1]) envs.push(match[1]);
    }
    firmwareEvidence.push(envs.length ? `platformio.ini (${envs.slice(0, 4).map((e) => `env:${e}`).join(', ')})` : 'platformio.ini');
    if (envs.length > 0) {
      for (const envName of envs.slice(0, 3)) {
        firmwareProfiles.push({
          id: toSafeId(`build-${envName}`),
          label: `Build ${envName}`,
          kind: 'build',
          command: `pio run -e ${envName}`,
          target: envName,
        });
      }
      firmwareProfiles.push({
        id: toSafeId(`flash-${envs[0]}`),
        label: `Flash ${envs[0]}`,
        kind: 'flash',
        command: `pio run -e ${envs[0]} -t upload`,
        target: envs[0],
      });
    } else {
      firmwareProfiles.push(
        { id: 'pio-build', label: 'Build', kind: 'build', command: 'pio run' },
        { id: 'pio-flash', label: 'Flash', kind: 'flash', command: 'pio run -t upload' },
      );
    }
  }

  if (fileSet.has('sdkconfig') || fileSet.has('sdkconfig.defaults')) {
    firmwareEvidence.push(fileSet.has('sdkconfig') ? 'sdkconfig' : 'sdkconfig.defaults');
  }
  if (fileSet.has('CMakeLists.txt')) {
    const cmakeText = safeRead('CMakeLists.txt');
    if (ESP_IDF_CMAKE_RE.test(cmakeText)) {
      firmwareEvidence.push('CMakeLists.txt: ESP-IDF');
      if (firmwareProfiles.length === 0) {
        firmwareProfiles.push(
          { id: 'idf-build', label: 'ESP-IDF Build', kind: 'build', command: 'idf.py build' },
          { id: 'idf-flash', label: 'ESP-IDF Flash', kind: 'flash', command: 'idf.py flash' },
        );
      }
    } else if (fileSet.has('prj.conf')) {
      firmwareEvidence.push('prj.conf + CMakeLists.txt: Zephyr');
      if (firmwareProfiles.length === 0) {
        firmwareProfiles.push({ id: 'west-build', label: 'West Build', kind: 'build', command: 'west build' });
      }
    }
  }

  const inoFiles = fileNames.filter((name) => name.toLowerCase().endsWith('.ino'));
  if (inoFiles.length > 0) {
    firmwareEvidence.push(inoFiles[0]);
  }

  if (firmwareEvidence.length > 0) {
    detected.push({
      capability: 'firmware',
      capabilities: ['firmware'],
      repoFolder,
      relativePath,
      suggestedId: suggestModuleId(repoFolder, relativePath, 'firmware'),
      suggestedName: suggestModuleName(repoFolder, relativePath, 'firmware'),
      evidence: [...new Set(firmwareEvidence)],
      runProfiles: firmwareProfiles,
    });
  }

  return detected;
}

/**
 * Scan one or more repository folders for module candidates, skipping
 * dependencies/build outputs, enforcing scan budgets and symlink containment,
 * and filtering out already-configured modules and permanently dismissed
 * candidates.
 *
 * @param {{
 *   repoFolders: string[],
 *   manifest?: ReturnType<typeof getProjectModuleManifest> | null,
 *   limits?: Partial<typeof DEFAULT_DISCOVERY_LIMITS>,
 * }} input
 */
export function discoverProjectModules(input) {
  const limits = {
    maxDepth: Math.max(0, Number(input?.limits?.maxDepth ?? DEFAULT_DISCOVERY_LIMITS.maxDepth)),
    maxDirs: Math.max(1, Number(input?.limits?.maxDirs ?? DEFAULT_DISCOVERY_LIMITS.maxDirs)),
    maxFiles: Math.max(1, Number(input?.limits?.maxFiles ?? DEFAULT_DISCOVERY_LIMITS.maxFiles)),
    maxFileBytes: Math.max(1024, Number(input?.limits?.maxFileBytes ?? DEFAULT_DISCOVERY_LIMITS.maxFileBytes)),
  };

  const manifest = input?.manifest ? getProjectModuleManifest({ moduleManifest: input.manifest }) : getProjectModuleManifest(null);
  const dismissedKeys = new Set((manifest.dismissedCandidates || []).map((entry) => entry.key));
  const existingModules = manifest.modules || [];
  const usedIds = new Set(existingModules.map((mod) => mod.id));

  const stats = { scannedDirs: 0, scannedFiles: 0, skippedDirs: 0 };
  let truncated = false;
  const rawCandidates = [];

  const uniqueFolders = [];
  for (const rawFolder of Array.isArray(input?.repoFolders) ? input.repoFolders : []) {
    const trimmed = String(rawFolder || '').trim();
    if (!trimmed || !path.isAbsolute(trimmed)) continue;
    const resolved = path.resolve(trimmed);
    if (!uniqueFolders.some((f) => samePath(f, resolved))) uniqueFolders.push(resolved);
  }

  for (const repoFolder of uniqueFolders) {
    let realRepoRoot;
    try {
      realRepoRoot = fs.realpathSync(repoFolder);
      if (!fs.statSync(realRepoRoot).isDirectory()) continue;
    } catch {
      continue;
    }

    const visitedRealDirs = new Set([realRepoRoot]);
    /** @type {Array<{ dirPath: string, relativePath: string, depth: number }>} */
    const queue = [{ dirPath: realRepoRoot, relativePath: '.', depth: 0 }];

    while (queue.length > 0) {
      if (stats.scannedDirs >= limits.maxDirs) {
        truncated = true;
        break;
      }
      const current = queue.shift();
      if (!current) break;
      stats.scannedDirs += 1;

      let entries;
      try {
        entries = fs.readdirSync(current.dirPath, { withFileTypes: true });
      } catch {
        continue;
      }

      const fileNames = [];
      const subDirNames = new Set();
      const childDirs = [];

      for (const entry of entries) {
        if (stats.scannedFiles >= limits.maxFiles) {
          truncated = true;
          break;
        }
        const name = entry.name;
        if (!name || name === '.' || name === '..') continue;
        const fullChild = path.join(current.dirPath, name);

        let isDir = false;
        let isFile = false;
        if (entry.isSymbolicLink()) {
          // Never follow symlinks escaping the repository root or creating cycles.
          let realChild;
          try {
            realChild = fs.realpathSync(fullChild);
          } catch {
            stats.skippedDirs += 1;
            continue;
          }
          if (!isPathInsideRoot(realRepoRoot, realChild)) {
            stats.skippedDirs += 1;
            continue;
          }
          try {
            const st = fs.statSync(realChild);
            isDir = st.isDirectory();
            isFile = st.isFile();
          } catch {
            continue;
          }
        } else {
          isDir = entry.isDirectory();
          isFile = entry.isFile();
        }

        if (isDir) {
          if (IGNORED_DISCOVERY_DIRS.has(name)) {
            stats.skippedDirs += 1;
            continue;
          }
          subDirNames.add(name);
          if (current.depth < limits.maxDepth) {
            let realChildDir;
            try {
              realChildDir = fs.realpathSync(fullChild);
            } catch {
              continue;
            }
            if (!isPathInsideRoot(realRepoRoot, realChildDir) || visitedRealDirs.has(realChildDir)) {
              stats.skippedDirs += 1;
              continue;
            }
            visitedRealDirs.add(realChildDir);
            const relChild = current.relativePath === '.' ? name : `${current.relativePath}/${name}`;
            childDirs.push({ dirPath: realChildDir, relativePath: relChild, depth: current.depth + 1 });
          } else {
            truncated = true;
          }
        } else if (isFile) {
          stats.scannedFiles += 1;
          fileNames.push(name);
        }
      }

      const detected = detectInDirectory({
        repoFolder,
        realRepoRoot,
        dirPath: current.dirPath,
        relativePath: current.relativePath,
        fileNames,
        subDirNames,
        maxFileBytes: limits.maxFileBytes,
      });
      for (const item of detected) rawCandidates.push(item);

      for (const child of childDirs) queue.push(child);
    }
  }

  // Filter out dismissed candidates and already-configured modules, then assign
  // unique suggested IDs.
  const candidates = [];
  for (const item of rawCandidates) {
    const normRel = normalizeRelativeModulePath(item.relativePath);
    const key = buildCandidateKey(item.repoFolder, normRel, item.capability);
    if (dismissedKeys.has(key)) continue;
    const alreadyConfigured = existingModules.some(
      (mod) => samePath(mod.repoFolder, item.repoFolder)
        && normalizeRelativeModulePath(mod.relativePath) === normRel
        && Array.isArray(mod.capabilities)
        && mod.capabilities.includes(item.capability),
    );
    if (alreadyConfigured) continue;

    let suggestedId = item.suggestedId;
    let suffix = 2;
    while (usedIds.has(suggestedId)) {
      suggestedId = `${item.suggestedId.slice(0, 56)}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(suggestedId);

    candidates.push({
      key,
      capability: item.capability,
      capabilities: item.capabilities,
      repoFolder: item.repoFolder,
      relativePath: normRel,
      suggestedId,
      suggestedName: item.suggestedName,
      evidence: item.evidence,
      runProfiles: item.runProfiles,
    });
  }

  return {
    candidates,
    stats,
    truncated,
  };
}
