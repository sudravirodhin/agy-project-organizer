#!/usr/bin/env node
/**
 * Safe non-destructive backup, listing, and verified restore tool for
 * Antigravity CLI project JSON configs (~/.gemini/config/projects/*.json).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CliUsageError,
  expandPath,
  formatTimestampLocal,
  isPlainObject,
  normReal,
  parseCliFlags,
  quoteCmdArg,
  readJsonFile,
} from './_common.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);

export const DEFAULT_PROJECTS_DIR = '~/.gemini/config/projects';
export const DEFAULT_BACKUP_ROOT = '~/.gemini/config/projects-backup';
export const DEFAULT_CLI_FILENAME = 'default-cli-project.json';
export const LABEL_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Validates a backup label to prevent path traversal or invalid directory names.
 * @param {string} label
 * @returns {string}
 */
export function validateLabel(label) {
  const s = String(label || '').trim();
  if (!s || s === '.' || s === '..' || !LABEL_RE.test(s)) {
    throw new Error(`Invalid backup label "${label}": use only [A-Za-z0-9._-]`);
  }
  return s;
}

/**
 * Lists sorted `*.json` filenames in a directory.
 * @param {string} dirPath
 * @returns {string[]}
 */
function listJsonFiles(dirPath) {
  return fs.readdirSync(dirPath, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort();
}

/**
 * Picks a unique timestamped directory under `backupRoot` if collision occurs.
 * @param {string} backupRoot
 * @param {string} baseName
 * @returns {string}
 */
function uniqueDirPath(backupRoot, baseName) {
  let candidate = path.join(backupRoot, baseName);
  let counter = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(backupRoot, `${baseName}-${counter++}`);
  }
  return candidate;
}

/**
 * Resolves a backup directory argument either relative to `backupRoot` or as a direct path.
 * @param {string} backupRoot
 * @param {string} backupArg
 * @returns {string}
 */
export function resolveBackupDir(backupRoot, backupArg) {
  const root = expandPath(backupRoot);
  const candidate = path.isAbsolute(backupArg) || backupArg.startsWith('~') || backupArg.includes('/') || backupArg.includes('\\')
    ? expandPath(backupArg)
    : path.join(root, backupArg);

  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) {
    throw new Error(`Backup directory does not exist: ${candidate}`);
  }
  return candidate;
}

/**
 * Reads a project JSON summary without throwing, returning `{ valid, name, error }`.
 * @param {string} filePath
 * @returns {{ valid: boolean, name: string, error: string | null }}
 */
