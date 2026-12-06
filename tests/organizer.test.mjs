import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CUSTOMIZATION_TOKEN_BUDGET,
  PER_FILE_RULE_CAP,
  RULES_TOKEN_BUDGET,
  computeProjectBudget,
  detectGitInfo,
  fileUriToPath,
  measureGlobalFloor,
  measureRepo,
  normReal,
  parseResourcePaths,
  parseSkillIndexBytes,
  runAudit,
} from '../skills/agy-project-organizer/scripts/audit_env.mjs';
import {
  DEFAULT_CLI_FILENAME,
  cmdBackup,
  cmdListBackups,
  cmdRestore,
  validateLabel,
} from '../skills/agy-project-organizer/scripts/backup_restore.mjs';
import {
  buildMigrationPrompt,
  callConversationService,
  closeHttpAgent,
  cmdMigrate,
  cmdRename,
  getTranscriptPath,
  parseLsAddress,
  resolveTargetProject,
  updateAnnotationFlag,
} from '../skills/agy-project-organizer/scripts/cli_sessions.mjs';
import {
  normalizeResource,
  pathToFileUri,
  stageProjects,
  verifyGitBranch,
} from '../skills/agy-project-organizer/scripts/stage_projects.mjs';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TESTS_DIR, '..');
const SCRIPTS_DIR = path.join(REPO_ROOT, 'skills', 'agy-project-organizer', 'scripts');

/** @type {string[]} */
const tempRoots = [];

/**
 * Allocates a cleaned-up temporary directory per test.
 * @returns {string}
 */
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-org-test-'));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  closeHttpAgent();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

/**
 * Runs isolated git commands ignoring host global hooks and gpg signing.
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string}
 */
function runGitIsolated(cwd, args) {
  return execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'tag.gpgsign=false',
      '-c',
      'user.name=Test User',
      '-c',
      'user.email=test@example.com',
      ...args,
    ],
    {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    },
  ).trim();
}

/**
 * Initializes an isolated temporary git repository.
 * @param {string} repoDir
 * @param {{ initialCommit?: boolean, branch?: string }} [options]
 */
function initGitRepo(repoDir, { initialCommit = true, branch = 'main' } = {}) {
  fs.mkdirSync(repoDir, { recursive: true });
  runGitIsolated(repoDir, ['init', '-b', branch]);
  if (initialCommit) {
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# test\n', 'utf8');
    runGitIsolated(repoDir, ['add', 'README.md']);
    runGitIsolated(repoDir, ['commit', '-m', 'init']);
  }
}

