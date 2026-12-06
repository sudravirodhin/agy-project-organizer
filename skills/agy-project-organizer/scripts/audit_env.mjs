#!/usr/bin/env node
/**
 * Audit local workspace repositories, rules/customization token budgets, and
 * Antigravity project files (~/.gemini/config/projects/*.json).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CliUsageError,
  expandPath,
  mapWithConcurrency,
  normReal,
  parseCliFlags,
  readJsonFile,
  runGitAsync,
  runGitSync,
} from './_common.mjs';

export { normReal };

const SCRIPT_PATH = fileURLToPath(import.meta.url);

export const PER_FILE_RULE_CAP = 24000;
export const RULES_TOKEN_BUDGET = 20000;
export const CUSTOMIZATION_TOKEN_BUDGET = 20000;
export const SKIP_WALK_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  'dist',
  'build',
  '.cache',
  '.turbo',
  'target',
  'vendor',
]);

/**
 * Converts a `file://` URI (POSIX, Windows drive, or UNC share) to a filesystem path.
 * @param {string} uri
 * @param {string} [platform]
 * @returns {string}
 */
export function fileUriToPath(uri, platform = process.platform) {
  const raw = String(uri);
  if (!raw.startsWith('file://')) {
    return raw;
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return raw;
  }

  const host = parsed.hostname || '';
  const decodedPath = decodeURIComponent(parsed.pathname || '');

  if (platform === 'win32') {
    if (host && host.toLowerCase() !== 'localhost') {
      return path.win32.normalize(`\\\\${host}${decodedPath}`);
    }
    const driveMatch = decodedPath.match(/^\/([A-Za-z]:)(.*)$/);
    if (driveMatch) {
      const rest = driveMatch[2] || '\\';
      return path.win32.normalize(`${driveMatch[1]}${rest}`);
    }
    return path.win32.normalize(decodedPath);
  }

  if (host && host.toLowerCase() !== 'localhost') {
    return `//${host}${decodedPath}`;
  }
  return decodedPath || '/';
}

/**
 * Unwraps simple YAML scalar values from a frontmatter line.
 * @param {string} val
 * @returns {string}
 */
function stripYamlQuotes(val) {
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parses YAML frontmatter key/value pairs supporting single-line and block scalars.
 * @param {string} text
 * @returns {Record<string, string>}
 */
function parseFrontmatter(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return {};
  }

  const lines = match[1].split(/\r?\n/);
  /** @type {Record<string, string>} */
  const out = {};
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const keyMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!keyMatch) {
      i++;
      continue;
    }

    const key = keyMatch[1];
    const rest = keyMatch[2].trim();
    if (rest === '>' || rest === '>-' || rest === '|' || rest === '|-') {
      const literal = rest.startsWith('|');
      const collected = [];
      let blockIndent = null;
      i++;
      while (i < lines.length) {
        const nextLine = lines[i];
        if (/^[A-Za-z0-9_-]+:\s*/.test(nextLine) && !/^\s/.test(nextLine)) {
          break;
        }
        if (nextLine.trim() === '') {
          collected.push('');
          i++;
          continue;
        }
        const indentMatch = nextLine.match(/^(\s+)/);
        const indentLen = indentMatch ? indentMatch[1].length : 0;
        if (blockIndent === null) {
          if (indentLen === 0) {
            break;
          }
          blockIndent = indentLen;
        } else if (indentLen < blockIndent) {
          break;
        }
        collected.push(nextLine.slice(blockIndent));
        i++;
      }
      out[key] = literal
        ? collected.join('\n').trim()
        : collected.map((chunk) => chunk.trim()).filter(Boolean).join(' ');
      continue;
    }

    out[key] = stripYamlQuotes(rest);
    i++;
  }

  return out;
}

/**
 * Measures a skill definition's prompt-index footprint (`name`, `indexBytes`).
 * @param {string} skillMdPath
 * @returns {{ name: string, description: string, indexBytes: number }}
 */
export function parseSkillIndexBytes(skillMdPath) {
  let content = '';
  try {
    content = fs.readFileSync(skillMdPath, 'utf8');
  } catch {
    content = '';
  }

  const meta = parseFrontmatter(content);
  const fallbackName = path.basename(path.dirname(skillMdPath));
  const name = meta.name || fallbackName;
  const description = meta.description || '';
  const entry = `- ${name} (${skillMdPath}): ${description}\n`;

  return {
    name,
    description,
    indexBytes: Buffer.byteLength(entry, 'utf8'),
  };
}