function readJsonSummary(filePath) {
  const fallback = path.basename(filePath, '.json');
  try {
    const parsed = readJsonFile(filePath);
    if (!isPlainObject(parsed)) {
      return { valid: false, name: fallback, error: 'Expected a JSON object at top level' };
    }
    const obj = /** @type {Record<string, unknown>} */ (parsed);
    const rawName = typeof obj.name === 'string' && obj.name
      ? obj.name
      : typeof obj.id === 'string' && obj.id
        ? obj.id
        : fallback;
    return { valid: true, name: rawName.trim(), error: null };
  } catch (err) {
    return { valid: false, name: fallback, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Validates that every `*.json` file in `dirPath` parses as a top-level JSON object.
 * @param {string} dirPath
 * @returns {Map<string, number>}
 */
function verifyJsonObjectDirectory(dirPath) {
  const files = listJsonFiles(dirPath);
  /** @type {Map<string, number>} */
  const sizes = new Map();
  for (const fname of files) {
    const full = path.join(dirPath, fname);
    const summary = readJsonSummary(full);
    if (!summary.valid) {
      throw new Error(`Invalid project JSON in ${full}: ${summary.error}`);
    }
    sizes.set(fname, fs.statSync(full).size);
  }
  return sizes;
}

/**
 * Copies all `*.json` files from `srcDir` into `dstDir`, preserving mtime and verifying byte parity.
 * @param {string} srcDir
 * @param {string} dstDir
 * @param {{ requireValidJsonObject?: boolean }} [options]
 * @returns {string[]}
 */
function copyAndVerifyJsonSet(srcDir, dstDir, { requireValidJsonObject = false } = {}) {
  const files = listJsonFiles(srcDir);
  fs.mkdirSync(dstDir, { recursive: true });

  for (const fname of files) {
    const src = path.join(srcDir, fname);
    const dst = path.join(dstDir, fname);
    const srcStat = fs.statSync(src);
    fs.copyFileSync(src, dst);
    try {
      fs.utimesSync(dst, srcStat.atime, srcStat.mtime);
    } catch {
      // Non-fatal if filesystem restricts utimes
    }
  }

  const dstFiles = listJsonFiles(dstDir);
  if (dstFiles.length !== files.length || files.some((f, idx) => dstFiles[idx] !== f)) {
    throw new Error(`Verification failed: file list mismatch between ${srcDir} and ${dstDir}`);
  }

  for (const fname of files) {
    const srcSize = fs.statSync(path.join(srcDir, fname)).size;
    const dstPath = path.join(dstDir, fname);
    const dstSize = fs.statSync(dstPath).size;
    if (srcSize !== dstSize) {
      throw new Error(`Verification failed: byte size mismatch for ${fname} (${srcSize} != ${dstSize})`);
    }
    if (requireValidJsonObject) {
      const summary = readJsonSummary(dstPath);
      if (!summary.valid) {
        throw new Error(`Verification failed for ${fname}: ${summary.error}`);
      }
    }
  }

  return files;
}

/**
 * Creates a verified timestamped snapshot of live project JSON files (dry-run by default).
 * @param {{ label?: string | null, projectsDir?: string, backupRoot?: string, yes?: boolean, quiet?: boolean }} [options]
 */
export function cmdBackup({
  label = null,
  projectsDir = DEFAULT_PROJECTS_DIR,
  backupRoot = DEFAULT_BACKUP_ROOT,
  yes = false,
  quiet = false,
} = {}) {
  const pDir = expandPath(projectsDir);
  const bRoot = expandPath(backupRoot);

  if (!fs.existsSync(pDir) || !fs.statSync(pDir).isDirectory()) {
    throw new Error(`Projects directory does not exist: ${pDir}`);
  }

  const files = listJsonFiles(pDir);
  if (files.length === 0) {
    throw new Error(`No *.json files found in projects directory: ${pDir}`);
  }

  const ts = formatTimestampLocal();
  const validatedLabel = label !== null && label !== undefined ? validateLabel(label) : null;
  const folderName = validatedLabel ? `${ts}-${validatedLabel}` : ts;
  const targetDir = uniqueDirPath(bRoot, folderName);

  const invalidFiles = [];
  for (const fname of files) {
    const summary = readJsonSummary(path.join(pDir, fname));
    if (!summary.valid) {
      invalidFiles.push({ file: fname, error: summary.error });
      if (!quiet) {
        console.error(`Warning: ${fname} has invalid JSON (${summary.error}); backing up raw file anyway.`);
      }
    }
  }

  if (!yes) {
    if (!quiet) {
      console.log(`[DRY-RUN] Would back up ${files.length} JSON file(s):`);
      console.log(`  Source : ${pDir}`);
      console.log(`  Target : ${targetDir}`);
      for (const fname of files) {
        const size = fs.statSync(path.join(pDir, fname)).size;
        console.log(`  - ${fname} (${size}B)`);
      }
      const labelFlag = validatedLabel ? ` --label ${quoteCmdArg(validatedLabel)}` : '';
      console.log('');
      console.log(
        `Run with --yes to create snapshot:\n  node ${quoteCmdArg(SCRIPT_PATH)} backup${labelFlag} ` +
        `--projects-dir ${quoteCmdArg(pDir)} --backup-root ${quoteCmdArg(bRoot)} --yes`,
      );
    }
    return { dry_run: true, backup_dir: targetDir, files, invalid_files: invalidFiles };
  }

  copyAndVerifyJsonSet(pDir, targetDir, { requireValidJsonObject: false });
  if (!quiet) {
    console.log(`Backup created and verified: ${targetDir} (${files.length} file(s))`);
  }
  return { dry_run: false, backup_dir: targetDir, files, invalid_files: invalidFiles };
}

/**
 * Lists snapshots in `backupRoot` sorted newest-first.
 * @param {{ backupRoot?: string, quiet?: boolean }} [options]
 */
export function cmdListBackups({ backupRoot = DEFAULT_BACKUP_ROOT, quiet = false } = {}) {
  const bRoot = expandPath(backupRoot);
  if (!fs.existsSync(bRoot)) {
    if (!quiet) {
      console.log(`No backup root found at: ${bRoot}`);
    }
    return [];
  }

  const entries = fs.readdirSync(bRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const fullPath = path.join(bRoot, d.name);
      const st = fs.statSync(fullPath);
      const files = listJsonFiles(fullPath);
      const hasDefaultCli = files.includes(DEFAULT_CLI_FILENAME);
      const names = [];
      for (const fname of files) {
        if (names.length >= 5) {
          break;
        }
        const summary = readJsonSummary(path.join(fullPath, fname));
        names.push(summary.valid ? summary.name : `${fname}(INVALID)`);
      }
      return {
        name: d.name,
        path: fullPath,
        mtimeMs: st.mtimeMs,
        file_count: files.length,
        has_default_cli: hasDefaultCli,
        preview_names: names,
      };
    })
    .sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));

  if (!quiet) {
    if (entries.length === 0) {
      console.log(`No backups found in: ${bRoot}`);
    } else {
      console.log(`Backups in ${bRoot} (${entries.length}):`);
      for (const item of entries) {
        const cliStatus = item.has_default_cli ? `${DEFAULT_CLI_FILENAME}=OK` : `${DEFAULT_CLI_FILENAME}=MISSING`;
        const preview = item.preview_names.length > 0 ? item.preview_names.join(', ') : '(empty)';
        console.log(`- ${item.name} (${item.file_count} files, ${cliStatus}): ${preview}`);
      }
    }
  }

  return entries;
}

