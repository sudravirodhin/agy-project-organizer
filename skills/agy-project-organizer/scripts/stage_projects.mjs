#!/usr/bin/env node
/**
 * Builds, validates, and stages Antigravity sidebar project definitions
 * into an isolated staging directory (never mutating ~/.gemini/config/projects directly).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CliUsageError,
  expandPath,
  isPlainObject,
  normReal,
  parseCliFlags,
  quoteCmdArg,
  readJsonFile,
  runGitSync,
  writeJsonPretty,
} from './_common.mjs';
import {
  computeProjectBudget,
  detectGitInfo,
  fileUriToPath,
  measureGlobalFloor,
  measureRepo,
} from './audit_env.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Encodes a local POSIX, Windows drive, or UNC path into an Antigravity `file://` URI.
 * @param {string} inputPath
 * @param {string} [platform]
 * @returns {string}
 */
export function pathToFileUri(inputPath, platform = process.platform) {
  const raw = String(inputPath);
  if (raw.startsWith('file://')) {
    return raw;
  }

  const uncMatch = raw.match(/^(?:\\\\|\/\/)([^\\/]+)(?:[\\/](.*))?$/);
  if (uncMatch) {
    const host = encodeURIComponent(uncMatch[1]);
    const restRaw = (uncMatch[2] || '').replaceAll('\\', '/').replace(/\/+$/, '');
    if (!restRaw) {
      return `file://${host}`;
    }
    const rest = restRaw.split('/').filter(Boolean).map((seg) => encodeURIComponent(seg)).join('/');
    return `file://${host}/${rest}`;
  }

  const driveMatch = raw.match(/^([A-Za-z]):(?:[\\/](.*))?$/);
  if (driveMatch || platform === 'win32') {
    if (!driveMatch) {
      throw new Error(`Expected absolute Windows drive or UNC path, got: ${inputPath}`);
    }
    const drive = driveMatch[1].toLowerCase();
    const restRaw = (driveMatch[2] || '').replaceAll('\\', '/').replace(/\/+$/, '');
    if (!restRaw) {
      return `file:///${drive}%3A/`;
    }
    const rest = restRaw.split('/').filter(Boolean).map((seg) => encodeURIComponent(seg)).join('/');
    return `file:///${drive}%3A/${rest}`;
  }

  const posixInput = raw.startsWith('~') && platform === process.platform ? expandPath(raw) : raw;
  const normalized = path.posix.normalize(posixInput);
  if (!normalized.startsWith('/')) {
    throw new Error(`Expected absolute POSIX path, got: ${inputPath}`);
  }
  if (normalized === '/') {
    return 'file:///';
  }
  const encoded = normalized.slice(1).replace(/\/+$/, '').split('/').map((seg) => encodeURIComponent(seg)).join('/');
  return `file:///${encoded}`;
}

/**
 * Resolves and validates an anchor folder name or path, returning null when disabled.
 * @param {string | boolean | null | undefined} anchorVal
 * @param {string} workspaceRoot
 * @returns {string | null}
 */
export function resolveAnchorPath(anchorVal, workspaceRoot) {
  if (anchorVal === false || anchorVal === null || anchorVal === undefined || anchorVal === '') {
    return null;
  }
  if (typeof anchorVal !== 'string') {
    throw new Error(`Anchor must be a string, false, or null; got ${typeof anchorVal}`);
  }
  const wsRoot = expandPath(workspaceRoot);
  const candidate = anchorVal.includes('/') || anchorVal.includes('\\') || anchorVal.startsWith('~')
    ? expandPath(anchorVal)
    : path.join(wsRoot, anchorVal);

  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) {
    throw new Error(`Anchor directory does not exist: ${candidate}`);
  }
  return path.resolve(candidate);
}

/**
 * Verifies branch existence in a git repository without prefix shadowing.
 * @param {string} repoPath
 * @param {string} branch
 * @returns {boolean}
 */
