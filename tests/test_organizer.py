#!/usr/bin/env python3
"""Unit tests for agy-project-organizer helper scripts."""

from __future__ import annotations

import contextlib
import http.client
import http.server
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import types
import unittest
from unittest import mock
import uuid

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS_DIR = os.path.join(REPO_ROOT, "skills", "agy-project-organizer", "scripts")
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import audit_env  # noqa: E402
import backup_restore  # noqa: E402
import cli_sessions  # noqa: E402
import stage_projects  # noqa: E402


def _write_text(path: str, text: str) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)


def _init_git_repo(repo_dir: str, with_commit: bool = True, branch: str = "main") -> None:
    os.makedirs(repo_dir, exist_ok=True)
    git_env = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
    subprocess.run(
        ["git", "-c", "init.templateDir=", "-C", repo_dir, "init", "-b", branch],
        env=git_env,
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    if with_commit:
        empty_hooks = os.path.join(repo_dir, ".git", "empty-hooks")
        os.makedirs(empty_hooks, exist_ok=True)
        subprocess.run(["git", "-C", repo_dir, "config", "user.name", "Tester"], env=git_env, check=True)
        subprocess.run(["git", "-C", repo_dir, "config", "user.email", "tester@example.com"], env=git_env, check=True)
        subprocess.run(["git", "-C", repo_dir, "config", "core.hooksPath", empty_hooks], env=git_env, check=True)
        subprocess.run(["git", "-C", repo_dir, "config", "commit.gpgsign", "false"], env=git_env, check=True)
        subprocess.run(["git", "-C", repo_dir, "config", "core.autocrlf", "false"], env=git_env, check=True)
        _write_text(os.path.join(repo_dir, "README.md"), "# Test Repo\n")
        subprocess.run(["git", "-C", repo_dir, "add", "README.md"], env=git_env, check=True)
        subprocess.run(
            ["git", "-C", repo_dir, "commit", "--no-verify", "-m", "init"],
            env=git_env,
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )


class TestAuditEnv(unittest.TestCase):
    def test_file_uri_to_path_variants(self) -> None:
        self.assertEqual(audit_env.file_uri_to_path("file:///c%3A/Users/demo/repo"), os.path.normpath("c:/Users/demo/repo"))
        self.assertEqual(audit_env.file_uri_to_path("file://C:/Users/demo/repo"), os.path.normpath("C:/Users/demo/repo"))
        posix_expected = os.path.normpath("/home/demo/repo") if os.name == "nt" else "/home/demo/repo"
        self.assertEqual(audit_env.file_uri_to_path("file:///home/demo/repo"), posix_expected)
        unc_expected = os.path.normpath("\\\\fileserver\\share\\proj") if os.name == "nt" else os.path.normpath("//fileserver/share/proj")
        self.assertEqual(audit_env.file_uri_to_path("file://fileserver/share/proj"), unc_expected)

    def test_measure_repo_and_global_floor(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            gemini = os.path.join(tmp, ".gemini")
            _write_text(os.path.join(gemini, "AGENTS.md"), "global rule\n")
            _write_text(os.path.join(gemini, "config", "rules", "extra.md"), "extra rule\n")
            _write_text(os.path.join(gemini, "config", "plugins", "demo", "rules", "AGENTS.md"), "plugin rule\n")
            _write_text(
                os.path.join(gemini, "config", "skills", "s1", "SKILL.md"),
                "---\nname: s1\ndescription: sample skill\n---\n# Body\n",
            )
            _write_text(
                os.path.join(gemini, "settings.json"),
                json.dumps({"context": {"fileName": ["AGENTS.md"]}}),
            )

            gf = audit_env.measure_global_floor(gemini)
            self.assertEqual(len(gf["global_rule_files"]), 3)
            self.assertEqual(gf["global_skills_count"], 1)
            self.assertTrue(gf["settings_has_agents_md"])

            big_repo = os.path.join(tmp, "big-repo")
            _write_text(os.path.join(big_repo, "AGENTS.md"), "a" * (audit_env.PER_FILE_RULE_CAP + 500))
            _write_text(
                os.path.join(big_repo, ".agents", "skills", "local-sk", "SKILL.md"),
                "---\nname: local-sk\ndescription: local helper\n---\n",
            )
            stats = audit_env.measure_repo(big_repo)
            self.assertEqual(stats["eff_rules_bytes"], audit_env.PER_FILE_RULE_CAP)
            self.assertEqual(len(stats["truncated_files"]), 1)
            self.assertEqual(len(stats["skills"]), 1)

            claude_repo = os.path.join(tmp, "claude-repo")
            _write_text(os.path.join(claude_repo, "CLAUDE.md"), "# Claude only\n")
            c_stats = audit_env.measure_repo(claude_repo)
            self.assertTrue(c_stats["claude_only"])

    def test_run_audit_exclude_and_extra_dir(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = os.path.join(tmp, "ws")
            os.makedirs(os.path.join(ws, "keep-me"))
            os.makedirs(os.path.join(ws, "skip-me"))
            extra = os.path.join(tmp, "outside-repo")
            os.makedirs(extra)
            projects = os.path.join(tmp, "projects")
            os.makedirs(projects)
            gemini = os.path.join(tmp, ".gemini")
            os.makedirs(gemini)

            report = audit_env.run_audit(
                ws,
                projects,
                gemini_dir=gemini,
                excludes=["skip-me"],
                extra_dirs=[extra],
            )
            names = [r["name"] for r in report["repos"]]
            self.assertEqual(names, ["keep-me", "outside-repo"])

    def test_detect_git_info_born_unborn_detached_and_origin_head(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            git_env = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
            born = os.path.join(tmp, "born")
            _init_git_repo(born, with_commit=True, branch="develop")
            subprocess.run(
                ["git", "-C", born, "update-ref", "refs/remotes/origin/develop", "HEAD"],
                env=git_env,
                check=True,
            )
            subprocess.run(
                ["git", "-C", born, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop"],
                env=git_env,
                check=True,
            )

            born_info = audit_env.detect_git_info(born)
            self.assertTrue(born_info["is_git"])
            self.assertTrue(born_info["has_commits"])
            self.assertEqual(born_info["current_branch"], "develop")
            self.assertEqual(born_info["origin_head"], "develop")
            self.assertEqual(born_info["default_branch"], "develop")
            self.assertRegex(born_info["last_commit"], r"^\d{4}-\d{2}-\d{2}$")

            unborn = os.path.join(tmp, "unborn")
            _init_git_repo(unborn, with_commit=False, branch="trunk")
            unborn_info = audit_env.detect_git_info(unborn)
            self.assertTrue(unborn_info["is_git"])
            self.assertFalse(unborn_info["has_commits"])
            self.assertEqual(unborn_info["current_branch"], "trunk")
            self.assertEqual(unborn_info["default_branch"], "trunk")
            self.assertEqual(unborn_info["last_commit"], "")

            detached = os.path.join(tmp, "detached")
            _init_git_repo(detached, with_commit=True, branch="main")
            subprocess.run(
                ["git", "-C", detached, "checkout", "--detach", "HEAD"],
                env=git_env,
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            detached_info = audit_env.detect_git_info(detached)
            self.assertTrue(detached_info["is_git"])
            self.assertTrue(detached_info["has_commits"])
            self.assertEqual(detached_info["current_branch"], "")
            self.assertEqual(detached_info["default_branch"], "")
            self.assertRegex(detached_info["last_commit"], r"^\d{4}-\d{2}-\d{2}$")

            plain = os.path.join(tmp, "plain")
            os.makedirs(plain)
            self.assertFalse(audit_env.detect_git_info(plain)["is_git"])

    def test_run_audit_parallel_order_and_repo_cache(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = os.path.join(tmp, "ws")
            anchor = os.path.join(ws, "workbench")
            _write_text(os.path.join(anchor, "AGENTS.md"), "# Workbench\n")
            _write_text(
                os.path.join(anchor, ".agents", "skills", "shared-sk", "SKILL.md"),
                "---\nname: shared-sk\ndescription: shared anchor skill\n---\n",
            )

            repo_names = ["alpha", "beta", "gamma", "delta"]
            for idx, rname in enumerate(repo_names):
                rpath = os.path.join(ws, rname)
                _init_git_repo(rpath, with_commit=(idx % 2 == 0), branch="main")
                _write_text(os.path.join(rpath, "AGENTS.md"), f"# {rname}\n")

            extra = os.path.join(tmp, "zeta-extra")
            _init_git_repo(extra, with_commit=True, branch="main")
            _write_text(os.path.join(extra, "AGENTS.md"), "# Extra\n")

            # Optional external symlink test when platform allows symlinks
            symlink_created = False
            try:
                os.symlink(
                    os.path.join(anchor, ".agents", "skills", "shared-sk"),
                    os.path.join(ws, "alpha", ".agents", "skills", "shared-sk"),
                    target_is_directory=True,
                )
                symlink_created = True
            except OSError:
                pass

            projects = os.path.join(tmp, "projects")
            gemini = os.path.join(tmp, ".gemini")
            os.makedirs(projects)
            os.makedirs(gemini)

            # Live projects sharing workbench + repos to exercise memoization
            p1_id = str(uuid.uuid4())
            p2_id = str(uuid.uuid4())
            p3_id = str(uuid.uuid4())
            _write_text(
                os.path.join(projects, f"{p1_id}.json"),
                json.dumps({
                    "id": p1_id,
                    "name": "P1",
                    "projectResources": {"resources": [
                        {"folderUri": stage_projects.path_to_file_uri(anchor)},
                        {"gitFolder": {
                            "folderUri": stage_projects.path_to_file_uri(os.path.join(ws, "alpha")),
                            "defaultBranch": "main",
                        }},
                    ]},
                }),
            )
            _write_text(
                os.path.join(projects, f"{p2_id}.json"),
                json.dumps({
                    "id": p2_id,
                    "name": "P2",
                    "projectResources": {"resources": [
                        {"folderUri": stage_projects.path_to_file_uri(anchor)},
                        {"gitFolder": {
                            "folderUri": stage_projects.path_to_file_uri(os.path.join(ws, "alpha")),
                            "defaultBranch": "main",
                        }},
                        {"gitFolder": {
                            "folderUri": stage_projects.path_to_file_uri(extra),
                            "defaultBranch": "main",
                        }},
                    ]},
                }),
            )
            _write_text(
                os.path.join(projects, f"{p3_id}.json"),
                json.dumps({
                    "id": p3_id,
                    "name": "P3 No Anchor First",
                    "projectResources": {"resources": [
                        {"gitFolder": {
                            "folderUri": stage_projects.path_to_file_uri(os.path.join(ws, "alpha")),
                            "defaultBranch": "main",
                        }},
                    ]},
                }),
            )

            with mock.patch.object(audit_env, "measure_repo", wraps=audit_env.measure_repo) as spy_measure:
                report = audit_env.run_audit(
                    ws,
                    projects,
                    anchor_name="workbench",
                    gemini_dir=gemini,
                    extra_dirs=[extra],
                )

            expected_order = ["alpha", "beta", "delta", "gamma", "workbench", "zeta-extra"]
            self.assertEqual([r["name"] for r in report["repos"]], expected_order)
            # Each unique repo + anchor measured only once across anchor, repos, and 3 live projects
            self.assertEqual(spy_measure.call_count, len(expected_order))

            lp_by_name = {lp["name"]: lp for lp in report["live_projects"]}
            self.assertTrue(lp_by_name["P1"]["has_anchor_first"])
            self.assertEqual(lp_by_name["P1"]["current_budget"], lp_by_name["P1"]["with_anchor_budget"])
            self.assertFalse(lp_by_name["P3 No Anchor First"]["has_anchor_first"])

            # Verify anchor_real cache key separation preserves external symlink exclusion
            shared_cache = {}
            alpha_dir = os.path.join(ws, "alpha")
            gf = report["global_floor"]
            b_with_anchor = audit_env.compute_project_budget(
                [alpha_dir], gf, anchor_path=anchor, repo_cache=shared_cache
            )
            b_no_anchor = audit_env.compute_project_budget(
                [alpha_dir], gf, anchor_path=None, repo_cache=shared_cache
            )
            self.assertEqual(
                b_with_anchor,
                audit_env.compute_project_budget([alpha_dir], gf, anchor_path=anchor, repo_cache=None),
            )
            self.assertEqual(
                b_no_anchor,
                audit_env.compute_project_budget([alpha_dir], gf, anchor_path=None, repo_cache=None),
            )
            if symlink_created:
                self.assertEqual(b_with_anchor["workspace_skills"], 0)
                self.assertEqual(b_no_anchor["workspace_skills"], 1)


class TestStageProjects(unittest.TestCase):
    def test_path_to_file_uri(self) -> None:
        self.assertEqual(stage_projects.path_to_file_uri("/home/demo/my repo"), "file:///home/demo/my%20repo" if os.name != "nt" else stage_projects.path_to_file_uri("/home/demo/my repo"))
        drive_uri = stage_projects.path_to_file_uri("C:\\Users\\Demo\\my repo")
        if os.name == "nt":
            self.assertEqual(drive_uri, "file:///c%3A/Users/Demo/my%20repo")
            self.assertEqual(stage_projects.path_to_file_uri("\\\\nas\\share\\folder"), "file://nas/share/folder")

    def test_stage_anchor_unborn_and_live_guard(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = os.path.join(tmp, "ws")
            anchor = os.path.join(ws, "workbench")
            git_repo = os.path.join(ws, "app")
            unborn_repo = os.path.join(ws, "unborn")
            standalone = os.path.join(ws, "isolated")
            _write_text(os.path.join(anchor, "AGENTS.md"), "# Workbench\n")
            _init_git_repo(git_repo, with_commit=True, branch="main")
            _init_git_repo(unborn_repo, with_commit=False, branch="main")
            os.makedirs(standalone)

            gemini = os.path.join(tmp, ".gemini")
            live_projects = os.path.join(gemini, "config", "projects")
            os.makedirs(live_projects)

            spec_path = os.path.join(tmp, "spec.json")
            proj1_id = str(uuid.uuid4())
            _write_text(
                spec_path,
                json.dumps(
                    {
                        "projects": [
                            {
                                "id": proj1_id,
                                "name": "App Stack",
                                "resources": ["app", "unborn"],
                                "settings": {"autoExecutionPolicy": "off"},
                            },
                            {
                                "name": "No Anchor",
                                "anchor": False,
                                "resources": ["isolated"],
                            },
                        ]
                    }
                ),
            )

            # Must refuse live projects dir
            with self.assertRaises(ValueError):
                stage_projects.stage_projects(spec_path, live_projects, ws, anchor_name="workbench", gemini_dir=gemini)

            out_dir = os.path.join(tmp, "staged")
            projects_out, manifest_path, entries = stage_projects.stage_projects(
                spec_path,
                out_dir,
                ws,
                anchor_name="workbench",
                gemini_dir=gemini,
            )
            self.assertTrue(os.path.isfile(manifest_path))
            self.assertEqual(len(entries), 2)

            with open(os.path.join(projects_out, f"{proj1_id}.json"), encoding="utf-8") as f:
                p1 = json.load(f)
            res = p1["projectResources"]["resources"]
            self.assertIn("folderUri", res[0])  # anchor #0
            self.assertEqual(res[1]["gitFolder"]["defaultBranch"], "main")
            self.assertIn("folderUri", res[2])  # unborn git repo falls back to folderUri
            self.assertEqual(p1["settings"], {"autoExecutionPolicy": "off"})

            no_anchor_entry = entries[1]
            self.assertEqual(len(no_anchor_entry["resources"]), 1)
            self.assertEqual(no_anchor_entry["resources"][0]["folder"], "isolated")

    def test_init_git_repo_isolated_from_global_hooks_and_gpgsign(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            hooks_dir = os.path.join(tmp, "global-hooks")
            os.makedirs(hooks_dir)
            hook_path = os.path.join(hooks_dir, "commit-msg")
            _write_text(hook_path, "#!/bin/sh\nexit 1\n")
            os.chmod(hook_path, 0o755)

            gitconfig_path = os.path.join(tmp, "global.gitconfig")
            hooks_posix = hooks_dir.replace("\\", "/")
            _write_text(
                gitconfig_path,
                f"[core]\n\thooksPath = {hooks_posix}\n"
                "[commit]\n\tgpgsign = true\n"
                "[gpg]\n\tprogram = nonexistent-gpg-for-test\n",
            )

            repo_dir = os.path.join(tmp, "isolated-repo")
            prev_global = os.environ.get("GIT_CONFIG_GLOBAL")
            os.environ["GIT_CONFIG_GLOBAL"] = gitconfig_path
            try:
                _init_git_repo(repo_dir, with_commit=True, branch="main")
            finally:
                if prev_global is None:
                    os.environ.pop("GIT_CONFIG_GLOBAL", None)
                else:
                    os.environ["GIT_CONFIG_GLOBAL"] = prev_global

            info = audit_env.detect_git_info(repo_dir)
            self.assertTrue(info["is_git"])
            self.assertTrue(info["has_commits"])
            self.assertEqual(info["default_branch"], "main")

    def test_verify_git_branch_exact_match_prefix_shadowing_and_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = os.path.join(tmp, "repo")
            _init_git_repo(repo, with_commit=True, branch="main")
            git_env = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
            # Prefixed local sub-branches must neither false-positive nor shadow origin/feat
            subprocess.run(["git", "-C", repo, "branch", "feat/sub"], env=git_env, check=True)
            subprocess.run(
                ["git", "-C", repo, "update-ref", "refs/remotes/origin/feat", "HEAD"],
                env=git_env,
                check=True,
            )
            subprocess.run(["git", "-C", repo, "branch", "onlyprefix/sub"], env=git_env, check=True)
            subprocess.run(["git", "-C", repo, "tag", "v1.0.0"], env=git_env, check=True)

            self.assertTrue(stage_projects.verify_git_branch(repo, "main"))
            self.assertTrue(stage_projects.verify_git_branch(repo, "feat"))
            self.assertFalse(stage_projects.verify_git_branch(repo, "onlyprefix"))
            self.assertTrue(stage_projects.verify_git_branch(repo, "v1.0.0"))
            self.assertFalse(stage_projects.verify_git_branch(repo, "nonexistent"))

    def test_stage_projects_memoizes_git_and_repo_measurements(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ws = os.path.join(tmp, "ws")
            anchor = os.path.join(ws, "workbench")
            app = os.path.join(ws, "app")
            _write_text(os.path.join(anchor, "AGENTS.md"), "# Anchor\n")
            _init_git_repo(app, with_commit=True, branch="main")
            _write_text(os.path.join(app, "AGENTS.md"), "# App\n")

            gemini = os.path.join(tmp, ".gemini")
            os.makedirs(gemini)
            spec_path = os.path.join(tmp, "spec.json")
            _write_text(
                spec_path,
                json.dumps({
                    "projects": [
                        {"name": "P1", "resources": ["app"]},
                        {"name": "P2", "resources": ["app"]},
                        {"name": "P3 No Anchor", "anchor": False, "resources": ["app"]},
                    ]
                }),
            )

            out_dir = os.path.join(tmp, "staged")
            with (
                mock.patch.object(audit_env, "detect_git_info", wraps=audit_env.detect_git_info) as spy_git,
                mock.patch.object(
                    stage_projects, "verify_git_branch", wraps=stage_projects.verify_git_branch
                ) as spy_br,
                mock.patch.object(audit_env, "measure_repo", wraps=audit_env.measure_repo) as spy_meas,
            ):
                _pout, _mpath, entries = stage_projects.stage_projects(
                    spec_path,
                    out_dir,
                    ws,
                    anchor_name="workbench",
                    gemini_dir=gemini,
                )

            self.assertEqual(len(entries), 3)
            self.assertEqual(spy_git.call_count, 1)
            self.assertEqual(spy_br.call_count, 1)
            # anchor once + (app, anchor) once + (app, None) once = 3
            self.assertEqual(spy_meas.call_count, 3)


class TestBackupRestore(unittest.TestCase):
    def test_dry_run_backup_and_non_destructive_restore(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pdir = os.path.join(tmp, "projects")
            broot = os.path.join(tmp, "backups")
            os.makedirs(pdir)

            _write_text(os.path.join(pdir, "default-cli-project.json"), json.dumps({"id": "default-cli-project", "name": "CLI Project"}))
            _write_text(os.path.join(pdir, "proj-a.json"), json.dumps({"id": "proj-a", "name": "Proj A v1"}))

            # Dry-run backup creates nothing
            with contextlib.redirect_stdout(io.StringIO()):
                backup_restore.cmd_backup(types.SimpleNamespace(projects_dir=pdir, backup_root=broot, label="snap", yes=False))
            self.assertFalse(os.path.exists(broot))

            # Execute backup
            with contextlib.redirect_stdout(io.StringIO()):
                backup_restore.cmd_backup(types.SimpleNamespace(projects_dir=pdir, backup_root=broot, label="snap", yes=True))
            snaps = os.listdir(broot)
            self.assertEqual(len(snaps), 1)
            snap_dir = os.path.join(broot, snaps[0])

            # Mutate live dir: edit proj-a, add extra proj-b
            _write_text(os.path.join(pdir, "proj-a.json"), json.dumps({"id": "proj-a", "name": "Proj A v2"}))
            _write_text(os.path.join(pdir, "proj-b.json"), json.dumps({"id": "proj-b", "name": "Proj B"}))

            # Refuse restore if default-cli-project.json is missing from backup
            bad_snap = os.path.join(broot, "missing-default")
            os.makedirs(bad_snap)
            _write_text(os.path.join(bad_snap, "proj-a.json"), json.dumps({"id": "proj-a"}))
            with self.assertRaises(ValueError):
                backup_restore.cmd_restore(types.SimpleNamespace(projects_dir=pdir, backup_root=broot, backup_dir=bad_snap, yes=True))

            # Dry-run restore leaves proj-b untouched
            with contextlib.redirect_stdout(io.StringIO()):
                backup_restore.cmd_restore(types.SimpleNamespace(projects_dir=pdir, backup_root=broot, backup_dir=snap_dir, yes=False))
            self.assertTrue(os.path.isfile(os.path.join(pdir, "proj-b.json")))

            # Execute restore: moves extra proj-b to pre-restore-* snapshot and restores proj-a v1
            with contextlib.redirect_stdout(io.StringIO()):
                backup_restore.cmd_restore(types.SimpleNamespace(projects_dir=pdir, backup_root=broot, backup_dir=snap_dir, yes=True))
            self.assertEqual(sorted(os.listdir(pdir)), ["default-cli-project.json", "proj-a.json"])
            with open(os.path.join(pdir, "proj-a.json"), encoding="utf-8") as f:
                self.assertEqual(json.load(f)["name"], "Proj A v1")

            pre_restores = [d for d in os.listdir(broot) if d.startswith("pre-restore-")]
            self.assertEqual(len(pre_restores), 1)
            self.assertTrue(os.path.isfile(os.path.join(broot, pre_restores[0], "proj-b.json")))


class TestCliSessions(unittest.TestCase):
    def test_resolve_prompt_and_dry_runs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pdir = os.path.join(tmp, "projects")
            target_id = str(uuid.uuid4())
            _write_text(os.path.join(pdir, "default-cli-project.json"), json.dumps({"id": "default-cli-project", "name": "CLI Project"}))
            _write_text(os.path.join(pdir, f"{target_id}.json"), json.dumps({"id": target_id, "name": "My App"}))

            self.assertEqual(cli_sessions.resolve_target_project("my app", pdir), (target_id, "My App"))
            self.assertEqual(cli_sessions.resolve_target_project(target_id, pdir), (target_id, "My App"))
            with self.assertRaises(ValueError):
                cli_sessions.resolve_target_project("default-cli-project", pdir)

            prompt = cli_sessions.build_migration_prompt("conv-123", "Title", "/tmp/transcript.jsonl")
            self.assertIn("conv-123", prompt)
            self.assertIn("read-only", prompt)
            self.assertNotIn("Slack", prompt)

            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                cli_sessions.cmd_migrate(
                    types.SimpleNamespace(
                        conversation_id="conv-123",
                        target_project="My App",
                        projects_dir=pdir,
                        title=None,
                        model="test-model-id",
                        no_preserve_pin=False,
                        pin=False,
                        archive_source=False,
                        allow_pinned=False,
                        yes=False,
                    )
                )
                cli_sessions.cmd_rename(types.SimpleNamespace(conversation_id="conv-123", title="New Title", yes=False))
                cli_sessions.cmd_archive(types.SimpleNamespace(conversation_ids=["conv-123"], allow_pinned=False, yes=False))
                cli_sessions.cmd_pin(types.SimpleNamespace(conversation_ids=["conv-123"], yes=False))
            out = buf.getvalue()
            self.assertIn("Dry run", out)
            self.assertIn("test-model-id", out)
            self.assertIn("New Title", out)

    def test_batch_archive_list_lookup_fallback_and_allow_pinned(self) -> None:
        calls = []

        def fake_rpc(method, payload, timeout=cli_sessions.DEFAULT_TIMEOUT):
            calls.append((method, payload))
            if method == "ListConversations":
                if not payload.get("pageToken"):
                    return {
                        "conversations": [
                            {"id": "c1", "annotations": {"pinned": False}},
                            {"id": "c2", "annotations": {"pinned": True}},
                        ],
                        "nextPageToken": "page-2",
                    }
                return {
                    "conversations": [
                        {"id": "c3", "annotations": {"pinned": False, "archived": True}},
                    ],
                    "nextPageToken": "",
                }
            if method == "GetConversation":
                cid = payload["conversationId"]
                return {"conversation": {"id": cid, "annotations": {"pinned": cid == "c-pinned"}}}
            if method == "UpdateConversation":
                cid = payload["conversationId"]
                return {"conversation": {"id": cid, "annotations": payload["annotations"]}}
            raise AssertionError(f"Unexpected method {method}")

        with mock.patch.object(cli_sessions, "call_conversation_service", side_effect=fake_rpc):
            # Batch archive (>2 IDs) paginates ListConversations once and only falls back for missing ID c4
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                cli_sessions.cmd_archive(
                    types.SimpleNamespace(
                        conversation_ids=["c1", "c2", "c3", "c4"],
                        allow_pinned=False,
                        yes=True,
                        timeout=30,
                    )
                )
            out = buf.getvalue()
            self.assertIn("Archived c1", out)
            self.assertIn("Skipping pinned conversation c2", out)
            self.assertIn("Archived c3", out)
            self.assertIn("Archived c4", out)
            list_calls = [p for m, p in calls if m == "ListConversations"]
            get_calls = [p for m, p in calls if m == "GetConversation"]
            upd_calls = [p for m, p in calls if m == "UpdateConversation"]
            self.assertEqual(len(list_calls), 2)
            self.assertTrue(all(p["includeArchived"] and p["pageSize"] == 100 for p in list_calls))
            self.assertEqual(get_calls, [{"conversationId": "c4"}])
            self.assertEqual([p["conversationId"] for p in upd_calls], ["c1", "c3", "c4"])

            # <=2 IDs keep direct GetConversation without ListConversations
            calls.clear()
            with contextlib.redirect_stdout(io.StringIO()):
                cli_sessions.cmd_archive(
                    types.SimpleNamespace(
                        conversation_ids=["c1", "c-pinned"],
                        allow_pinned=False,
                        yes=True,
                        timeout=30,
                    )
                )
            self.assertFalse(any(m == "ListConversations" for m, _ in calls))
            self.assertEqual([p["conversationId"] for m, p in calls if m == "GetConversation"], ["c1", "c-pinned"])
            self.assertEqual([p["conversationId"] for m, p in calls if m == "UpdateConversation"], ["c1"])

            # --allow-pinned skips both ListConversations and GetConversation
            calls.clear()
            with contextlib.redirect_stdout(io.StringIO()):
                cli_sessions.cmd_archive(
                    types.SimpleNamespace(
                        conversation_ids=["c1", "c2", "c3"],
                        allow_pinned=True,
                        yes=True,
                        timeout=30,
                    )
                )
            self.assertEqual([m for m, _ in calls], ["UpdateConversation"] * 3)

    def test_http_connection_pooling_proxy_bypass_loopback_and_retry_safety(self) -> None:
        conn_count = 0
        requests_seen = []
        drop_next_on_method = set()

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def setup(self):
                nonlocal conn_count
                conn_count += 1
                super().setup()

            def log_message(self, format, *args):  # noqa: A002
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                raw_req = self.rfile.read(length)
                method = self.path.rsplit("/", 1)[-1]
                requests_seen.append((method, json.loads(raw_req.decode("utf-8"))))

                if method in drop_next_on_method:
                    drop_next_on_method.remove(method)
                    self.close_connection = True
                    return

                if method == "TriggerHttpError":
                    body = b'{"error":"bad request"}'
                    self.send_response(400)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return

                resp_obj = {"ok": True, "method": method}
                if method == "CreateConversation":
                    resp_obj = {"conversation": {"id": "new-1"}}
                body = json.dumps(resp_obj).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        env_patch = {
            "ANTIGRAVITY_LS_ADDRESS": f"localhost:{port}",
            "ANTIGRAVITY_CSRF_TOKEN": "test-csrf",
            "HTTP_PROXY": "http://127.0.0.1:1",
            "HTTPS_PROXY": "http://127.0.0.1:1",
        }
        cli_sessions._close_http_connection()
        try:
            with (
                mock.patch.dict(os.environ, env_patch),
                mock.patch.object(cli_sessions.os, "name", "nt"),
            ):
                # Multiple idempotent calls reuse a single pooled TCP connection and bypass HTTP_PROXY
                r1 = cli_sessions.call_conversation_service("ListConversations", {"pageSize": 10})
                r2 = cli_sessions.call_conversation_service("GetConversation", {"conversationId": "a"})
                r3 = cli_sessions.call_conversation_service("UpdateConversation", {"conversationId": "a"})
                self.assertTrue(r1["ok"] and r2["ok"] and r3["ok"])
                self.assertEqual(conn_count, 1)
                self.assertEqual(cli_sessions._HTTP_STATE["key"], (f"127.0.0.1:{port}", cli_sessions.DEFAULT_TIMEOUT))

                # RemoteDisconnected retries once for idempotent UpdateConversation
                drop_next_on_method.add("UpdateConversation")
                r4 = cli_sessions.call_conversation_service("UpdateConversation", {"conversationId": "b"})
                self.assertTrue(r4["ok"])
                self.assertEqual(conn_count, 2)

                # CreateConversation must NEVER auto-retry on RemoteDisconnected
                drop_next_on_method.add("CreateConversation")
                before_reqs = len(requests_seen)
                with self.assertRaises(RuntimeError) as ctx:
                    cli_sessions.call_conversation_service("CreateConversation", {"projectId": "p1"})
                self.assertIn("Could not connect to", str(ctx.exception))
                self.assertEqual(len(requests_seen) - before_reqs, 1)

                # Non-2xx status raises clean RuntimeError
                with self.assertRaises(RuntimeError) as err_ctx:
                    cli_sessions.call_conversation_service("TriggerHttpError", {})
                self.assertIn("returned HTTP 400", str(err_ctx.exception))

                # Timeout raises clean timeout RuntimeError
                with mock.patch.object(http.client.HTTPConnection, "request", side_effect=TimeoutError("slow")):
                    with self.assertRaises(RuntimeError) as to_ctx:
                        cli_sessions.call_conversation_service("GetConversation", {"conversationId": "x"}, timeout=5)
                    self.assertIn("timed out after 5s", str(to_ctx.exception))
        finally:
            cli_sessions._close_http_connection()
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)


if __name__ == "__main__":
    unittest.main()