/**
 * Moves non-backup JSON files aside without using any delete/unlink syscall.
 * @param {string} projectsDir
 * @param {string} archiveDir
 * @param {string[]} extraFiles
 */
function moveExtraFilesSafely(projectsDir, archiveDir, extraFiles) {
  if (extraFiles.length === 0) {
    return;
  }
  fs.mkdirSync(archiveDir, { recursive: true });
  for (const fname of extraFiles) {
    const src = path.join(projectsDir, fname);
    const dst = path.join(archiveDir, fname);
    try {
      fs.renameSync(src, dst);
    } catch (err) {
      const code = /** @type {{ code?: string }} */ (err)?.code;
      if (code === 'EXDEV') {
        const sameMountDir = path.join(projectsDir, `.archived-${path.basename(path.dirname(archiveDir))}`);
        fs.mkdirSync(sameMountDir, { recursive: true });
        fs.renameSync(src, path.join(sameMountDir, fname));
      } else {
        throw err;
      }
    }
  }
}

/**
 * Safely restores a verified backup into `projectsDir`, snapshotting live files first.
 * @param {{ backupArg: string, projectsDir?: string, backupRoot?: string, yes?: boolean, quiet?: boolean }} options
 */
export function cmdRestore({
  backupArg,
  projectsDir = DEFAULT_PROJECTS_DIR,
  backupRoot = DEFAULT_BACKUP_ROOT,
  yes = false,
  quiet = false,
}) {
  const pDir = expandPath(projectsDir);
  const bRoot = expandPath(backupRoot);
  const backupDir = resolveBackupDir(bRoot, backupArg);

  if (normReal(backupDir) === normReal(pDir)) {
    throw new Error(`Refusing to restore a directory onto itself: ${backupDir}`);
  }

  const backupSizes = verifyJsonObjectDirectory(backupDir);
  if (backupSizes.size === 0) {
    throw new Error(`Refusing restore: no *.json files in ${backupDir}`);
  }
  if (!backupSizes.has(DEFAULT_CLI_FILENAME)) {
    throw new Error(`Refusing restore: ${DEFAULT_CLI_FILENAME} missing from ${backupDir}`);
  }

  fs.mkdirSync(pDir, { recursive: true });
  const liveFiles = listJsonFiles(pDir);
  const backupSet = new Set(backupSizes.keys());
  const extraFiles = liveFiles.filter((f) => !backupSet.has(f));

  if (!yes) {
    if (!quiet) {
      console.log('[DRY-RUN] Restore plan:');
      console.log(`  From backup : ${backupDir} (${backupSizes.size} JSON file(s))`);
      console.log(`  Into live   : ${pDir} (${liveFiles.length} current JSON file(s))`);
      console.log(`  Safety snap : ${path.join(bRoot, 'pre-restore-<timestamp>')}`);
      console.log(`  Extra moved : ${extraFiles.length} file(s) moved aside (non-destructive)`);
      for (const fname of extraFiles) {
        console.log(`    - move aside: ${fname}`);
      }
      console.log('');
      console.log(
        `Run with --yes to restore:\n  node ${quoteCmdArg(SCRIPT_PATH)} restore ${quoteCmdArg(backupDir)} ` +
        `--projects-dir ${quoteCmdArg(pDir)} --backup-root ${quoteCmdArg(bRoot)} --yes`,
      );
    }
    return {
      dry_run: true,
      backup_dir: backupDir,
      projects_dir: pDir,
      restored_count: backupSizes.size,
      extra_files: extraFiles,
    };
  }

  const safetyDir = uniqueDirPath(bRoot, `pre-restore-${formatTimestampLocal()}`);
  if (liveFiles.length > 0) {
    copyAndVerifyJsonSet(pDir, safetyDir, { requireValidJsonObject: false });
  } else {
    fs.mkdirSync(safetyDir, { recursive: true });
  }

  moveExtraFilesSafely(pDir, path.join(safetyDir, 'moved-extra'), extraFiles);
  const restored = copyAndVerifyJsonSet(backupDir, pDir, { requireValidJsonObject: true });

  if (!quiet) {
    console.log(`Safety snapshot : ${safetyDir}`);
    console.log(`Restored ${restored.length} file(s) into ${pDir} (verified parity).`);
    console.log('Reload UI projects with: agy-rc-restart --no-update --delay 5');
  }

  return {
    dry_run: false,
    backup_dir: backupDir,
    projects_dir: pDir,
    safety_dir: safetyDir,
    restored_count: restored.length,
    extra_files: extraFiles,
  };
}

