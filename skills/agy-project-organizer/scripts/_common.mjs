import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_PROJECTS_DIR = '~/.gemini/config/projects';

/**
 * Custom error for invalid CLI usage so library callers and tests can inspect
 * errors without forcing process termination inside argument parsers.
 */
export class CliUsageError extends Error {
  /**
   * @param {string} message
   * @param {boolean} [showHelp]
   */
  constructor(message, showHelp = false) {
    super(message);
    this.name = 'CliUsageError';
    this.showHelp = showHelp;
  }
}

/**
 * Returns true when value is a plain non-null, non-array object.
 * @param {unknown} val
 * @returns {boolean}
 */
export function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Expands leading `~` to the user home directory and optionally resolves it.
 * @param {string} inputPath
 * @param {{ homeDir?: string, resolve?: boolean }} [options]
 * @returns {string}
 */
export function expandPath(inputPath, { homeDir = os.homedir(), resolve = true } = {}) {
  let out = String(inputPath);
  if (out === '~') {
    out = homeDir;
  } else if (out.startsWith('~/') || out.startsWith('~\\')) {
    out = path.join(homeDir, out.slice(2));
  }
  return resolve ? path.resolve(out) : out;
}

/**
 * Resolves symlinks (when present) and normalizes casing on Windows for stable comparisons.
 * @param {string} targetPath
 * @param {string} [platform]
 * @returns {string}
 */
export function normReal(targetPath, platform = process.platform) {
  let resolved = String(targetPath);
  if (platform === process.platform) {
    try {
      resolved = fs.realpathSync.native(expandPath(resolved));
    } catch {
      resolved = expandPath(resolved);
    }
  } else if (platform === 'win32') {
    resolved = path.win32.normalize(resolved);
  } else {
    resolved = path.posix.normalize(resolved);
  }

  if (platform === 'win32') {
    resolved = resolved.replaceAll('/', '\\').toLowerCase();
    if (/^[a-z]:\\$/.test(resolved)) {
      return resolved;
    }
    return resolved.replace(/\\+$/, '');
  }

  if (resolved === '/') {
    return '/';
  }
  return resolved.replace(/\/+$/, '');
}

/**
 * Formats an argument for safe display in printed copy-paste shell hints.
 * @param {string} arg
 * @returns {string}
 */
export function quoteCmdArg(arg) {
  const s = String(arg);
  if (/^[A-Za-z0-9_./:=+-]+$/.test(s)) {
    return s;
  }
  return `"${s.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/**
 * Parses UTF-8 JSON from disk with file context on failure.
 * @param {string} filePath
 * @returns {unknown}
 */
export function readJsonFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in ${filePath}: ${detail}`);
  }
}

/**
 * Writes formatted JSON with trailing newline, creating parent folders if needed.
 * @param {string} filePath
 * @param {unknown} data
 */
export function writeJsonPretty(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

/**
 * Formats a local YYYYMMDD-HHMMSS timestamp string.
 * @param {Date} [date]
 * @returns {string}
 */
export function formatTimestampLocal(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

/**
 * Runs git synchronously with prompts disabled and structured error handling.
 * @param {string[]} args
 * @param {{ cwd?: string, timeoutMs?: number }} [options]
 * @returns {{ ok: boolean, stdout: string, stderr: string, code: number }}
 */
export function runGitSync(args, { cwd, timeoutMs = 10000 } = {}) {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      timeout: timeoutMs,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return { ok: true, stdout: stdout.trim(), stderr: '', code: 0 };
  } catch (err) {
    const e = /** @type {{ status?: number, stdout?: string, stderr?: string, message?: string }} */ (err);
    return {
      ok: false,
      stdout: typeof e.stdout === 'string' ? e.stdout.trim() : '',
      stderr: typeof e.stderr === 'string' ? e.stderr.trim() : (e.message || ''),
      code: typeof e.status === 'number' ? e.status : 1,
    };
  }
}

/**
 * Runs git asynchronously with prompts disabled and structured error handling.
 * @param {string[]} args
 * @param {{ cwd?: string, timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, stdout: string, stderr: string, code: number }>}
 */
export async function runGitAsync(args, { cwd, timeoutMs = 10000 } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout: timeoutMs,
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim(), code: 0 };
  } catch (err) {
    const e = /** @type {{ code?: number|string, stdout?: string, stderr?: string, message?: string }} */ (err);
    return {
      ok: false,
      stdout: typeof e.stdout === 'string' ? e.stdout.trim() : '',
      stderr: typeof e.stderr === 'string' ? e.stderr.trim() : (e.message || ''),
      code: typeof e.code === 'number' ? e.code : 1,
    };
  }
}

/**
 * Executes an async worker across items with bounded concurrency, preserving order.
 * @template T, R
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
export async function mapWithConcurrency(items, concurrency, worker) {
  if (items.length === 0) {
    return [];
  }
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const pool = [];
  for (let i = 0; i < limit; i++) {
    pool.push(runWorker());
  }
  await Promise.all(pool);
  return results;
}

/**
 * Minimal deterministic CLI flag parser without external dependencies.
 * @param {string[]} argv
 * @param {{ booleans?: string[], strings?: string[], repeatable?: string[] }} spec
 * @returns {{ flags: Record<string, string | boolean | string[]>, positionals: string[] }}
 */
export function parseCliFlags(argv, spec = {}) {
  const booleans = new Set(['help', 'h', ...(spec.booleans || [])]);
  const strings = new Set(spec.strings || []);
  const repeatable = new Set(spec.repeatable || []);
  /** @type {Record<string, string | boolean | string[]>} */
  const flags = {};
  for (const key of repeatable) {
    flags[key] = [];
  }
  /** @type {string[]} */
  const positionals = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token === '-h') {
      flags.help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }

    const eqIdx = token.indexOf('=');
    const key = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2);
    const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : null;

    if (booleans.has(key)) {
      if (inlineVal !== null) {
        throw new CliUsageError(`Flag --${key} does not accept a value`);
      }
      flags[key] = true;
      continue;
    }

    if (strings.has(key) || repeatable.has(key)) {
      let val = inlineVal;
      if (val === null) {
        if (i + 1 >= argv.length) {
          throw new CliUsageError(`Flag --${key} requires a value`);
        }
        val = argv[++i];
      }
      if (repeatable.has(key)) {
        /** @type {string[]} */ (flags[key]).push(val);
      } else {
        flags[key] = val;
      }
      continue;
    }

    throw new CliUsageError(`Unknown option: --${key}`);
  }

  return { flags, positionals };
}