describe('audit_env.mjs', () => {
  it('converts file:// URIs across POSIX, Windows drives, and UNC shares', () => {
    assert.equal(fileUriToPath('file:///home/demo/my%20repo', 'posix'), '/home/demo/my repo');
    assert.equal(fileUriToPath('file:///c%3A/Users/Demo/my%20repo', 'win32'), 'c:\\Users\\Demo\\my repo');
    assert.equal(fileUriToPath('file://C:/Users/Demo/project', 'win32'), 'C:\\Users\\Demo\\project');
    assert.equal(fileUriToPath('file://nas/share/team%20folder', 'win32'), '\\\\nas\\share\\team folder');
    assert.equal(fileUriToPath('file://nas/share/team%20folder', 'posix'), '//nas/share/team folder');
  });

  it('measures repos, truncations, skill symlinks, agents, and global floor', () => {
    const tmp = makeTempDir();
    const ws = path.join(tmp, 'ws');
    const anchor = path.join(ws, 'workbench');
    const repoA = path.join(ws, 'repo-a');
    const repoB = path.join(ws, 'repo-b');
    const gemini = path.join(tmp, '.gemini');

    fs.mkdirSync(path.join(anchor, '.agents', 'skills', 'shared-skill'), { recursive: true });
    fs.writeFileSync(
      path.join(anchor, 'AGENTS.md'),
      '# Workbench Rules\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(anchor, '.agents', 'skills', 'shared-skill', 'SKILL.md'),
      '---\nname: shared-skill\ndescription: >-\n  Shared workbench\n  helper skill.\n---\n# Body\n',
      'utf8',
    );

    fs.mkdirSync(path.join(repoA, '.agents', 'rules'), { recursive: true });
    fs.mkdirSync(path.join(repoA, '.agents', 'skills', 'local-skill'), { recursive: true });
    fs.mkdirSync(path.join(repoA, '.agents', 'agents', 'reviewer'), { recursive: true });
    fs.writeFileSync(path.join(repoA, 'AGENTS.md'), 'x'.repeat(PER_FILE_RULE_CAP + 500), 'utf8');
    fs.symlinkSync(path.join(repoA, 'AGENTS.md'), path.join(repoA, 'GEMINI.md'));
    fs.writeFileSync(path.join(repoA, '.agents', 'rules', 'extra.md'), 'sub rule', 'utf8');
    fs.writeFileSync(
      path.join(repoA, '.agents', 'skills', 'local-skill', 'SKILL.md'),
      '---\nname: local-skill\ndescription: Local helper\n---\n',
      'utf8',
    );
    fs.symlinkSync(
      path.join(anchor, '.agents', 'skills', 'shared-skill'),
      path.join(repoA, '.agents', 'skills', 'shared-skill'),
    );
    fs.writeFileSync(
      path.join(repoA, '.agents', 'agents', 'reviewer', 'agent.json'),
      JSON.stringify({ name: 'reviewer', description: 'Checks code' }),
      'utf8',
    );
    fs.writeFileSync(path.join(repoA, '.agents', 'agents', 'quick.md'), '# Quick agent\n', 'utf8');

    fs.mkdirSync(repoB, { recursive: true });
    fs.writeFileSync(path.join(repoB, 'CLAUDE.md'), '# Claude only\n', 'utf8');
    fs.symlinkSync(path.join(tmp, 'nonexistent-target'), path.join(repoB, '.agents'));

    fs.mkdirSync(path.join(gemini, 'config', 'rules'), { recursive: true });
    fs.mkdirSync(path.join(gemini, 'config', 'plugins', 'demo', 'rules'), { recursive: true });
    fs.mkdirSync(path.join(gemini, 'config', 'skills', 'global-sk'), { recursive: true });
    fs.mkdirSync(path.join(gemini, 'antigravity-cli', 'builtin', 'skills', 'builtin-sk'), { recursive: true });
    fs.writeFileSync(path.join(gemini, 'GEMINI.md'), '# Global\n', 'utf8');
    fs.writeFileSync(path.join(gemini, 'config', 'rules', 'custom.md'), '# Rule\n', 'utf8');
    fs.writeFileSync(path.join(gemini, 'config', 'plugins', 'demo', 'rules', 'p.md'), '# Plugin\n', 'utf8');
    fs.writeFileSync(
      path.join(gemini, 'config', 'skills', 'global-sk', 'SKILL.md'),
      '---\nname: global-sk\ndescription: Global skill\n---\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(gemini, 'antigravity-cli', 'builtin', 'skills', 'builtin-sk', 'SKILL.md'),
      '---\nname: builtin-sk\ndescription: Builtin skill\n---\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(gemini, 'settings.json'),
      JSON.stringify({ context: { fileName: ['GEMINI.md', 'AGENTS.md'] } }),
      'utf8',
    );

    const parsedSkill = parseSkillIndexBytes(
      path.join(anchor, '.agents', 'skills', 'shared-skill', 'SKILL.md'),
    );
    assert.equal(parsedSkill.name, 'shared-skill');
    assert.match(parsedSkill.description, /Shared workbench helper skill\./);

    const statsWithAnchor = measureRepo(repoA, anchor);
    assert.equal(statsWithAnchor.raw_rules_bytes, PER_FILE_RULE_CAP + 500);
    assert.equal(statsWithAnchor.eff_rules_bytes, PER_FILE_RULE_CAP);
    assert.equal(statsWithAnchor.truncated_files.length, 1);
    assert.deepEqual(statsWithAnchor.external_skill_symlinks, ['shared-skill']);
    assert.deepEqual(statsWithAnchor.skills.map((s) => s.name), ['local-skill']);
    assert.equal(statsWithAnchor.agents.length, 2);
    assert.equal(statsWithAnchor.sub_rules_bytes, Buffer.byteLength('sub rule', 'utf8'));

    const statsB = measureRepo(repoB);
    assert.equal(statsB.claude_only, true);
    assert.equal(statsB.broken_agents_symlink, true);

    const floor = measureGlobalFloor(gemini);
    assert.equal(floor.global_rule_files.length, 3);
    assert.equal(floor.global_skills_count, 1);
    assert.equal(floor.builtin_skills_count, 1);
    assert.equal(floor.settings_has_agents_md, true);
    assert.ok(floor.global_cust_bytes > 0);

    const budget = computeProjectBudget([anchor, repoA, repoB], floor, { anchorPath: anchor });
    assert.equal(budget.workspace_skills, 2); // shared-skill once from anchor + local-skill from repoA
    assert.equal(budget.workspace_agents, 2);
    assert.equal(budget.truncations.length, 1);
    assert.ok(budget.warnings.some((w) => w.includes('CLAUDE.md only')));
    assert.ok(budget.warnings.some((w) => w.includes('broken .agents symlink')));
    assert.equal(typeof budget.rules_tokens_4, 'number');
    assert.equal(typeof budget.rules_tokens_35, 'number');
    assert.ok(RULES_TOKEN_BUDGET === 20000 && CUSTOMIZATION_TOKEN_BUDGET === 20000);
  });

  it('supports --exclude and --extra-dir in runAudit', async () => {
    const tmp = makeTempDir();
    const ws = path.join(tmp, 'ws');
    const excluded = path.join(ws, 'scratch-repo');
    const kept = path.join(ws, 'app-repo');
    const extra = path.join(tmp, 'external-lib');
    const projectsDir = path.join(tmp, 'projects');
    const gemini = path.join(tmp, '.gemini');

    fs.mkdirSync(excluded, { recursive: true });
    fs.mkdirSync(kept, { recursive: true });
    fs.mkdirSync(extra, { recursive: true });
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.mkdirSync(gemini, { recursive: true });

    const report = await runAudit(ws, projectsDir, {
      geminiDir: gemini,
      excludes: ['scratch-repo'],
      extraDirs: [extra],
    });

    assert.deepEqual(
      report.repos.map((r) => r.name),
      ['app-repo', 'external-lib'],
    );
    assert.equal(report.global_floor.settings_has_agents_md, null);
  });

  it('detects git born, unborn, detached HEAD, and origin/HEAD state', () => {
    const tmp = makeTempDir();
    const unborn = path.join(tmp, 'unborn');
    const bare = path.join(tmp, 'remote.git');
    const cloned = path.join(tmp, 'cloned');

    initGitRepo(unborn, { initialCommit: false, branch: 'main' });
    const unbornInfo = detectGitInfo(unborn);
    assert.equal(unbornInfo.is_git, true);
    assert.equal(unbornInfo.has_commits, false);
    assert.equal(unbornInfo.default_branch, null);

    fs.mkdirSync(bare, { recursive: true });
    runGitIsolated(bare, ['init', '--bare', '-b', 'trunk']);

    const seed = path.join(tmp, 'seed');
    initGitRepo(seed, { initialCommit: true, branch: 'trunk' });
    runGitIsolated(seed, ['remote', 'add', 'origin', bare]);
    runGitIsolated(seed, ['push', '-u', 'origin', 'trunk']);
    runGitIsolated(bare, ['symbolic-ref', 'HEAD', 'refs/heads/trunk']);

    runGitIsolated(tmp, ['clone', bare, cloned]);
    const bornInfo = detectGitInfo(cloned);
    assert.equal(bornInfo.is_git, true);
    assert.equal(bornInfo.has_commits, true);
    assert.equal(bornInfo.origin_head, 'origin/trunk');
    assert.equal(bornInfo.default_branch, 'trunk');
    assert.equal(bornInfo.current_branch, 'trunk');
    assert.match(bornInfo.last_commit || '', /^\d{4}-\d{2}-\d{2}$/);

    const sha = runGitIsolated(cloned, ['rev-parse', 'HEAD']);
    runGitIsolated(cloned, ['checkout', '--detach', sha]);
    const detachedInfo = detectGitInfo(cloned);
    assert.equal(detachedInfo.has_commits, true);
    assert.equal(detachedInfo.current_branch, null);
    assert.equal(detachedInfo.default_branch, 'trunk');
  });

  it('preserves sorted repo order and memoizes measureRepo calls in runAudit', async () => {
    const tmp = makeTempDir();
    const ws = path.join(tmp, 'ws');
    const anchor = path.join(ws, 'anchor');
    const r1 = path.join(ws, 'zebra');
    const r2 = path.join(ws, 'alpha');
    const projectsDir = path.join(tmp, 'projects');
    const gemini = path.join(tmp, '.gemini');

    fs.mkdirSync(anchor, { recursive: true });
    fs.mkdirSync(r1, { recursive: true });
    fs.mkdirSync(r2, { recursive: true });
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.mkdirSync(gemini, { recursive: true });

    const projObj = {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Demo',
      projectResources: {
        resources: [
          { folderUri: pathToFileUri(r2) },
          { folderUri: pathToFileUri(r1) },
        ],
      },
    };
    fs.writeFileSync(path.join(projectsDir, `${projObj.id}.json`), JSON.stringify(projObj), 'utf8');
    assert.deepEqual(
      parseResourcePaths(projObj).map((p) => normReal(p)),
      [normReal(r2), normReal(r1)],
    );

    let calls = 0;
    const spyMeasure = (rp, aReal) => {
      calls++;
      return measureRepo(rp, aReal);
    };

    const report = await runAudit(ws, projectsDir, {
      anchorName: 'anchor',
      geminiDir: gemini,
      measureRepoFn: spyMeasure,
    });

    assert.deepEqual(report.repos.map((r) => r.name), ['alpha', 'anchor', 'zebra']);
    // 1 call for anchor (null) + 1 each for alpha/zebra (anchor) + 2 unanchored lookups in current_budget (null)
    // while with_anchor_budget hits the anchor-keyed cache 100% with 0 extra calls!
    assert.equal(calls, 5);
    assert.ok(report.live_projects[0].with_anchor_budget !== null);
  });
});

