#!/usr/bin/env node
/**
 * Programmatically list, migrate (via read-only transcript handoff), rename,
 * archive, unarchive, pin, and unpin Antigravity CLI conversations over
 * ConversationService Connect HTTP+JSON.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CliUsageError,
  expandPath,
  parseCliFlags,
  quoteCmdArg,
  readJsonFile,
} from './_common.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const DEFAULT_TIMEOUT = 60;
export const DEFAULT_PROJECTS_DIR = '~/.gemini/config/projects';
export const IDEMPOTENT_METHODS = new Set([
  'ListConversations',
  'GetConversation',
  'UpdateConversation',
]);

let sharedHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });

/**
 * Closes idle keep-alive sockets held by the ConversationService HTTP agent.
 */
export function closeHttpAgent() {
  sharedHttpAgent.destroy();
  sharedHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });
}

/**
 * Parses `ANTIGRAVITY_LS_ADDRESS` into `{ host, port, baseUrl }` with Win32 localhost rewrite.
 * @param {string} rawAddress
 * @param {string} [platform]
 * @returns {{ host: string, port: number, baseUrl: string }}
 */
export function parseLsAddress(rawAddress, platform = process.platform) {
  const cleaned = String(rawAddress || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!cleaned) {
    throw new Error('ANTIGRAVITY_LS_ADDRESS environment variable is missing or empty');
  }
  const url = new URL(`http://${cleaned}`);
  let host = url.hostname;
  if (platform === 'win32' && host.toLowerCase() === 'localhost') {
    host = '127.0.0.1';
  }
  const port = url.port ? Number(url.port) : 80;
  return { host, port, baseUrl: `http://${host}:${port}` };
}

/**
 * Determines whether a socket/HTTP failure represents a transient connection drop.
 * @param {unknown} err
 * @returns {boolean}
 */
function isTransientConnectionDrop(err) {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const e = /** @type {{ code?: string, isTransientDrop?: boolean, message?: string }} */ (err);
  if (e.isTransientDrop) {
    return true;
  }
  return ['ECONNRESET', 'EPIPE', 'ECONNABORTED'].includes(e.code || '') || /socket hang up/i.test(e.message || '');
}

/**
 * Executes a single direct HTTP POST request to `product.v1.ConversationService` bypassing proxies.
 * @param {string} method
 * @param {string} bodyStr
 * @param {{ host: string, port: number, baseUrl: string }} target
 * @param {string} csrfToken
 * @param {number} timeoutSec
 * @param {http.Agent} agent
 * @returns {Promise<Record<string, unknown>>}
 */
function sendSingleRpcRequest(method, bodyStr, target, csrfToken, timeoutSec, agent) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) {
        return;
      }
      settled = true;
      if (err) {
        reject(err);
      } else {
        resolve(val);
      }
    };

    const req = http.request(
      {
        host: target.host,
        port: target.port,
        path: `/product.v1.ConversationService/${method}`,
        method: 'POST',
        agent,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(bodyStr, 'utf8')),
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrfToken,
        },
      },
      (res) => {
        const chunks = [];
        let ended = false;
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          ended = true;
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode || 0;
          if (status < 200 || status >= 300) {
            return finish(new Error(`ConversationService.${method} returned HTTP ${status}: ${text}`));
          }
          if (!text.trim()) {
            return finish(null, {});
          }
          try {
            return finish(null, JSON.parse(text));
          } catch (parseErr) {
            const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
            return finish(new Error(`ConversationService.${method} returned invalid JSON: ${msg}`));
          }
        });
        res.on('close', () => {
          if (!ended && !settled) {
            finish(
              Object.assign(new Error(`Remote closed connection during ConversationService.${method}`), {
                isTransientDrop: true,
              }),
            );
          }
        });
      },
    );

    req.setTimeout(Math.max(1, timeoutSec) * 1000, () => {
      req.destroy(
        Object.assign(new Error(`ConversationService.${method} timed out after ${timeoutSec}s`), { isTimeout: true }),
      );
    });

    req.on('error', (err) => {
      if (/** @type {{ isTimeout?: boolean }} */ (err).isTimeout) {
        return finish(err);
      }
      if (isTransientConnectionDrop(err)) {
        return finish(err);
      }
      const msg = err instanceof Error ? err.message : String(err);
      return finish(new Error(`Could not connect to ${target.baseUrl} for ConversationService.${method}: ${msg}`));
    });

    req.write(bodyStr);
    req.end();
  });
}