export function verifyGitBranch(repoPath, branch) {
  const b = String(branch || '');
  if (!b) {
    return false;
  }

  const hasWildcard = /[*?\[]/.test(b);
  if (hasWildcard) {
    const res = runGitSync([
      '-C',
      repoPath,
      'for-each-ref',
      '--format=%(refname)',
      '--',
      `refs/heads/${b}`,
      `refs/remotes/origin/${b}`,
      b,
    ]);
    return Boolean(res.ok && res.stdout.trim());
  }

  const localRef = `refs/heads/${b}`;
  const remoteRef = `refs/remotes/origin/${b}`;
  const res = runGitSync([
    '-C',
    repoPath,
    'for-each-ref',
    '--format=%(refname)',
    '--',
    localRef,
    remoteRef,
  ]);
  if (res.ok && res.stdout) {
    const expected = new Set([localRef, remoteRef]);
    if (res.stdout.split(/\r?\n/).some((line) => expected.has(line.trim()))) {
      return true;
    }
  }

  const rev = runGitSync(['-C', repoPath, 'rev-parse', '--verify', '--quiet', b]);
  return rev.ok;
}

/**
 * Normalizes a resource spec entry into `{ folder, path, kind, defaultBranch }`.
 * @param {string | Record<string, unknown>} item
 * @param {string} workspaceRoot
 * @param {{
 *   gitInfoCache?: Map<string, ReturnType<typeof detectGitInfo>>,
 *   branchCache?: Map<string, boolean>,
 *   detectGitInfoFn?: typeof detectGitInfo,
 *   verifyGitBranchFn?: typeof verifyGitBranch
 * }} [options]
 */
export function normalizeResource(
  item,
  workspaceRoot,
  {
    gitInfoCache = new Map(),
    branchCache = new Map(),
    detectGitInfoFn = detectGitInfo,
    verifyGitBranchFn = verifyGitBranch,
  } = {},
) {
  const wsRoot = expandPath(workspaceRoot);
  let rawRef = null;
  let kind = null;
  let branch = null;

  if (typeof item === 'string') {
    rawRef = item;
  } else if (isPlainObject(item)) {
    const obj = /** @type {Record<string, unknown>} */ (item);
    if (isPlainObject(obj.gitFolder)) {
      const gf = /** @type {Record<string, unknown>} */ (obj.gitFolder);
      rawRef = typeof gf.folderUri === 'string' ? gf.folderUri : null;
      kind = 'gitFolder';
      branch = typeof gf.defaultBranch === 'string' ? gf.defaultBranch : null;
    } else {
      rawRef =
        (typeof obj.folder === 'string' && obj.folder) ||
        (typeof obj.path === 'string' && obj.path) ||
        (typeof obj.repo === 'string' && obj.repo) ||
        (typeof obj.folderUri === 'string' && obj.folderUri) ||
        null;
      kind = typeof obj.kind === 'string' ? obj.kind : null;
      if (typeof obj.defaultBranch === 'string') {
        branch = obj.defaultBranch;
      } else if (typeof obj.branch === 'string') {
        branch = obj.branch;
      }
    }
  } else {
    throw new Error(`Unsupported resource entry: ${JSON.stringify(item)}`);
  }

  if (!rawRef) {
    throw new Error(`Resource entry missing 'folder'/'path'/'folderUri': ${JSON.stringify(item)}`);
  }

  const localRef = rawRef.startsWith('file://') ? fileUriToPath(rawRef) : rawRef;
  const resolvedPath =
    path.isAbsolute(localRef) || localRef.startsWith('~') || localRef.includes('/') || localRef.includes('\\')
      ? expandPath(localRef)
      : path.join(wsRoot, localRef);

  if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isDirectory()) {
    throw new Error(`Directory does not exist: ${resolvedPath}`);
  }

  const rp = normReal(resolvedPath);
  let ginfo = gitInfoCache.get(rp);
  if (!ginfo) {
    ginfo = detectGitInfoFn(resolvedPath);
    gitInfoCache.set(rp, ginfo);
  }

  const effectiveKind = kind ?? (ginfo.is_git && ginfo.has_commits ? 'gitFolder' : 'folderUri');

  if (effectiveKind === 'folderUri') {
    return {
      folder: path.basename(resolvedPath),
      path: resolvedPath,
      kind: 'folderUri',
      defaultBranch: null,
    };
  }

  if (effectiveKind === 'gitFolder') {
    if (!ginfo.is_git) {
      throw new Error(`gitFolder requested but .git missing in ${resolvedPath}`);
    }
    if (!ginfo.has_commits) {
      throw new Error(
        `gitFolder requested for ${resolvedPath}, but repository has no commits yet ` +
        `(use kind='folderUri' or make an initial commit)`,
      );
    }
    const resolvedBranch = branch || ginfo.default_branch;
    if (!resolvedBranch) {
      throw new Error(`Could not detect defaultBranch for ${resolvedPath}; specify it in spec`);
    }
    const bKey = `${rp}|${resolvedBranch}`;
    let branchOk = branchCache.get(bKey);
    if (branchOk === undefined) {
      branchOk = verifyGitBranchFn(resolvedPath, resolvedBranch);
      branchCache.set(bKey, branchOk);
    }
    if (!branchOk) {
      throw new Error(`Branch '${resolvedBranch}' not found in ${resolvedPath}`);
    }
    return {
      folder: path.basename(resolvedPath),
      path: resolvedPath,
      kind: 'gitFolder',
      defaultBranch: resolvedBranch,
    };
  }

  throw new Error(`Unknown resource kind '${effectiveKind}' for ${rawRef}`);
}