describe('stage_projects.mjs', () => {
  it('converts local and UNC paths to file:// URIs', () => {
    assert.equal(pathToFileUri('/home/demo/my repo', 'posix'), 'file:///home/demo/my%20repo');
    assert.equal(pathToFileUri('C:\\Users\\Demo\\my repo', 'win32'), 'file:///c%3A/Users/Demo/my%20repo');
    assert.equal(pathToFileUri('D:\\', 'win32'), 'file:///d%3A/');
    assert.equal(pathToFileUri('\\\\nas\\share\\team folder', 'win32'), 'file://nas/share/team%20folder');
  });

  it('stages Anchor-first specs, handles per-project overrides, unborn guard, and live dir protection', () => {
    const tmp = makeTempDir();
    const ws = path.join(tmp, 'ws');
    const anchor = path.join(ws, 'workbench');
    const born = path.join(ws, 'app-main');
    const unborn = path.join(ws, 'app-unborn');
    const plain = path.join(ws, 'notes');
    const gemini = path.join(tmp, '.gemini');
    const outDir = path.join(tmp, 'staged');

    fs.mkdirSync(anchor, { recursive: true });
    fs.mkdirSync(plain, { recursive: true });
    fs.mkdirSync(path.join(gemini, 'config', 'projects'), { recursive: true });
    initGitRepo(born, { initialCommit: true, branch: 'development' });
    initGitRepo(unborn, { initialCommit: false, branch: 'main' });

    const specPath = path.join(tmp, 'spec.json');
    const pid1 = '22222222-2222-4222-8222-222222222222';
    const pid2 = '33333333-3333-4333-8333-333333333333';
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        projects: [
          {
            id: pid1,
            name: 'App Stack',
            resources: ['app-main', 'app-unborn', 'workbench'],
            settings: { fileAccessPolicy: 'WORKSPACE_ONLY' },
            isWorkspaceOnly: true,
          },
          {
            id: pid2,
            name: 'Notes Only',
            anchor: false,
            resources: [{ folder: 'notes', kind: 'folderUri' }],
          },
        ],
      }),
      'utf8',
    );

    // Refuses staging into live ~/.gemini/config/projects
    assert.throws(
      () => stageProjects(specPath, path.join(gemini, 'config', 'projects'), ws, { anchorName: 'workbench', geminiDir: gemini, quiet: true }),
      /live config directory/i,
    );

    const { projectsOut, manifestPath, manifestEntries } = stageProjects(specPath, outDir, ws, {
      anchorName: 'workbench',
      geminiDir: gemini,
      quiet: true,
    });

    assert.equal(manifestEntries.length, 2);
    assert.ok(fs.existsSync(manifestPath));

    const p1 = JSON.parse(fs.readFileSync(path.join(projectsOut, `${pid1}.json`), 'utf8'));
    assert.equal(p1.projectResources.resources[0].folderUri, pathToFileUri(anchor));
    assert.deepEqual(p1.projectResources.resources[1], {
      gitFolder: { folderUri: pathToFileUri(born), defaultBranch: 'development' },
    });
    assert.deepEqual(p1.projectResources.resources[2], { folderUri: pathToFileUri(unborn) });
    assert.equal(p1.projectResources.resources.length, 3);
    assert.deepEqual(p1.settings, { fileAccessPolicy: 'WORKSPACE_ONLY' });
    assert.equal(p1.isWorkspaceOnly, true);

    const p2 = JSON.parse(fs.readFileSync(path.join(projectsOut, `${pid2}.json`), 'utf8'));
    assert.deepEqual(p2.projectResources.resources, [{ folderUri: pathToFileUri(plain) }]);
    assert.equal('settings' in p2, false);

    // Explicit kind=gitFolder on unborn repo fails cleanly
    assert.throws(
      () => normalizeResource({ folder: 'app-unborn', kind: 'gitFolder' }, ws),
      /no commits yet/i,
    );
  });

  it('verifies git branches strictly without prefix shadowing', () => {
    const tmp = makeTempDir();
    const repo = path.join(tmp, 'repo');
    initGitRepo(repo, { initialCommit: true, branch: 'feat/sub' });

    assert.equal(verifyGitBranch(repo, 'feat/sub'), true);
    assert.equal(verifyGitBranch(repo, 'feat'), false);
    assert.equal(verifyGitBranch(repo, 'feat/*'), true);
    assert.equal(verifyGitBranch(repo, 'nonexistent'), false);
  });

  it('memoizes gitInfo, branch checks, and measureRepo calls during stageProjects', () => {
    const tmp = makeTempDir();
    const ws = path.join(tmp, 'ws');
    const shared = path.join(ws, 'shared');
    const gemini = path.join(tmp, '.gemini');
    const outDir = path.join(tmp, 'staged');
    fs.mkdirSync(gemini, { recursive: true });
    initGitRepo(shared, { initialCommit: true, branch: 'main' });

    const specPath = path.join(tmp, 'spec.json');
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        projects: [
          { name: 'Group One', resources: ['shared'] },
          { name: 'Group Two', resources: ['shared'] },
        ],
      }),
      'utf8',
    );

    let gitCalls = 0;
    let branchCalls = 0;
    let measureCalls = 0;

    stageProjects(specPath, outDir, ws, {
      geminiDir: gemini,
      quiet: true,
      detectGitInfoFn: (p) => {
        gitCalls++;
        return detectGitInfo(p);
      },
      verifyGitBranchFn: (p, b) => {
        branchCalls++;
        return verifyGitBranch(p, b);
      },
      measureRepoFn: (p, a) => {
        measureCalls++;
        return measureRepo(p, a);
      },
    });

    assert.equal(gitCalls, 1);
    assert.equal(branchCalls, 1);
    assert.equal(measureCalls, 1);
  });
});