/**
 * Calls `product.v1.ConversationService/<method>` with keep-alive reuse and idempotent-only retry.
 * @param {string} method
 * @param {Record<string, unknown>} [payload]
 * @param {{ timeout?: number, agent?: http.Agent }} [options]
 * @returns {Promise<Record<string, unknown>>}
 */
export async function callConversationService(method, payload = {}, { timeout = DEFAULT_TIMEOUT, agent } = {}) {
  const csrfToken = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!csrfToken) {
    throw new Error('ANTIGRAVITY_CSRF_TOKEN environment variable is missing or empty');
  }

  const target = parseLsAddress(process.env.ANTIGRAVITY_LS_ADDRESS || '');
  const bodyStr = JSON.stringify(payload || {});
  const activeAgent = agent || sharedHttpAgent;
  const maxAttempts = IDEMPOTENT_METHODS.has(method) ? 2 : 1;

  let lastErr;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await sendSingleRpcRequest(method, bodyStr, target, csrfToken, timeout, activeAgent);
    } catch (err) {
      lastErr = err;
      if (attempt + 1 < maxAttempts && isTransientConnectionDrop(err)) {
        continue;
      }
      if (isTransientConnectionDrop(err)) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Could not connect to ${target.baseUrl} for ConversationService.${method}: ${msg}`);
      }
      throw err;
    }
  }
  throw lastErr;
}

/**
 * Loads non-default target projects `[name, uuid]` from `<projectsDir>/*.json`.
 * @param {string} [projectsDir]
 * @returns {Array<[string, string]>}
 */
export function loadTargetProjects(projectsDir = DEFAULT_PROJECTS_DIR) {
  const dir = expandPath(projectsDir);
  if (!fs.existsSync(dir)) {
    return [];
  }

  /** @type {Array<[string, string]>} */
  const out = [];
  for (const fname of fs.readdirSync(dir).sort()) {
    if (!fname.endsWith('.json') || fname === 'default-cli-project.json') {
      continue;
    }
    try {
      const obj = /** @type {Record<string, unknown>} */ (readJsonFile(path.join(dir, fname)));
      const id = typeof obj.id === 'string' ? obj.id : path.basename(fname, '.json');
      const name = typeof obj.name === 'string' && obj.name ? obj.name : id;
      out.push([name, id]);
    } catch {
      // Skip unreadable project file
    }
  }
  return out;
}

/**
 * Resolves a migration target project (UUID or case-insensitive name), refusing `default-cli-project`.
 * @param {string} targetRaw
 * @param {string} [projectsDir]
 * @returns {[string, string]} `[projectId, displayName]`
 */
export function resolveTargetProject(targetRaw, projectsDir = DEFAULT_PROJECTS_DIR) {
  const raw = String(targetRaw || '').trim();
  if (!raw) {
    throw new Error('--target-project cannot be empty');
  }
  const low = raw.toLowerCase();
  if (low === 'default-cli-project' || low === 'default-cli-project.json') {
    throw new Error('Refusing default-cli-project as a migration target; choose a grouped sidebar project.');
  }

  const targets = loadTargetProjects(projectsDir);
  for (const [name, pid] of targets) {
    if (pid.toLowerCase() === low || name.toLowerCase() === low) {
      return [pid, name];
    }
  }

  if (UUID_RE.test(raw)) {
    return [raw.toLowerCase(), raw];
  }

  const avail = targets.map(([n, pid]) => `${n} (${pid})`).join(', ') || '(none found)';
  throw new Error(`Target project '${raw}' not found in ${projectsDir}. Available: ${avail}`);
}

/**
 * Computes the canonical local `transcript.jsonl` path for a conversation ID.
 * @param {string} conversationId
 * @returns {string}
 */
export function getTranscriptPath(conversationId) {
  const appDataDir = (process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim() || '~/.gemini/antigravity-cli';
  return path.join(
    expandPath(appDataDir),
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
}

/**
 * Builds the read-only 3-step transcript handoff prompt sent to the replacement conversation.
 * @param {string} sourceId
 * @param {string} sourceTitle
 * @param {string} transcriptPath
 * @returns {string}
 */
export function buildMigrationPrompt(sourceId, sourceTitle, transcriptPath) {
  return (
    `This conversation is a clean continuation of [${sourceTitle}](conversation://${sourceId}) ` +
    `(Conversation ID: ${sourceId}) migrated into this project.\n\n` +
    'Please execute the following read-only handoff steps:\n' +
    `1. Inspect ${transcriptPath} using \`read_file\` — check the tail (latest steps) to recover ` +
    'the most recent state, decisions, modified file paths, and open loops, and read the opening lines ' +
    'if needed for original goal context.\n' +
    '2. Reply with a concise handoff summary covering current status/milestones and any open loops or next actions.\n' +
    '3. Strictly do NOT execute any mutating commands, file edits, external posts, or workflows until I reply.'
  );
}

/**
 * Lists conversations across pages, stopping early when all `targetIds` are found.
 * @param {{
 *   timeout?: number,
 *   pageSize?: number,
 *   includeArchived?: boolean,
 *   projectId?: string,
 *   targetIds?: string[],
 *   rpcFn?: typeof callConversationService
 * }} [options]
 */
export async function listAllConversations({
  timeout = DEFAULT_TIMEOUT,
  pageSize = 50,
  includeArchived = false,
  projectId = '',
  targetIds = null,
  rpcFn = callConversationService,
} = {}) {
  const remaining = Array.isArray(targetIds) && targetIds.length > 0 ? new Set(targetIds) : null;
  /** @type {Array<Record<string, any>>} */
  const conversations = [];
  let pageToken = '';

  while (true) {
    /** @type {Record<string, unknown>} */
    const req = { pageSize, includeArchived };
    if (projectId) {
      req.projectId = projectId;
    }
    if (pageToken) {
      req.pageToken = pageToken;
    }

    const resp = await rpcFn('ListConversations', req, { timeout });
    const page = Array.isArray(resp.conversations) ? resp.conversations : [];
    conversations.push(...page);

    if (remaining) {
      for (const conv of page) {
        if (conv && typeof conv.id === 'string') {
          remaining.delete(conv.id);
        }
      }
      if (remaining.size === 0) {
        break;
      }
    }

    pageToken = typeof resp.nextPageToken === 'string' ? resp.nextPageToken : '';
    if (!pageToken || page.length === 0) {
      break;
    }
  }

  return conversations;
}

/**
 * Lists conversations and target project UUIDs.
 */
export async function cmdList({
  projectsDir = DEFAULT_PROJECTS_DIR,
  projectId = 'default-cli-project',
  includeArchived = false,
  pageSize = 50,
  json = false,
  timeout = DEFAULT_TIMEOUT,
  rpcFn = callConversationService,
  quiet = false,
} = {}) {
  const conversations = await listAllConversations({
    timeout,
    pageSize,
    includeArchived,
    projectId,
    rpcFn,
  });

  if (json) {
    if (!quiet) {
      console.log(JSON.stringify(conversations, null, 2));
    }
    return conversations;
  }

  if (!quiet) {
    const pinnedCount = conversations.filter((c) => Boolean(c.annotations?.pinned)).length;
    const unpinnedCount = conversations.length - pinnedCount;
    console.log(
      `Found ${conversations.length} conversation(s) ` +
      `(projectId=${projectId || 'ALL'}, pinned=${pinnedCount}, unpinned=${unpinnedCount}):\n`,
    );

    for (const c of conversations) {
      const cid = c.id || '';
      const ann = c.annotations || {};
      const state = c.state || {};
      const meta = c.metadata || {};
      const rawTitle = ann.title || state.summary || '(untitled)';
      const title = String(rawTitle).replaceAll('\r', ' ').replaceAll('\n', ' ');
      const upd = String(state.updateTime || '').slice(0, 19);
      console.log(
        `  ${cid} | ${upd} | proj=${meta.projectId || ''} | pin=${Boolean(ann.pinned)} | ` +
        `star=${Boolean(ann.starred)} | arch=${Boolean(ann.archived)} | ${title}`,
      );
    }

    const targets = loadTargetProjects(projectsDir);
    if (targets.length > 0) {
      console.log(`\nAvailable target projects in ${expandPath(projectsDir)}:`);
      for (const [name, pid] of targets) {
        console.log(`  ${name.padEnd(30)} -> ${pid}`);
      }
    }

    if (conversations.length > 0) {
      console.log('\nTo fork a thread interactively into a target project (creates a copy; original stays):');
      console.log('  agy -r <conversation-id>');
      console.log('  /fork <target-project-uuid>');
      console.log('\nOr archive/migrate programmatically:');
      console.log(`  node ${quoteCmdArg(SCRIPT_PATH)} archive <conversation-id>... --yes`);
      console.log(
        `  node ${quoteCmdArg(SCRIPT_PATH)} migrate <conversation-id> ` +
        '--target-project <target-project-uuid> --model <model-id> --yes',
      );
    }
  }

  return conversations;
}

/**
 * Updates `archived` or `pinned` flags across one or more conversations (dry-run by default).
 * Uses a single paginated `ListConversations` lookup when `skipPinned && ids.length > 2`.
 */
export async function updateAnnotationFlag({
  conversationIds,
  field,
  value,
  actionLower,
  actionPast,
  skipPinned = false,
  allowPinned = false,
  yes = false,
  timeout = DEFAULT_TIMEOUT,
  rpcFn = callConversationService,
  quiet = false,
}) {
  if (!yes) {
    if (!quiet) {
      const extra = skipPinned ? '; pinned conversations are skipped unless --allow-pinned is passed' : '';
      console.log(`Dry run (pass --yes after operator confirmation to ${actionLower}${extra}):`);
      for (const cid of conversationIds) {
        console.log(`  UpdateConversation: conversationId=${cid}, annotations={${field}: ${String(value)}}`);
      }
    }
    return { dry_run: true, updated: [], skipped: [] };
  }

  const enforceSkipPinned = Boolean(skipPinned && !allowPinned);
  /** @type {Map<string, boolean>} */
  const pinnedMap = new Map();

  if (enforceSkipPinned && conversationIds.length > 2) {
    const listed = await listAllConversations({
      timeout,
      pageSize: 100,
      includeArchived: true,
      targetIds: conversationIds,
      rpcFn,
    });
    for (const conv of listed) {
      if (conv && typeof conv.id === 'string') {
        pinnedMap.set(conv.id, Boolean(conv.annotations?.pinned));
      }
    }
  }

  const updated = [];
  const skipped = [];

  for (const cid of conversationIds) {
    if (enforceSkipPinned) {
      let isPinned;
      if (pinnedMap.has(cid)) {
        isPinned = pinnedMap.get(cid);
      } else {
        const got = await rpcFn('GetConversation', { conversationId: cid }, { timeout });
        const conv = /** @type {Record<string, any>} */ (got.conversation || got);
        isPinned = Boolean(conv.annotations?.pinned);
        pinnedMap.set(cid, isPinned);
      }
      if (isPinned) {
        skipped.push(cid);
        if (!quiet) {
          console.log(`Skipping pinned conversation ${cid} (pass --allow-pinned to override)`);
        }
        continue;
      }
    }

    const resp = await rpcFn(
      'UpdateConversation',
      { conversationId: cid, annotations: { [field]: value } },
      { timeout },
    );
    const conv = /** @type {Record<string, any>} */ (resp.conversation || resp);
    updated.push(conv);
    if (!quiet) {
      console.log(`${actionPast} ${cid} (${field}=${conv.annotations?.[field]})`);
    }
  }

  return { dry_run: false, updated, skipped };
}

/**
 * Renames a conversation title (dry-run by default).
 */
export async function cmdRename({
  conversationId,
  title,
  yes = false,
  timeout = DEFAULT_TIMEOUT,
  rpcFn = callConversationService,
  quiet = false,
}) {
  const newTitle = String(title || '').trim();
  if (!newTitle) {
    throw new Error('--title cannot be empty');
  }

  if (!yes) {
    if (!quiet) {
      console.log('Dry run (pass --yes after operator confirmation to rename):');
      console.log(`  UpdateConversation: conversationId=${conversationId}, annotations={title: ${JSON.stringify(newTitle)}}`);
    }
    return { dry_run: true, conversation_id: conversationId, title: newTitle };
  }

  const resp = await rpcFn(
    'UpdateConversation',
    { conversationId, annotations: { title: newTitle } },
    { timeout },
  );
  const conv = /** @type {Record<string, any>} */ (resp.conversation || resp);
  if (!quiet) {
    console.log(`Renamed ${conversationId} (title=${JSON.stringify(conv.annotations?.title)})`);
  }
  return { dry_run: false, conversation: conv };
}

/**
 * Creates a clean continuation conversation in a target project via transcript handoff.
 */
export async function cmdMigrate({
  conversationId,
  targetProject,
  projectsDir = DEFAULT_PROJECTS_DIR,
  title = null,
  model,
  noPreservePin = false,
  pin = false,
  archiveSource = false,
  allowPinned = false,
  yes = false,
  timeout = DEFAULT_TIMEOUT,
  rpcFn = callConversationService,
  quiet = false,
}) {
  const [targetId, targetName] = resolveTargetProject(targetProject, projectsDir);
  const transcriptPath = getTranscriptPath(conversationId);

  if (!yes) {
    const titlePreview = title ? title.trim() : '<source title via GetConversation>';
    if (!quiet) {
      console.log('Dry run (pass --yes after operator confirmation to create replacement conversation):');
      console.log(`  Source ID       : ${conversationId}`);
      console.log(`  Target project  : ${targetName} (${targetId})`);
      console.log(`  Planned title   : ${titlePreview}`);
      console.log(`  Model           : ${model}`);
      console.log(`  Transcript path : ${transcriptPath}`);
      console.log(`  Preserve pin    : ${!noPreservePin} (force --pin=${pin})`);
      console.log(`  Archive source  : ${archiveSource} (allow_pinned=${allowPinned})`);
    }
    return {
      dry_run: true,
      source_id: conversationId,
      target_id: targetId,
      target_name: targetName,
      planned_title: titlePreview,
      transcript_path: transcriptPath,
    };
  }

  const got = await rpcFn('GetConversation', { conversationId }, { timeout });
  const srcConv = /** @type {Record<string, any>} */ (got.conversation || got);
  const srcMeta = srcConv.metadata || {};
  const srcAnn = srcConv.annotations || {};
  const srcState = srcConv.state || {};

  const rawTitle = srcAnn.title || srcState.summary || conversationId;
  const sourceTitle = String(rawTitle).replaceAll('\r', ' ').replaceAll('\n', ' ').trim();
  const sourceProject = srcMeta.projectId || '';
  if (sourceProject === targetId) {
    throw new Error(`Conversation ${conversationId} is already in project ${targetId}.`);
  }

  const sourcePinned = Boolean(srcAnn.pinned);
  const sourceStarred = Boolean(srcAnn.starred);
  const rawTags = srcAnn.tags || srcMeta.tags || [];
  const sourceTags = Array.isArray(rawTags)
    ? rawTags.filter((t) => typeof t === 'string' && t.trim())
    : [];

  const finalTitle = (title ? title.trim() : sourceTitle) || conversationId;
  const promptText = buildMigrationPrompt(conversationId, sourceTitle, transcriptPath);

  /** @type {Record<string, unknown>} */
  const createPayload = {
    projectId: targetId,
    title: finalTitle,
    model,
    prompt: [{ text: promptText }],
  };
  if (sourceTags.length > 0) {
    createPayload.tags = sourceTags;
  }

  const createResp = await rpcFn('CreateConversation', createPayload, { timeout });
  const newConv = /** @type {Record<string, any>} */ (createResp.conversation || createResp);
  const newId = typeof newConv.id === 'string' ? newConv.id : '';
  if (!newId) {
    throw new Error(`CreateConversation did not return a conversation id: ${JSON.stringify(createResp)}`);
  }

  let newAnn = newConv.annotations || {};
  const wantPin = pin || (!noPreservePin && sourcePinned);
  const wantStar = !noPreservePin && sourceStarred;

  /** @type {Record<string, unknown>} */
  const annPatch = {};
  if (newAnn.title !== finalTitle) {
    annPatch.title = finalTitle;
  }
  if (wantPin) {
    annPatch.pinned = true;
  }
  if (wantStar) {
    annPatch.starred = true;
  }

  if (Object.keys(annPatch).length > 0) {
    const updResp = await rpcFn(
      'UpdateConversation',
      { conversationId: newId, annotations: annPatch },
      { timeout },
    );
    const updConv = /** @type {Record<string, any>} */ (updResp.conversation || updResp);
    newAnn = updConv.annotations || {};
  }

  let sourceArchived = false;
  if (!quiet) {
    const allowFlag = sourcePinned ? ' --allow-pinned' : '';
    console.log(`Migrated ${conversationId} -> ${newId}`);
    console.log(`  Target : ${targetName} (${targetId})`);
    console.log(`  Title  : ${newAnn.title || finalTitle}`);
    console.log(`  Pinned : ${Boolean(newAnn.pinned)} | Starred: ${Boolean(newAnn.starred)}`);
    console.log(`  Source : ${conversationId} left untouched in ${sourceProject || 'original project'}`);
    console.log(`  Archive source later: node ${quoteCmdArg(SCRIPT_PATH)} archive ${conversationId}${allowFlag} --yes`);
  }

  if (archiveSource) {
    if (sourcePinned && !allowPinned) {
      if (!quiet) {
        console.log(`Skipping archive of pinned source ${conversationId} (pass --allow-pinned to override)`);
      }
    } else {
      await rpcFn(
        'UpdateConversation',
        { conversationId, annotations: { archived: true } },
        { timeout },
      );
      sourceArchived = true;
      if (!quiet) {
        console.log(`Archived source ${conversationId}`);
      }
    }
  }

  return {
    dry_run: false,
    conversation: newConv,
    new_id: newId,
    annotations: newAnn,
    source_archived: sourceArchived,
  };
}

const HELP_TEXT = `Usage: node cli_sessions.mjs <subcommand> [options]

Inspect, migrate, rename, archive, unarchive, pin, and unpin Antigravity conversations.

Subcommands:
  list [--project-id ID] [--include-archived] [--page-size N] [--projects-dir DIR] [--json]
  migrate <conversation_id> --target-project UUID|NAME --model MODEL_ID [--title T] [--no-preserve-pin] [--pin] [--archive-source] [--allow-pinned] [--projects-dir DIR] [--yes]
  rename <conversation_id> --title NEW_TITLE [--yes]
  archive <id...> [--allow-pinned] [--yes]
  unarchive <id...> [--yes]
  pin <id...> [--yes]
  unpin <id...> [--yes]

Global Options:
  --timeout <seconds>    HTTP request timeout in seconds (default: ${DEFAULT_TIMEOUT})
  -h, --help             Show this help message
`;

/**
 * Parses CLI arguments for `cli_sessions.mjs`.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    return { help: true };
  }

  const { flags, positionals } = parseCliFlags(argv, {
    booleans: ['include-archived', 'json', 'no-preserve-pin', 'pin', 'archive-source', 'allow-pinned', 'yes'],
    strings: ['projects-dir', 'timeout', 'project-id', 'project', 'page-size', 'source', 'target-project', 'title', 'model'],
  });

  if (flags.help) {
    return { help: true };
  }
  if (positionals.length === 0) {
    throw new CliUsageError('Missing subcommand', true);
  }

  const subcommand = positionals[0];
  const rest = positionals.slice(1);
  const projectsDir = typeof flags['projects-dir'] === 'string' ? flags['projects-dir'] : DEFAULT_PROJECTS_DIR;
  const timeout = typeof flags.timeout === 'string' ? Number(flags.timeout) : DEFAULT_TIMEOUT;
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new CliUsageError(`Invalid --timeout value: ${String(flags.timeout)}`);
  }

  const yes = Boolean(flags.yes);
  const allowPinned = Boolean(flags['allow-pinned']);

  if (subcommand === 'list') {
    const pageSize = typeof flags['page-size'] === 'string' ? Number(flags['page-size']) : 50;
    const projectId =
      typeof flags['project-id'] === 'string'
        ? flags['project-id']
        : typeof flags.project === 'string'
          ? flags.project
          : 'default-cli-project';
    return {
      help: false,
      subcommand,
      projectsDir,
      timeout,
      projectId,
      includeArchived: Boolean(flags['include-archived']),
      pageSize,
      json: Boolean(flags.json),
    };
  }

  if (subcommand === 'migrate') {
    const conversationId = typeof flags.source === 'string' ? flags.source : rest[0];
    const targetProject = typeof flags['target-project'] === 'string' ? flags['target-project'] : '';
    const model = typeof flags.model === 'string' ? flags.model : '';
    if (!conversationId) {
      throw new CliUsageError('migrate requires <conversation_id>');
    }
    if (!targetProject) {
      throw new CliUsageError('migrate requires --target-project');
    }
    if (!model) {
      throw new CliUsageError("migrate requires --model (run 'agy models' to inspect available IDs)");
    }
    return {
      help: false,
      subcommand,
      projectsDir,
      timeout,
      conversationId,
      targetProject,
      title: typeof flags.title === 'string' ? flags.title : null,
      model,
      noPreservePin: Boolean(flags['no-preserve-pin']),
      pin: Boolean(flags.pin),
      archiveSource: Boolean(flags['archive-source']),
      allowPinned,
      yes,
    };
  }

  if (subcommand === 'rename') {
    const conversationId = rest[0];
    const title = typeof flags.title === 'string' ? flags.title : rest[1];
    if (!conversationId || !title) {
      throw new CliUsageError('rename requires <conversation_id> --title <new-title>');
    }
    return {
      help: false,
      subcommand,
      timeout,
      conversationId,
      title,
      yes,
    };
  }

  if (['archive', 'unarchive', 'pin', 'unpin'].includes(subcommand)) {
    if (rest.length === 0) {
      throw new CliUsageError(`${subcommand} requires at least one conversation ID`);
    }
    return {
      help: false,
      subcommand,
      timeout,
      conversationIds: rest,
      allowPinned,
      yes,
    };
  }

  throw new CliUsageError(`Unknown subcommand: ${subcommand}`, true);
}

/**
 * CLI entrypoint.
 * @param {string[]} [argv]
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2)) {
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

  try {
    if (opts.subcommand === 'list') {
      await cmdList(opts);
    } else if (opts.subcommand === 'migrate') {
      await cmdMigrate(opts);
    } else if (opts.subcommand === 'rename') {
      await cmdRename(opts);
    } else if (opts.subcommand === 'archive') {
      await updateAnnotationFlag({
        conversationIds: opts.conversationIds,
        field: 'archived',
        value: true,
        actionLower: 'archive',
        actionPast: 'Archived',
        skipPinned: true,
        allowPinned: opts.allowPinned,
        yes: opts.yes,
        timeout: opts.timeout,
      });
    } else if (opts.subcommand === 'unarchive') {
      await updateAnnotationFlag({
        conversationIds: opts.conversationIds,
        field: 'archived',
        value: false,
        actionLower: 'unarchive',
        actionPast: 'Unarchived',
        yes: opts.yes,
        timeout: opts.timeout,
      });
    } else if (opts.subcommand === 'pin') {
      await updateAnnotationFlag({
        conversationIds: opts.conversationIds,
        field: 'pinned',
        value: true,
        actionLower: 'pin',
        actionPast: 'Pinned',
        yes: opts.yes,
        timeout: opts.timeout,
      });
    } else if (opts.subcommand === 'unpin') {
      await updateAnnotationFlag({
        conversationIds: opts.conversationIds,
        field: 'pinned',
        value: false,
        actionLower: 'unpin',
        actionPast: 'Unpinned',
        yes: opts.yes,
        timeout: opts.timeout,
      });
    }
    return 0;
  } finally {
    closeHttpAgent();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SCRIPT_PATH)) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    closeHttpAgent();
    process.exitCode = 1;
  });
}