/**
 * Ensures staging output directories never point to live Antigravity config dirs.
 * @param {string} outDir
 * @param {string} geminiDir
 */
function assertSafeStagingDir(outDir, geminiDir) {
  const realOut = normReal(outDir);
  const realProjectsOut = normReal(path.join(outDir, 'projects'));

  const liveDirs = [
    normReal(expandPath('~/.gemini/config')),
    normReal(expandPath('~/.gemini/config/projects')),
    normReal(path.join(expandPath(geminiDir), 'config')),
    normReal(path.join(expandPath(geminiDir), 'config', 'projects')),
  ];

  for (const liveDir of liveDirs) {
    if (realOut === liveDir || realProjectsOut === liveDir) {
      throw new Error(`Refusing to stage directly into live config directory: ${outDir}`);
    }
  }
}

/**
 * Builds, validates, and stages grouped Antigravity project JSON files and `manifest.json`.
 * @param {string} specPath
 * @param {string} outDir
 * @param {string} [workspaceRoot]
 * @param {{
 *   anchorName?: string | null,
 *   geminiDir?: string,
 *   detectGitInfoFn?: typeof detectGitInfo,
 *   verifyGitBranchFn?: typeof verifyGitBranch,
 *   measureRepoFn?: typeof measureRepo,
 *   quiet?: boolean
 * }} [options]
 */