describe('backup_restore.mjs', () => {
  it('supports dry-runs, labeled backups, newest-first listing, and zero-rm verified restore', () => {
    const tmp = makeTempDir();
    const pDir = path.join(tmp, 'projects');
    const bRoot = path.join(tmp, 'backups');
    fs.mkdirSync(pDir, { recursive: true });

    const defCli = { id: 'default-cli-project', name: 'CLI Project', projectResources: {} };
    const pA = { id: '44444444-4444-4444-8444-444444444444', name: 'Proj A', projectResources: {} };
    fs.writeFileSync(path.join(pDir, DEFAULT_CLI_FILENAME), JSON.stringify(defCli), 'utf8');
    fs.writeFileSync(path.join(pDir, `${pA.id}.json`), JSON.stringify(pA), 'utf8');

    assert.throws(() => validateLabel('../evil'), /Invalid backup label/);

    const dryBak = cmdBackup({ label: 'pre-reorg', projectsDir: pDir, backupRoot: bRoot, yes: false, quiet: true });
    assert.equal(dryBak.dry_run, true);
    assert.equal(fs.existsSync(bRoot), false);

    const realBak = cmdBackup({ label: 'pre-reorg', projectsDir: pDir, backupRoot: bRoot, yes: true, quiet: true });
    assert.equal(realBak.dry_run, false);
    assert.match(path.basename(realBak.backup_dir), /^\d{8}-\d{6}-pre-reorg$/);

    // Modify live dir: edit pA and add an extra file
    const pB = { id: '55555555-5555-4555-8555-555555555555', name: 'Extra B', projectResources: {} };
    fs.writeFileSync(path.join(pDir, `${pA.id}.json`), JSON.stringify({ ...pA, name: 'Modified A' }), 'utf8');
    fs.writeFileSync(path.join(pDir, `${pB.id}.json`), JSON.stringify(pB), 'utf8');

    const listBefore = cmdListBackups({ backupRoot: bRoot, quiet: true });
    assert.equal(listBefore.length, 1);
    assert.equal(listBefore[0].has_default_cli, true);

    const dryRes = cmdRestore({ backupArg: path.basename(realBak.backup_dir), projectsDir: pDir, backupRoot: bRoot, yes: false, quiet: true });
    assert.equal(dryRes.dry_run, true);
    assert.deepEqual(dryRes.extra_files, [`${pB.id}.json`]);
    assert.ok(fs.existsSync(path.join(pDir, `${pB.id}.json`)));

    const realRes = cmdRestore({ backupArg: realBak.backup_dir, projectsDir: pDir, backupRoot: bRoot, yes: true, quiet: true });
    assert.equal(realRes.dry_run, false);
    assert.equal(fs.existsSync(path.join(pDir, `${pB.id}.json`)), false);
    assert.ok(fs.existsSync(path.join(realRes.safety_dir, 'moved-extra', `${pB.id}.json`)));
    const restoredA = JSON.parse(fs.readFileSync(path.join(pDir, `${pA.id}.json`), 'utf8'));
    assert.equal(restoredA.name, 'Proj A');

    // Enforce zero delete syscalls in backup_restore.mjs source
    const brSource = fs.readFileSync(path.join(SCRIPTS_DIR, 'backup_restore.mjs'), 'utf8');
    assert.equal(/\b(?:fs\.)?(?:unlink|rm|rmdir)(?:Sync)?\s*\(/i.test(brSource), false);
    assert.equal(/\bfs\.promises\.(?:unlink|rm|rmdir)\b/i.test(brSource), false);
  });
});

describe('cli_sessions.mjs', () => {
  it('resolves target projects safely, builds read-only handoff prompt, and keeps dry-runs offline', async () => {
    const tmp = makeTempDir();
    const pDir = path.join(tmp, 'projects');
    fs.mkdirSync(pDir, { recursive: true });
    const projId = '66666666-6666-4666-8666-666666666666';
    fs.writeFileSync(path.join(pDir, 'default-cli-project.json'), JSON.stringify({ id: 'default-cli-project', name: 'CLI Project' }), 'utf8');
    fs.writeFileSync(path.join(pDir, `${projId}.json`), JSON.stringify({ id: projId, name: 'Work Stack' }), 'utf8');

    assert.throws(() => resolveTargetProject('default-cli-project', pDir), /Refusing default-cli-project/);
    assert.deepEqual(resolveTargetProject('work stack', pDir), [projId, 'Work Stack']);

    const prevAppDir = process.env.ANTIGRAVITY_APP_DATA_DIR;
    process.env.ANTIGRAVITY_APP_DATA_DIR = path.join(tmp, 'app-data');
    try {
      const tPath = getTranscriptPath('conv-123');
      assert.equal(
        tPath,
        path.join(tmp, 'app-data', 'brain', 'conv-123', '.system_generated', 'logs', 'transcript.jsonl'),
      );
      const prompt = buildMigrationPrompt('conv-123', 'Session Title', tPath);
      assert.match(prompt, /conversation:\/\/conv-123/);
      assert.match(prompt, /Strictly do NOT execute any mutating/);
    } finally {
      if (prevAppDir === undefined) {
        delete process.env.ANTIGRAVITY_APP_DATA_DIR;
      } else {
        process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppDir;
      }
    }

    const offlineRpc = async () => {
      throw new Error('Dry-run must remain completely offline');
    };

    const migDry = await cmdMigrate({
      conversationId: 'conv-123',
      targetProject: 'Work Stack',
      projectsDir: pDir,
      model: 'gemini-test',
      yes: false,
      rpcFn: offlineRpc,
      quiet: true,
    });
    assert.equal(migDry.dry_run, true);

    const renDry = await cmdRename({
      conversationId: 'conv-123',
      title: 'Renamed',
      yes: false,
      rpcFn: offlineRpc,
      quiet: true,
    });
    assert.equal(renDry.dry_run, true);

    const archDry = await updateAnnotationFlag({
      conversationIds: ['conv-123'],
      field: 'archived',
      value: true,
      actionLower: 'archive',
      actionPast: 'Archived',
      skipPinned: true,
      yes: false,
      rpcFn: offlineRpc,
      quiet: true,
    });
    assert.equal(archDry.dry_run, true);
  });

  it('batches archive lookups via ListConversations with GetConversation fallback and pinned protection', async () => {
    const rpcCalls = [];
    const mockRpc = async (method, payload) => {
      rpcCalls.push({ method, payload });
      if (method === 'ListConversations') {
        if (!payload.pageToken) {
          return {
            conversations: [
              { id: 'c1', annotations: { pinned: false } },
              { id: 'c2', annotations: { pinned: true } },
            ],
            nextPageToken: 'page2',
          };
        }
        return {
          conversations: [{ id: 'c3', annotations: { pinned: false } }],
          nextPageToken: '',
        };
      }
      if (method === 'GetConversation') {
        return { conversation: { id: payload.conversationId, annotations: { pinned: false } } };
      }
      if (method === 'UpdateConversation') {
        return { conversation: { id: payload.conversationId, annotations: payload.annotations } };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    };

    const res = await updateAnnotationFlag({
      conversationIds: ['c1', 'c2', 'c3', 'c4'],
      field: 'archived',
      value: true,
      actionLower: 'archive',
      actionPast: 'Archived',
      skipPinned: true,
      allowPinned: false,
      yes: true,
      rpcFn: mockRpc,
      quiet: true,
    });

    assert.equal(res.dry_run, false);
    assert.deepEqual(res.skipped, ['c2']);
    assert.deepEqual(res.updated.map((u) => u.id), ['c1', 'c3', 'c4']);
    // Only c4 needed GetConversation fallback; ListConversations ran twice across 2 pages
    assert.equal(rpcCalls.filter((c) => c.method === 'ListConversations').length, 2);
    assert.deepEqual(rpcCalls.filter((c) => c.method === 'GetConversation').map((c) => c.payload.conversationId), ['c4']);

    const forceRes = await updateAnnotationFlag({
      conversationIds: ['c2'],
      field: 'archived',
      value: true,
      actionLower: 'archive',
      actionPast: 'Archived',
      skipPinned: true,
      allowPinned: true,
      yes: true,
      rpcFn: mockRpc,
      quiet: true,
    });
    assert.deepEqual(forceRes.skipped, []);
    assert.equal(forceRes.updated[0].id, 'c2');
  });

  it('reuses keep-alive connections, bypasses HTTP proxies, rewrites Win32 loopback, and restricts retries safely', async () => {
    assert.deepEqual(parseLsAddress('localhost:8080', 'win32'), {
      host: '127.0.0.1',
      port: 8080,
      baseUrl: 'http://127.0.0.1:8080',
    });

    let tcpConnections = 0;
    let updateAttempts = 0;
    let createAttempts = 0;
    let serverMode = 'normal';

    const server = http.createServer((req, res) => {
      assert.equal(req.headers['connect-protocol-version'], '1');
      assert.equal(req.headers['x-antigravity-csrf-token'], 'csrf-secret-test');

      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const method = req.url?.split('/').pop();
        if (method === 'UpdateConversation') {
          updateAttempts++;
          if (serverMode === 'drop-first-update' && updateAttempts === 1) {
            req.socket.destroy();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ conversation: { id: 'c1', annotations: { pinned: true } } }));
          return;
        }
        if (method === 'CreateConversation') {
          createAttempts++;
          if (serverMode === 'drop-create') {
            req.socket.destroy();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ conversation: { id: 'new-1' } }));
          return;
        }
        if (method === 'GetConversation' && serverMode === 'http-400') {
          res.writeHead(400, { 'Content-Type': 'text/plain' });
          res.end('bad conversation id');
          return;
        }
        if (method === 'GetConversation' && serverMode === 'timeout') {
          setTimeout(() => {
            if (!res.destroyed) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end('{}');
            }
          }, 1500);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversations: [], nextPageToken: '' }));
      });
    });

    server.on('connection', () => {
      tcpConnections++;
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = /** @type {import('node:net').AddressInfo} */ (server.address());

    const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    const prevHttpProxy = process.env.HTTP_PROXY;
    const prevHttpsProxy = process.env.HTTPS_PROXY;

    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${addr.port}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-secret-test';
    process.env.HTTP_PROXY = 'http://127.0.0.1:1';
    process.env.HTTPS_PROXY = 'http://127.0.0.1:1';

    try {
      await callConversationService('ListConversations', { pageSize: 10 });
      await callConversationService('GetConversation', { conversationId: 'c1' });
      await callConversationService('UpdateConversation', { conversationId: 'c1', annotations: { pinned: true } });
      assert.equal(tcpConnections, 1);

      closeHttpAgent();
      serverMode = 'drop-first-update';
      updateAttempts = 0;
      const retried = await callConversationService('UpdateConversation', {
        conversationId: 'c1',
        annotations: { pinned: true },
      });
      assert.equal(retried.conversation.id, 'c1');
      assert.equal(updateAttempts, 2);

      serverMode = 'drop-create';
      createAttempts = 0;
      await assert.rejects(
        () => callConversationService('CreateConversation', { projectId: 'p1', model: 'm1' }),
        /Could not connect/,
      );
      assert.equal(createAttempts, 1);

      serverMode = 'http-400';
      await assert.rejects(
        () => callConversationService('GetConversation', { conversationId: 'missing' }),
        /HTTP 400: bad conversation id/,
      );

      serverMode = 'timeout';
      await assert.rejects(
        () => callConversationService('GetConversation', { conversationId: 'slow' }, { timeout: 0.15 }),
        /timed out/,
      );
    } finally {
      closeHttpAgent();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS; else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
      if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN; else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
      if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY; else process.env.HTTP_PROXY = prevHttpProxy;
      if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = prevHttpsProxy;
    }
  });
});