/**
 * Checks whether a directory contains a `.git` directory or worktree pointer file.
 * @param {string} repoPath
 * @returns {boolean}
 */
function hasGitMarker(repoPath) {
  try {
    fs.lstatSync(path.join(repoPath, '.git'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Interprets git command outputs into structured repository metadata.
 * @param {{ ok: boolean, stdout: string }} logRes
 * @param {{ ok: boolean, stdout: string }} originHeadRes
 * @param {{ ok: boolean, stdout: string }} curBranchRes
 * @param {boolean} hasMain
 * @param {boolean} hasMaster
 * @returns {{ is_git: boolean, has_commits: boolean, origin_head: string | null, current_branch: string | null, default_branch: string | null, last_commit: string | null }}
 */
function buildGitResult(logRes, originHeadRes, curBranchRes, hasMain, hasMaster) {
  const hasCommits = Boolean(logRes.ok && logRes.stdout);
  const lastCommit = hasCommits ? logRes.stdout : null;
  const originHead = originHeadRes.ok && originHeadRes.stdout ? originHeadRes.stdout : null;
  const currentBranch = curBranchRes.ok && curBranchRes.stdout ? curBranchRes.stdout : null;

  let defaultBranch = null;
  if (originHead) {
    defaultBranch = originHead.includes('/') ? originHead.split('/').slice(1).join('/') : originHead;
  } else if (hasCommits) {
    if (hasMain) {
      defaultBranch = 'main';
    } else if (hasMaster) {
      defaultBranch = 'master';
    } else {
      defaultBranch = currentBranch;
    }
  }

  return {
    is_git: true,
    has_commits: hasCommits,
    origin_head: originHead,
    current_branch: currentBranch,
    default_branch: defaultBranch,
    last_commit: lastCommit,
  };
}

/**
 * Synchronously inspects git commit state, current branch, and default branch.
 * @param {string} repoPath
 * @returns {{ is_git: boolean, has_commits: boolean, origin_head: string | null, current_branch: string | null, default_branch: string | null, last_commit: string | null }}
 */
export function detectGitInfo(repoPath) {
  if (!hasGitMarker(repoPath)) {
    return {
      is_git: false,
      has_commits: false,
      origin_head: null,
      current_branch: null,
      default_branch: null,
      last_commit: null,
    };
  }

  const logRes = runGitSync(['-C', repoPath, 'log', '-1', '--format=%cs']);
  const originHeadRes = runGitSync(['-C', repoPath, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  const curBranchRes = runGitSync(['-C', repoPath, 'symbolic-ref', '--short', 'HEAD']);
  const hasMain = !originHeadRes.ok && logRes.ok && runGitSync(['-C', repoPath, 'show-ref', '--verify', '--quiet', 'refs/heads/main']).ok;
  const hasMaster = !originHeadRes.ok && logRes.ok && !hasMain && runGitSync(['-C', repoPath, 'show-ref', '--verify', '--quiet', 'refs/heads/master']).ok;

  return buildGitResult(logRes, originHeadRes, curBranchRes, hasMain, hasMaster);
}

/**
 * Asynchronously inspects git state for faster multi-repo scanning.
 * @param {string} repoPath
 * @returns {Promise<{ is_git: boolean, has_commits: boolean, origin_head: string | null, current_branch: string | null, default_branch: string | null, last_commit: string | null }>}
 */
async function detectGitInfoAsync(repoPath) {
  if (!hasGitMarker(repoPath)) {
    return {
      is_git: false,
      has_commits: false,
      origin_head: null,
      current_branch: null,
      default_branch: null,
      last_commit: null,
    };
  }

  const [logRes, originHeadRes, curBranchRes] = await Promise.all([
    runGitAsync(['-C', repoPath, 'log', '-1', '--format=%cs']),
    runGitAsync(['-C', repoPath, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD']),
    runGitAsync(['-C', repoPath, 'symbolic-ref', '--short', 'HEAD']),
  ]);

  let hasMain = false;
  let hasMaster = false;
  if (!originHeadRes.ok && logRes.ok) {
    const mainRes = await runGitAsync(['-C', repoPath, 'show-ref', '--verify', '--quiet', 'refs/heads/main']);
    hasMain = mainRes.ok;
    if (!hasMain) {
      const masterRes = await runGitAsync(['-C', repoPath, 'show-ref', '--verify', '--quiet', 'refs/heads/master']);
      hasMaster = masterRes.ok;
    }
  }

  return buildGitResult(logRes, originHeadRes, curBranchRes, hasMain, hasMaster);
}

/**
 * Returns `fs.statSync` if target exists and is a regular file, else null.
 * @param {string} filePath
 * @returns {fs.Stats | null}
 */
function statRegularFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

/**
 * Returns true if path exists and is a directory.
 * @param {string} dirPath
 * @returns {boolean}
 */
function isExistingDir(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Checks whether `targetReal` sits strictly inside `parentReal` on a path boundary.
 * @param {string} targetReal
 * @param {string} parentReal
 * @returns {boolean}
 */
function isWithinReal(targetReal, parentReal) {
  return targetReal === parentReal || targetReal.startsWith(parentReal + path.sep);
}

/**
 * Scans `.agents/skills` and `.agents/agents` inside a repository.
 * @param {string} agDir
 * @param {string} repoReal
 * @param {string | null} anchorReal
 * @param {boolean} isAnchorRepo
 */
function scanDotAgentsCustomizations(agDir, repoReal, anchorReal, isAnchorRepo) {
  /** @type {string[]} */
  const externalSkillSymlinks = [];
  /** @type {Array<{ name: string, index_bytes: number }>} */
  const skills = [];
  /** @type {Array<{ name: string, index_bytes: number }>} */
  const agents = [];

  const skillsDir = path.join(agDir, 'skills');
  if (isExistingDir(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir).sort()) {
      const skillMd = path.join(skillsDir, entry, 'SKILL.md');
      if (!statRegularFile(skillMd)) {
        continue;
      }
      const realSp = normReal(skillMd);
      if (!isWithinReal(realSp, repoReal)) {
        externalSkillSymlinks.push(entry);
        if (anchorReal && !isAnchorRepo && isWithinReal(realSp, anchorReal)) {
          continue;
        }
      }
      const parsed = parseSkillIndexBytes(skillMd);
      skills.push({ name: parsed.name, index_bytes: parsed.indexBytes });
    }
  }

  const agentsDir = path.join(agDir, 'agents');
  if (isExistingDir(agentsDir)) {
    for (const entry of fs.readdirSync(agentsDir).sort()) {
      const ep = path.join(agentsDir, entry);
      const aj = path.join(ep, 'agent.json');
      const ajStat = statRegularFile(aj);
      if (ajStat) {
        let aname = entry;
        let idxBytes = 200;
        try {
          const jd = /** @type {Record<string, unknown>} */ (readJsonFile(aj));
          aname = typeof jd.name === 'string' && jd.name ? jd.name : entry;
          const desc = typeof jd.description === 'string' ? jd.description : '';
          idxBytes = Buffer.byteLength(`- ${aname}: ${desc}\n`, 'utf8');
        } catch {
          // Keep fallback 200-byte index estimate on unreadable agent.json
        }
        agents.push({ name: aname, index_bytes: idxBytes });
      } else if (entry.endsWith('.md')) {
        const mdStat = statRegularFile(ep);
        if (mdStat) {
          agents.push({
            name: path.basename(entry, '.md'),
            index_bytes: Math.min(mdStat.size, 600),
          });
        }
      }
    }
  }

  return { externalSkillSymlinks, skills, agents };
}

/**
 * Measures root rules, truncation risk, symlinks, skills, and subagent definitions.
 * @param {string} repoPath
 * @param {string | null} [anchorReal]
 */
export function measureRepo(repoPath, anchorReal = null) {
  const repoReal = normReal(repoPath);
  const normalizedAnchor = anchorReal ? normReal(anchorReal) : null;
  const isAnchorRepo = Boolean(normalizedAnchor && repoReal === normalizedAnchor);

  let rawRules = 0;
  let effRules = 0;
  /** @type {Array<[string, number]>} */
  const truncatedFiles = [];
  const seenRootRuleReals = new Set();

  for (const fname of ['AGENTS.md', 'GEMINI.md']) {
    const fpath = path.join(repoPath, fname);
    const st = statRegularFile(fpath);
    if (!st) {
      continue;
    }
    const realFile = normReal(fpath);
    if (seenRootRuleReals.has(realFile)) {
      continue;
    }
    seenRootRuleReals.add(realFile);
    rawRules += st.size;
    effRules += Math.min(st.size, PER_FILE_RULE_CAP);
    if (st.size > PER_FILE_RULE_CAP) {
      truncatedFiles.push([fname, st.size]);
    }
  }

  const claudeOnly = rawRules === 0 && Boolean(statRegularFile(path.join(repoPath, 'CLAUDE.md')));

  const agDir = path.join(repoPath, '.agents');
  let brokenAgentsSymlink = false;
  try {
    if (fs.lstatSync(agDir).isSymbolicLink() && !fs.existsSync(agDir)) {
      brokenAgentsSymlink = true;
    }
  } catch {
    // No .agents entry
  }
  try {
    const agentsFile = path.join(repoPath, 'AGENTS.md');
    if (fs.lstatSync(agentsFile).isSymbolicLink() && !fs.existsSync(agentsFile)) {
      brokenAgentsSymlink = true;
    }
  } catch {
    // No root AGENTS.md symlink
  }

  let subRulesBytes = 0;
  /** @type {string[]} */
  let externalSkillSymlinks = [];
  /** @type {Array<{ name: string, index_bytes: number }>} */
  let skills = [];
  /** @type {Array<{ name: string, index_bytes: number }>} */
  let agentsDefs = [];

  if (isExistingDir(agDir)) {
    const subAg = statRegularFile(path.join(agDir, 'AGENTS.md'));
    if (subAg) {
      subRulesBytes += Math.min(subAg.size, PER_FILE_RULE_CAP);
    }
    const rulesSub = path.join(agDir, 'rules');
    if (isExistingDir(rulesSub)) {
      for (const fn of fs.readdirSync(rulesSub).sort()) {
        if (!fn.endsWith('.md')) {
          continue;
        }
        const st = statRegularFile(path.join(rulesSub, fn));
        if (st) {
          subRulesBytes += Math.min(st.size, PER_FILE_RULE_CAP);
        }
      }
    }

    const custom = scanDotAgentsCustomizations(agDir, repoReal, normalizedAnchor, isAnchorRepo);
    externalSkillSymlinks = custom.externalSkillSymlinks;
    skills = custom.skills;
    agentsDefs = custom.agents;
  }

  return {
    raw_rules_bytes: rawRules,
    eff_rules_bytes: effRules,
    sub_rules_bytes: subRulesBytes,
    truncated_files: truncatedFiles,
    claude_only: claudeOnly,
    broken_agents_symlink: brokenAgentsSymlink,
    external_skill_symlinks: externalSkillSymlinks,
    skills,
    agents: agentsDefs,
  };
}

/**
 * Counts skill index bytes inside `<dir>/<skill>/SKILL.md`.
 * @param {string} parentDir
 * @returns {Array<{ name: string, index_bytes: number }>}
 */
function measureSkillsDir(parentDir) {
  if (!isExistingDir(parentDir)) {
    return [];
  }
  /** @type {Array<{ name: string, index_bytes: number }>} */
  const out = [];
  for (const entry of fs.readdirSync(parentDir).sort()) {
    const skillMd = path.join(parentDir, entry, 'SKILL.md');
    if (!statRegularFile(skillMd)) {
      continue;
    }
    const parsed = parseSkillIndexBytes(skillMd);
    out.push({ name: parsed.name, index_bytes: parsed.indexBytes });
  }
  return out;
}

/**
 * Measures global ~/.gemini rules, plugin rules, skills, builtin skills, and settings.json.
 * @param {string} [geminiDir]
 */
export function measureGlobalFloor(geminiDir = '~/.gemini') {
  const root = expandPath(geminiDir);
  /** @type {string[]} */
  const ruleCandidates = [
    path.join(root, 'AGENTS.md'),
    path.join(root, 'GEMINI.md'),
  ];

  const globalRulesDir = path.join(root, 'config', 'rules');
  if (isExistingDir(globalRulesDir)) {
    for (const fn of fs.readdirSync(globalRulesDir).sort()) {
      if (fn.endsWith('.md')) {
        ruleCandidates.push(path.join(globalRulesDir, fn));
      }
    }
  }

  const pluginsDir = path.join(root, 'config', 'plugins');
  if (isExistingDir(pluginsDir)) {
    for (const pluginName of fs.readdirSync(pluginsDir).sort()) {
      const prDir = path.join(pluginsDir, pluginName, 'rules');
      if (isExistingDir(prDir)) {
        for (const fn of fs.readdirSync(prDir).sort()) {
          if (fn.endsWith('.md')) {
            ruleCandidates.push(path.join(prDir, fn));
          }
        }
      }
    }
  }

  let globalRulesBytes = 0;
  /** @type {string[]} */
  const globalRuleFiles = [];
  const seenRules = new Set();

  for (const rpath of ruleCandidates) {
    const st = statRegularFile(rpath);
    if (!st) {
      continue;
    }
    const nr = normReal(rpath);
    if (seenRules.has(nr)) {
      continue;
    }
    seenRules.add(nr);
    globalRulesBytes += Math.min(st.size, PER_FILE_RULE_CAP);
    globalRuleFiles.push(path.relative(root, rpath));
  }

  const gSkills = measureSkillsDir(path.join(root, 'config', 'skills'));
  const bSkills = measureSkillsDir(path.join(root, 'antigravity-cli', 'builtin', 'skills'));

  const settingsPath = path.join(root, 'settings.json');
  /** @type {boolean | null} */
  let settingsHasAgentsMd = null;
  if (statRegularFile(settingsPath)) {
    try {
      const sdata = /** @type {Record<string, unknown>} */ (readJsonFile(settingsPath));
      const ctx = /** @type {Record<string, unknown> | undefined} */ (sdata.context);
      const fnames = ctx?.fileName;
      settingsHasAgentsMd = Array.isArray(fnames) ? fnames.includes('AGENTS.md') : false;
    } catch {
      settingsHasAgentsMd = false;
    }
  }

  const custBytes =
    gSkills.reduce((sum, s) => sum + s.index_bytes, 0) +
    bSkills.reduce((sum, s) => sum + s.index_bytes, 0);

  return {
    global_rules_bytes: globalRulesBytes,
    global_rule_files: globalRuleFiles,
    global_skills_count: gSkills.length,
    builtin_skills_count: bSkills.length,
    global_cust_bytes: custBytes,
    settings_has_agents_md: settingsHasAgentsMd,
  };
}

/**
 * Computes nominal (4 B/tok) and conservative (3.5 B/tok) rule & customization budgets.
 * @param {string[]} folderPaths
 * @param {{ global_rules_bytes: number, global_cust_bytes: number }} globalFloor
 * @param {{
 *   anchorPath?: string | null,
 *   repoCache?: Map<string, ReturnType<typeof measureRepo>> | null,
 *   measureRepoFn?: typeof measureRepo
 * }} [options]
 */
export function computeProjectBudget(
  folderPaths,
  globalFloor,
  { anchorPath = null, repoCache = null, measureRepoFn = measureRepo } = {},
) {
  const anchorReal = anchorPath ? normReal(anchorPath) : null;
  const seenReal = new Set();
  let subRawBytes = 0;
  let subEffBytes = 0;
  let skCount = 0;
  let skBytes = 0;
  let agCount = 0;
  let agBytes = 0;
  /** @type {string[]} */
  const truncations = [];
  /** @type {string[]} */
  const warnings = [];

  for (const rawFolder of folderPaths) {
    const fp = expandPath(rawFolder);
    const rp = normReal(fp);
    if (seenReal.has(rp)) {
      continue;
    }
    seenReal.add(rp);
    if (!isExistingDir(fp)) {
      warnings.push(`${path.basename(fp)}: missing directory (${fp})`);
      continue;
    }

    const effectiveAnchor = anchorReal && rp !== anchorReal ? anchorReal : null;
    const cacheKey = `${rp}|${effectiveAnchor || ''}`;
    let stats = repoCache ? repoCache.get(cacheKey) : undefined;
    if (!stats) {
      stats = measureRepoFn(fp, effectiveAnchor);
      if (repoCache) {
        repoCache.set(cacheKey, stats);
      }
    }

    subRawBytes += stats.raw_rules_bytes;
    subEffBytes += stats.eff_rules_bytes;
    skCount += stats.skills.length;
    skBytes += stats.skills.reduce((sum, s) => sum + s.index_bytes, 0);
    agCount += stats.agents.length;
    agBytes += stats.agents.reduce((sum, a) => sum + a.index_bytes, 0);

    for (const [fn, sz] of stats.truncated_files) {
      truncations.push(`${path.basename(fp)}/${fn} (${sz.toLocaleString('en-US')} B)`);
    }
    if (stats.claude_only) {
      warnings.push(`${path.basename(fp)}: CLAUDE.md only (no AGENTS.md)`);
    }
    if (stats.broken_agents_symlink) {
      warnings.push(`${path.basename(fp)}: broken .agents symlink`);
    }
  }

  const totRulesBytes = (globalFloor.global_rules_bytes || 0) + subEffBytes;
  const totCustBytes = (globalFloor.global_cust_bytes || 0) + skBytes + agBytes;

  const rulesTok4 = totRulesBytes / 4.0;
  const rulesTok35 = totRulesBytes / 3.5;
  const custTok35 = totCustBytes / 3.5;

  return {
    sub_raw_bytes: subRawBytes,
    sub_eff_bytes: subEffBytes,
    total_rules_bytes: totRulesBytes,
    rules_tokens_4: Math.round(rulesTok4),
    rules_tokens_35: Math.round(rulesTok35),
    rules_pct_35: Number(((rulesTok35 / RULES_TOKEN_BUDGET) * 100.0).toFixed(1)),
    workspace_skills: skCount,
    workspace_agents: agCount,
    total_cust_bytes: totCustBytes,
    cust_tokens_35: Math.round(custTok35),
    cust_pct_35: Number(((custTok35 / CUSTOMIZATION_TOKEN_BUDGET) * 100.0).toFixed(1)),
    truncations,
    warnings,
  };
}

/**
 * Extracts local paths from a project's `projectResources.resources` list.
 * @param {Record<string, unknown>} projectObj
 * @param {string} [platform]
 * @returns {string[]}
 */
export function parseResourcePaths(projectObj, platform = process.platform) {
  if (!projectObj || typeof projectObj !== 'object') {
    return [];
  }
  const pr = /** @type {Record<string, unknown> | undefined} */ (projectObj.projectResources);
  const rawList = Array.isArray(pr?.resources)
    ? pr.resources
    : Array.isArray(projectObj.resources)
      ? projectObj.resources
      : Array.isArray(projectObj.folders)
        ? projectObj.folders
        : [];

  /** @type {string[]} */
  const paths = [];
  for (const item of rawList) {
    let uri = null;
    if (typeof item === 'string') {
      uri = item;
    } else if (item && typeof item === 'object') {
      const obj = /** @type {Record<string, unknown>} */ (item);
      if (obj.gitFolder && typeof obj.gitFolder === 'object') {
        const gf = /** @type {Record<string, unknown>} */ (obj.gitFolder);
        if (typeof gf.folderUri === 'string') {
          uri = gf.folderUri;
        }
      } else if (typeof obj.folderUri === 'string') {
        uri = obj.folderUri;
      } else if (typeof obj.uri === 'string') {
        uri = obj.uri;
      }
    }
    if (uri) {
      paths.push(fileUriToPath(uri, platform));
    }
  }
  return paths;
}

/**
 * Runs a full read-only workspace and Antigravity projects audit.
 * @param {string} [workspaceRoot]
 * @param {string} [projectsDir]
 * @param {{
 *   anchorName?: string | null,
 *   geminiDir?: string,
 *   excludes?: string[],
 *   extraDirs?: string[],
 *   measureRepoFn?: typeof measureRepo,
 *   detectGitInfoFn?: typeof detectGitInfo | typeof detectGitInfoAsync | null
 * }} [options]
 */
export async function runAudit(
  workspaceRoot = '~/environment',
  projectsDir = '~/.gemini/config/projects',
  {
    anchorName = null,
    geminiDir = '~/.gemini',
    excludes = [],
    extraDirs = [],
    measureRepoFn = measureRepo,
    detectGitInfoFn = null,
  } = {},
) {
  const wsRoot = expandPath(workspaceRoot);
  const pDir = expandPath(projectsDir);
  const excludeSet = new Set(excludes);

  let anchorPath = null;
  if (anchorName) {
    const candidate = anchorName.includes('/') || anchorName.includes('\\') || anchorName.startsWith('~')
      ? expandPath(anchorName)
      : path.join(wsRoot, anchorName);
    if (isExistingDir(candidate)) {
      anchorPath = candidate;
    }
  }
  const anchorReal = anchorPath ? normReal(anchorPath) : null;

  const globalFloor = measureGlobalFloor(geminiDir);
  /** @type {Map<string, ReturnType<typeof measureRepo>>} */
  const repoCache = new Map();

  let anchorStats = null;
  if (anchorPath) {
    const key = `${anchorReal}|`;
    anchorStats = measureRepoFn(anchorPath, null);
    repoCache.set(key, anchorStats);
  }

  /** @type {Array<{ name: string, path: string }>} */
  const candidates = [];
  const seenCandidateReals = new Set();

  if (isExistingDir(wsRoot)) {
    for (const entry of fs.readdirSync(wsRoot).sort()) {
      if (entry.startsWith('.') || excludeSet.has(entry)) {
        continue;
      }
      const fullPath = path.join(wsRoot, entry);
      if (!isExistingDir(fullPath)) {
        continue;
      }
      seenCandidateReals.add(normReal(fullPath));
      candidates.push({ name: entry, path: fullPath });
    }
  }

  for (const extra of extraDirs) {
    const fullPath = expandPath(extra);
    const name = path.basename(fullPath);
    if (excludeSet.has(name) || !isExistingDir(fullPath)) {
      continue;
    }
    const realFull = normReal(fullPath);
    if (seenCandidateReals.has(realFull)) {
      continue;
    }
    seenCandidateReals.add(realFull);
    candidates.push({ name, path: fullPath });
  }

  candidates.sort((a, b) => a.name.localeCompare(b.name));

  const concurrency = Math.min(8, Math.max(2, os.cpus().length || 4));
  const gitWorker = detectGitInfoFn || detectGitInfoAsync;

  const repos = await mapWithConcurrency(candidates, concurrency, async ({ name, path: repoPath }) => {
    let isSymlink = false;
    let symlinkTarget = null;
    try {
      const lst = fs.lstatSync(repoPath);
      isSymlink = lst.isSymbolicLink();
      if (isSymlink) {
        symlinkTarget = fs.readlinkSync(repoPath);
      }
    } catch {
      // Ignore stat error
    }

    const repoReal = normReal(repoPath);
    const effectiveAnchor = anchorReal && repoReal !== anchorReal ? anchorReal : null;
    const cacheKey = `${repoReal}|${effectiveAnchor || ''}`;

    const [gitResult, stats] = await Promise.all([
      Promise.resolve(gitWorker(repoPath)),
      Promise.resolve().then(() => {
        let cached = repoCache.get(cacheKey);
        if (!cached) {
          cached = measureRepoFn(repoPath, effectiveAnchor);
          repoCache.set(cacheKey, cached);
        }
        return cached;
      }),
    ]);

    return {
      name,
      path: repoPath,
      is_symlink: isSymlink,
      symlink_target: symlinkTarget,
      git: gitResult,
      stats,
    };
  });

  const liveProjects = [];
  if (isExistingDir(pDir)) {
    const jsonFiles = fs.readdirSync(pDir).filter((f) => f.endsWith('.json')).sort();
    for (const fname of jsonFiles) {
      const fullPath = path.join(pDir, fname);
      let projObj;
      try {
        projObj = /** @type {Record<string, unknown>} */ (readJsonFile(fullPath));
      } catch {
        continue;
      }

      const id = typeof projObj.id === 'string' ? projObj.id : path.basename(fname, '.json');
      const name = typeof projObj.name === 'string' ? projObj.name : id;
      const isDefaultCli = fname === 'default-cli-project.json' || id === 'default-cli-project';
      const paths = parseResourcePaths(projObj);
      const missingPaths = paths.filter((p) => !isExistingDir(p));
      const hasAnchorFirst = Boolean(
        anchorReal && paths.length > 0 && normReal(paths[0]) === anchorReal,
      );

      const currentBudget = computeProjectBudget(paths, globalFloor, {
        anchorPath: hasAnchorFirst ? anchorPath : null,
        repoCache,
        measureRepoFn,
      });

      let withAnchorBudget = null;
      if (anchorPath && !hasAnchorFirst && !isDefaultCli) {
        const filtered = paths.filter((p) => normReal(p) !== anchorReal);
        withAnchorBudget = computeProjectBudget([anchorPath, ...filtered], globalFloor, {
          anchorPath,
          repoCache,
          measureRepoFn,
        });
      }

      liveProjects.push({
        file: fname,
        id,
        name,
        is_default_cli: isDefaultCli,
        paths,
        missing_paths: missingPaths,
        has_anchor_first: hasAnchorFirst,
        current_budget: currentBudget,
        with_anchor_budget: withAnchorBudget,
      });
    }
  }

  return {
    workspace_root: wsRoot,
    projects_dir: pDir,
    anchor_path: anchorPath,
    anchor_stats: anchorStats,
    global_floor: globalFloor,
    live_projects: liveProjects,
    repos,
  };
}

/**
 * Formats an audit report to stdout as concise human-readable diagnostics.
 * @param {Awaited<ReturnType<typeof runAudit>>} report
 */
export function printReport(report) {
  const gf = report.global_floor;
  console.log(`Workspace root : ${report.workspace_root}`);
  console.log(`Projects dir   : ${report.projects_dir}`);
  console.log(`Anchor repo    : ${report.anchor_path || '(none)'}`);
  console.log(
    `Global floor   : rules=${gf.global_rules_bytes}B (${gf.global_rule_files.length} files), ` +
    `skills=${gf.global_skills_count} + ${gf.builtin_skills_count} builtin (${gf.global_cust_bytes}B cust), ` +
    `settings AGENTS.md=${gf.settings_has_agents_md}`,
  );
  console.log('');

  console.log(`=== Antigravity Projects (${report.live_projects.length}) ===`);
  for (const p of report.live_projects) {
    const b = p.current_budget;
    const anchorNote = report.anchor_path
      ? p.has_anchor_first
        ? 'anchor-first'
        : p.is_default_cli
          ? 'default-cli'
          : 'NO anchor-first'
      : 'no anchor set';
    console.log(
      `- ${p.name} [${p.id}] (${p.paths.length} paths, ${anchorNote}): ` +
      `rules ~${b.rules_tokens_35} tok (${b.rules_pct_35}%), ` +
      `cust ~${b.cust_tokens_35} tok (${b.cust_pct_35}%), ` +
      `skills=${b.workspace_skills}, agents=${b.workspace_agents}`,
    );
    for (const t of b.truncations) {
      console.log(`    ! Truncated: ${t}`);
    }
    for (const w of b.warnings) {
      console.log(`    ! ${w}`);
    }
  }
  console.log('');

  console.log(`=== Workspace Folders (${report.repos.length}) ===`);
  for (const r of report.repos) {
    const s = r.stats;
    const gitState = r.git.is_git
      ? r.git.has_commits
        ? `git(${r.git.current_branch || r.git.default_branch || 'detached'})`
        : 'git(unborn)'
      : 'non-git';
    console.log(
      `- ${r.name}: ${gitState}, rules=${s.raw_rules_bytes}B (eff ${s.eff_rules_bytes}B, sub ${s.sub_rules_bytes}B), ` +
      `skills=${s.skills.length}, agents=${s.agents.length}`,
    );
  }
}

const HELP_TEXT = `Usage: node audit_env.mjs [options]

Audit local repositories, rules/customization token budgets, and Antigravity projects.

Options:
  --workspace-root <dir>   Workspace root directory (default: ~/environment)
  --projects-dir <dir>     Antigravity projects directory (default: ~/.gemini/config/projects)
  --anchor <name-or-path>  Optional shared anchor repo mounted first in projects
  --exclude <name>         Directory name to exclude (repeatable)
  --extra-dir <dir>        Extra directory outside workspace root to include (repeatable)
  --json                   Emit machine-readable JSON output
  -h, --help               Show this help message
`;

/**
 * Parses CLI arguments for `audit_env.mjs`.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const { flags, positionals } = parseCliFlags(argv, {
    booleans: ['json'],
    strings: ['workspace-root', 'projects-dir', 'anchor'],
    repeatable: ['exclude', 'extra-dir'],
  });
  if (flags.help) {
    return { help: true };
  }
  if (positionals.length > 0) {
    throw new CliUsageError(`Unexpected positional argument: ${positionals[0]}`);
  }
  return {
    help: false,
    workspaceRoot: typeof flags['workspace-root'] === 'string' ? flags['workspace-root'] : '~/environment',
    projectsDir: typeof flags['projects-dir'] === 'string' ? flags['projects-dir'] : '~/.gemini/config/projects',
    anchorName: typeof flags.anchor === 'string' ? flags.anchor : null,
    excludes: /** @type {string[]} */ (flags.exclude),
    extraDirs: /** @type {string[]} */ (flags['extra-dir']),
    json: Boolean(flags.json),
  };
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
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${msg}\n`);
    console.error(HELP_TEXT);
    return 2;
  }

  if (opts.help) {
    console.log(HELP_TEXT);
    return 0;
  }

  const report = await runAudit(opts.workspaceRoot, opts.projectsDir, {
    anchorName: opts.anchorName,
    excludes: opts.excludes,
    extraDirs: opts.extraDirs,
  });

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printReport(report);
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SCRIPT_PATH)) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