export function stageProjects(
  specPath,
  outDir,
  workspaceRoot = '~/environment',
  {
    anchorName = null,
    geminiDir = '~/.gemini',
    detectGitInfoFn = detectGitInfo,
    verifyGitBranchFn = verifyGitBranch,
    measureRepoFn = measureRepo,
    quiet = false,
  } = {},
) {
  const wsRoot = expandPath(workspaceRoot);
  const outRoot = expandPath(outDir);
  const projectsOut = path.join(outRoot, 'projects');
  assertSafeStagingDir(outRoot, geminiDir);

  const spec = /** @type {Record<string, unknown>} */ (readJsonFile(expandPath(specPath)));
  if (!isPlainObject(spec) || !Array.isArray(spec.projects) || spec.projects.length === 0) {
    throw new Error("Spec must contain a non-empty 'projects' list.");
  }

  const defaultAnchorPath = anchorName !== null
    ? resolveAnchorPath(anchorName, wsRoot)
    : Object.hasOwn(spec, 'anchor')
      ? resolveAnchorPath(/** @type {string | boolean | null} */ (spec.anchor), wsRoot)
      : null;

  fs.mkdirSync(projectsOut, { recursive: true });
  for (const fn of fs.readdirSync(projectsOut)) {
    if (fn.endsWith('.json')) {
      fs.unlinkSync(path.join(projectsOut, fn));
    }
  }

  const globalFloor = measureGlobalFloor(geminiDir);
  const seenIds = new Set();
  const manifestEntries = [];
  const gitInfoCache = new Map();
  const branchCache = new Map();
  const repoCache = new Map();

  for (const rawProj of spec.projects) {
    if (!isPlainObject(rawProj)) {
      throw new Error('Each project spec entry must be a JSON object');
    }
    const proj = /** @type {Record<string, unknown>} */ (rawProj);
    const name = typeof proj.name === 'string' ? proj.name.trim() : '';
    if (!name) {
      throw new Error(`Project missing non-empty 'name': ${JSON.stringify(proj)}`);
    }

    let projId;
    if (proj.id !== undefined && proj.id !== null && proj.id !== '') {
      if (typeof proj.id !== 'string' || !UUID_V4_RE.test(proj.id)) {
        throw new Error(`Invalid UUIDv4 '${String(proj.id)}' for project '${name}'`);
      }
      projId = proj.id.toLowerCase();
    } else {
      do {
        projId = crypto.randomUUID();
      } while (seenIds.has(projId));
    }

    if (seenIds.has(projId)) {
      throw new Error(`Duplicate project UUID '${projId}'`);
    }
    seenIds.add(projId);

    const rawResources = Array.isArray(proj.resources) ? proj.resources : [];
    let normResources = rawResources.map((r) =>
      normalizeResource(/** @type {string | Record<string, unknown>} */ (r), wsRoot, {
        gitInfoCache,
        branchCache,
        detectGitInfoFn,
        verifyGitBranchFn,
      }),
    );

    const projAnchorPath = Object.hasOwn(proj, 'anchor')
      ? resolveAnchorPath(/** @type {string | boolean | null} */ (proj.anchor), wsRoot)
      : defaultAnchorPath;

    if (projAnchorPath) {
      const anchorReal = normReal(projAnchorPath);
      if (normResources.length === 0 || normReal(normResources[0].path) !== anchorReal) {
        normResources = normResources.filter((r) => normReal(r.path) !== anchorReal);
        normResources.unshift({
          folder: path.basename(projAnchorPath),
          path: projAnchorPath,
          kind: 'folderUri',
          defaultBranch: null,
        });
      }
    }

    if (normResources.length === 0) {
      throw new Error(`Project '${name}' has no resources`);
    }

    const jsonResources = [];
    const manifestResources = [];
    for (const nr of normResources) {
      const uri = pathToFileUri(nr.path);
      if (nr.kind === 'folderUri') {
        jsonResources.push({ folderUri: uri });
      } else {
        jsonResources.push({
          gitFolder: {
            folderUri: uri,
            defaultBranch: nr.defaultBranch,
          },
        });
      }
      manifestResources.push({
        folder: nr.folder,
        kind: nr.kind,
        uri,
        defaultBranch: nr.defaultBranch,
      });
    }

    /** @type {Record<string, unknown>} */
    const payload = {
      id: projId,
      name,
      projectResources: { resources: jsonResources },
    };

    if (Object.hasOwn(proj, 'settings') && proj.settings !== null && proj.settings !== undefined) {
      if (!isPlainObject(proj.settings)) {
        throw new Error(`Project '${name}' has non-object 'settings'`);
      }
      payload.settings = proj.settings;
    }

    if (Object.hasOwn(proj, 'isWorkspaceOnly') && proj.isWorkspaceOnly !== null && proj.isWorkspaceOnly !== undefined) {
      if (typeof proj.isWorkspaceOnly !== 'boolean') {
        throw new Error(`Project '${name}' has non-boolean 'isWorkspaceOnly'`);
      }
      payload.isWorkspaceOnly = proj.isWorkspaceOnly;
    }

    const outFile = path.join(projectsOut, `${projId}.json`);
    writeJsonPretty(outFile, payload);

    const loaded = /** @type {Record<string, unknown>} */ (readJsonFile(outFile));
    if (loaded.id !== projId) {
      throw new Error(`Written project JSON verification failed for ${outFile}`);
    }

    const budget = computeProjectBudget(
      normResources.map((nr) => nr.path),
      globalFloor,
      {
        anchorPath: projAnchorPath,
        repoCache,
        measureRepoFn,
      },
    );

    manifestEntries.push({
      name,
      id: projId,
      file: `projects/${projId}.json`,
      resources: manifestResources,
      budget,
    });
  }

  const manifestPath = path.join(outRoot, 'manifest.json');
  writeJsonPretty(manifestPath, { projects: manifestEntries });
  readJsonFile(manifestPath);

  if (!quiet) {
    const backupScript = path.join(path.dirname(SCRIPT_PATH), 'backup_restore.mjs');
    console.log(`Staged ${manifestEntries.length} project JSON(s) into: ${projectsOut}`);
    console.log(`Manifest written to: ${manifestPath}\n`);
    for (const e of manifestEntries) {
      const b = e.budget;
      const flag = b.rules_tokens_35 > 17000 ? ' [TIGHT/OVER]' : '';
      console.log(
        `  ${e.name.padEnd(28)} | ${e.id} | dirs=${String(e.resources.length).padStart(2)} | ` +
        `rules=${b.rules_tokens_4.toLocaleString('en-US')}-${b.rules_tokens_35.toLocaleString('en-US')} tok (${b.rules_pct_35}%) | ` +
        `cust=${b.cust_pct_35}%${flag}`,
      );
      for (const note of [...b.truncations, ...b.warnings]) {
        console.log(`    note: ${note}`);
      }
    }
    console.log('\nNext commands (review before running):');
    console.log(`  node ${quoteCmdArg(backupScript)} backup --label pre-reorg --yes`);
    console.log(`  # Copy ${path.join(projectsOut, '*.json')} -> ~/.gemini/config/projects/ and reload with agy-rc-restart --no-update --delay 5`);
  }

  return { projectsOut, manifestPath, manifestEntries };
}