describe('CLI entrypoints & repository hygiene', () => {
  it('executes --help cleanly on all 4 CLI .mjs entrypoints', () => {
    for (const scriptName of ['audit_env.mjs', 'backup_restore.mjs', 'stage_projects.mjs', 'cli_sessions.mjs']) {
      const stdout = execFileSync(process.execPath, [path.join(SCRIPTS_DIR, scriptName), '--help'], {
        encoding: 'utf8',
      });
      assert.match(stdout, /^Usage:/m, `${scriptName} --help should print Usage`);
    }
  });

  it('contains zero Python references, AI watermarks, or host/private leaks in non-test files', () => {
    const forbidden = [
      /\bpython3?\b/i,
      /\.py\b/i,
      /Co-Authored-By/i,
      /Generated with /i,
      /\/home\/(?!user\b)[a-z0-9_-]+\/environment/i,
    ];

    /** @type {string[]} */
    const files = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'tests') {
          continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && /\.(mjs|json|md|sh|ps1)$/i.test(entry.name)) {
          files.push(full);
        }
      }
    };
    walk(REPO_ROOT);

    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      for (const re of forbidden) {
        assert.equal(re.test(text), false, `Forbidden pattern ${re} found in ${path.relative(REPO_ROOT, f)}`);
      }
    }
  });
});