const HELP_TEXT = `Usage: node backup_restore.mjs <subcommand> [options]

Non-destructive backup, listing, and verified restore for Antigravity project configs.

Subcommands:
  backup [--label NAME] [--projects-dir DIR] [--backup-root DIR] [--yes]
  list-backups [--backup-root DIR]
  restore <backup_dir_or_name> [--projects-dir DIR] [--backup-root DIR] [--yes]

Defaults to DRY-RUN for backup and restore; pass --yes to write changes.
`;

/**
 * Parses CLI arguments for `backup_restore.mjs`.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    return { help: true };
  }

  const subcommand = argv[0];
  if (subcommand !== 'backup' && subcommand !== 'list-backups' && subcommand !== 'restore') {
    throw new CliUsageError(`Unknown subcommand: ${subcommand}`, true);
  }

  const { flags, positionals } = parseCliFlags(argv.slice(1), {
    booleans: ['yes'],
    strings: ['label', 'projects-dir', 'backup-root'],
  });

  if (flags.help) {
    return { help: true };
  }

  const projectsDir = typeof flags['projects-dir'] === 'string' ? flags['projects-dir'] : DEFAULT_PROJECTS_DIR;
  const backupRoot = typeof flags['backup-root'] === 'string' ? flags['backup-root'] : DEFAULT_BACKUP_ROOT;
  const yes = Boolean(flags.yes);

  if (subcommand === 'backup') {
    if (positionals.length > 0) {
      throw new CliUsageError(`Unexpected positional argument: ${positionals[0]}`);
    }
    return {
      help: false,
      subcommand,
      label: typeof flags.label === 'string' ? flags.label : null,
      projectsDir,
      backupRoot,
      yes,
    };
  }

  if (subcommand === 'list-backups') {
    if (positionals.length > 0) {
      throw new CliUsageError(`Unexpected positional argument: ${positionals[0]}`);
    }
    return { help: false, subcommand, backupRoot };
  }

  if (positionals.length !== 1) {
    throw new CliUsageError('restore requires exactly one <backup_dir_or_name> argument');
  }

  return {
    help: false,
    subcommand,
    backupArg: positionals[0],
    projectsDir,
    backupRoot,
    yes,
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

  if (opts.subcommand === 'backup') {
    cmdBackup(opts);
  } else if (opts.subcommand === 'list-backups') {
    cmdListBackups(opts);
  } else {
    cmdRestore(opts);
  }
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