const HELP_TEXT = `Usage: node stage_projects.mjs --spec <file.json> --out <staging-dir> [options]

Validate and stage Antigravity project JSON files into an isolated staging directory.

Options:
  --spec <path>            Path to grouping spec JSON file (required)
  --out <dir>              Staging output directory (required; live ~/.gemini refused)
  --workspace-root <dir>   Workspace root directory (default: ~/environment)
  --anchor <name-or-path>  Optional Anchor Folder to prepend as resource #0
  -h, --help               Show this help message
`;

/**
 * Parses CLI arguments for `stage_projects.mjs`.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const { flags, positionals } = parseCliFlags(argv, {
    strings: ['spec', 'out', 'workspace-root', 'anchor'],
  });
  if (flags.help) {
    return { help: true };
  }
  if (positionals.length > 0) {
    throw new CliUsageError(`Unexpected positional argument: ${positionals[0]}`);
  }
  if (typeof flags.spec !== 'string' || !flags.spec) {
    throw new CliUsageError('Missing required flag: --spec');
  }
  if (typeof flags.out !== 'string' || !flags.out) {
    throw new CliUsageError('Missing required flag: --out');
  }
  return {
    help: false,
    specPath: flags.spec,
    outDir: flags.out,
    workspaceRoot: typeof flags['workspace-root'] === 'string' ? flags['workspace-root'] : '~/environment',
    anchorName: typeof flags.anchor === 'string' ? flags.anchor : null,
  };
}

/**
 * CLI entrypoint.
 * @param {string[]} [argv]
 * @returns {number}
 */
export function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    console.error(HELP_TEXT);
    return 2;
  }

  if (opts.help) {
    console.log(HELP_TEXT);
    return 0;
  }

  stageProjects(opts.specPath, opts.outDir, opts.workspaceRoot, {
    anchorName: opts.anchorName,
  });
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SCRIPT_PATH)) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
