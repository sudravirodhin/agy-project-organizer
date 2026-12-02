#!/usr/bin/env python3
"""Stage and validate grouped Antigravity project JSONs from a grouping spec."""

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.parse
import uuid

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

import audit_env  # noqa: E402


def path_to_file_uri(path):
    """Encode a local or UNC filesystem path into an Antigravity-compatible file:// URI."""
    abspath = os.path.abspath(os.path.expanduser(path))
    m_drive = re.match(r"^([A-Za-z]):(?:[\\/](.*))?$", abspath)
    if m_drive:
        drive = m_drive.group(1).lower()
        rest = (m_drive.group(2) or "").replace("\\", "/")
        encoded_rest = urllib.parse.quote(rest, safe="/-_.~")
        if encoded_rest:
            return f"file:///{drive}%3A/{encoded_rest}"
        return f"file:///{drive}%3A/"
    if abspath.startswith("\\\\") or abspath.startswith("//"):
        trimmed = abspath.lstrip("\\/").replace("\\", "/")
        parts = trimmed.split("/", 1)
        host = urllib.parse.quote(parts[0], safe="-_.~")
        rest = urllib.parse.quote(parts[1], safe="/-_.~") if len(parts) > 1 else ""
        return f"file://{host}/{rest}" if rest else f"file://{host}"
    return f"file://{urllib.parse.quote(abspath, safe='/-_.~')}"


def resolve_anchor_path(anchor_val, workspace_root):
    """Resolve and validate an anchor folder name or absolute path."""
    expanded = os.path.expanduser(str(anchor_val))
    candidate = expanded if os.path.isabs(expanded) else os.path.join(workspace_root, expanded)
    resolved = os.path.abspath(candidate)
    if not os.path.isdir(resolved):
        raise ValueError(f"Anchor directory does not exist: {resolved}")
    return resolved


def verify_git_branch(repo_path, branch):
    if not branch:
        return False
    if not any(ch in branch for ch in "*?["):
        local_ref = f"refs/heads/{branch}"
        remote_ref = f"refs/remotes/origin/{branch}"
        try:
            proc = subprocess.run(
                [
                    "git",
                    "-C",
                    repo_path,
                    "for-each-ref",
                    "--format=%(refname)",
                    "--",
                    local_ref,
                    remote_ref,
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
                encoding="utf-8",
                errors="replace",
            )
            if proc.returncode == 0:
                expected = {local_ref, remote_ref}
                if any(line in expected for line in proc.stdout.splitlines()):
                    return True
        except (subprocess.SubprocessError, OSError):
            return False
        fallback_refs = (branch,)
    else:
        fallback_refs = (branch, f"refs/heads/{branch}", f"refs/remotes/origin/{branch}")

    for ref in fallback_refs:
        try:
            rc = subprocess.run(
                ["git", "-C", repo_path, "rev-parse", "--verify", "--quiet", ref],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            ).returncode
            if rc == 0:
                return True
        except (subprocess.SubprocessError, OSError):
            return False
    return False


def normalize_resource(item, workspace_root, git_info_cache=None, branch_cache=None):
    if isinstance(item, str):
        folder = item
        kind = None
        branch = None
    elif isinstance(item, dict):
        folder = item.get("folder", "")
        kind = item.get("kind")
        branch = item.get("defaultBranch")
    else:
        raise ValueError(f"Unsupported resource entry: {item!r}")

    if not folder:
        raise ValueError(f"Resource entry missing 'folder': {item!r}")

    path = folder if os.path.isabs(folder) else os.path.join(workspace_root, folder)
    path = os.path.abspath(path)
    if not os.path.isdir(path):
        raise ValueError(f"Directory does not exist: {path}")

    rp = audit_env.norm_real(path)
    if git_info_cache is not None and rp in git_info_cache:
        ginfo = git_info_cache[rp]
    else:
        ginfo = audit_env.detect_git_info(path)
        if git_info_cache is not None:
            git_info_cache[rp] = ginfo

    if kind is None:
        kind = "gitFolder" if (ginfo["is_git"] and ginfo.get("has_commits", True)) else "folderUri"

    if kind == "folderUri":
        return {"folder": os.path.basename(path), "path": path, "kind": "folderUri", "defaultBranch": None}

    if kind == "gitFolder":
        if not ginfo["is_git"]:
            raise ValueError(f"gitFolder requested but .git missing in {path}")
        if not ginfo.get("has_commits", True):
            raise ValueError(
                f"gitFolder requested for {path}, but repository has no commits yet "
                "(use kind='folderUri' or make an initial commit)"
            )
        resolved_branch = branch or ginfo["default_branch"]
        if not resolved_branch:
            raise ValueError(f"Could not detect defaultBranch for {path}; specify it in spec")
        bkey = (rp, resolved_branch)
        if branch_cache is not None and bkey in branch_cache:
            branch_ok = branch_cache[bkey]
        else:
            branch_ok = verify_git_branch(path, resolved_branch)
            if branch_cache is not None:
                branch_cache[bkey] = branch_ok
        if not branch_ok:
            raise ValueError(f"Branch '{resolved_branch}' not found in {path}")
        return {
            "folder": os.path.basename(path),
            "path": path,
            "kind": "gitFolder",
            "defaultBranch": resolved_branch,
        }

    raise ValueError(f"Unknown resource kind '{kind}' for {folder}")


def stage_projects(spec_path, out_dir, workspace_root, anchor_name=None, gemini_dir="~/.gemini"):
    workspace_root = os.path.abspath(os.path.expanduser(workspace_root))
    out_dir = os.path.abspath(os.path.expanduser(out_dir))
    gemini_dir = os.path.abspath(os.path.expanduser(gemini_dir))
    projects_out = os.path.join(out_dir, "projects")

    live_config_dir = audit_env.norm_real(os.path.join(gemini_dir, "config"))
    live_projects_dir = audit_env.norm_real(os.path.join(gemini_dir, "config", "projects"))
    if (
        audit_env.norm_real(out_dir) in (live_config_dir, live_projects_dir)
        or audit_env.norm_real(projects_out) == live_projects_dir
    ):
        raise ValueError(f"Refusing to stage directly into live config directory: {out_dir}")

    with open(spec_path, encoding="utf-8") as f:
        spec = json.load(f)

    projects_spec = spec.get("projects")
    if not isinstance(projects_spec, list) or not projects_spec:
        raise ValueError("Spec must contain a non-empty 'projects' list.")

    anchor_path = resolve_anchor_path(anchor_name, workspace_root) if anchor_name else None

    os.makedirs(projects_out, exist_ok=True)
    for fn in os.listdir(projects_out):
        if fn.endswith(".json"):
            os.remove(os.path.join(projects_out, fn))

    global_floor = audit_env.measure_global_floor(gemini_dir)
    seen_ids = set()
    manifest_entries = []
    git_info_cache = {}
    branch_cache = {}
    repo_cache = {}

    for proj in projects_spec:
        name = (proj.get("name") or "").strip()
        if not name:
            raise ValueError(f"Project missing non-empty 'name': {proj!r}")

        raw_id = proj.get("id")
        if raw_id:
            try:
                proj_id = str(uuid.UUID(str(raw_id), version=4))
            except ValueError as exc:
                raise ValueError(f"Invalid UUIDv4 '{raw_id}' for project '{name}': {exc}") from exc
        else:
            proj_id = str(uuid.uuid4())
            while proj_id in seen_ids:
                proj_id = str(uuid.uuid4())

        if proj_id in seen_ids:
            raise ValueError(f"Duplicate project UUID '{proj_id}'")
        seen_ids.add(proj_id)

        raw_resources = proj.get("resources") or []
        norm_resources = [
            normalize_resource(
                r,
                workspace_root,
                git_info_cache=git_info_cache,
                branch_cache=branch_cache,
            )
            for r in raw_resources
        ]

        if "anchor" in proj:
            proj_anchor_val = proj["anchor"]
            if proj_anchor_val in (False, None, ""):
                proj_anchor_path = None
            else:
                proj_anchor_path = resolve_anchor_path(proj_anchor_val, workspace_root)
        else:
            proj_anchor_path = anchor_path

        if proj_anchor_path:
            anchor_real = audit_env.norm_real(proj_anchor_path)
            if not norm_resources or audit_env.norm_real(norm_resources[0]["path"]) != anchor_real:
                norm_resources = [
                    r for r in norm_resources if audit_env.norm_real(r["path"]) != anchor_real
                ]
                norm_resources.insert(0, {
                    "folder": os.path.basename(proj_anchor_path),
                    "path": proj_anchor_path,
                    "kind": "folderUri",
                    "defaultBranch": None,
                })

        if not norm_resources:
            raise ValueError(f"Project '{name}' has no resources")

        json_resources = []
        manifest_resources = []
        for nr in norm_resources:
            uri = path_to_file_uri(nr["path"])
            if nr["kind"] == "folderUri":
                json_resources.append({"folderUri": uri})
            else:
                json_resources.append({
                    "gitFolder": {
                        "folderUri": uri,
                        "defaultBranch": nr["defaultBranch"],
                    }
                })
            manifest_resources.append({
                "folder": nr["folder"],
                "kind": nr["kind"],
                "uri": uri,
                "defaultBranch": nr["defaultBranch"],
            })

        payload = {
            "id": proj_id,
            "name": name,
            "projectResources": {"resources": json_resources},
        }
        if "settings" in proj and proj["settings"] is not None:
            if not isinstance(proj["settings"], dict):
                raise ValueError(f"Project '{name}' has non-object 'settings'")
            payload["settings"] = proj["settings"]
        if "isWorkspaceOnly" in proj and proj["isWorkspaceOnly"] is not None:
            if not isinstance(proj["isWorkspaceOnly"], bool):
                raise ValueError(f"Project '{name}' has non-boolean 'isWorkspaceOnly'")
            payload["isWorkspaceOnly"] = proj["isWorkspaceOnly"]

        out_file = os.path.join(projects_out, f"{proj_id}.json")
        with open(out_file, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=2)
            f.write("\n")

        # Validate generated file back from disk
        with open(out_file, encoding="utf-8") as f:
            loaded = json.load(f)
        assert loaded.get("id") == proj_id
        if "settings" in proj and proj["settings"] is not None:
            assert loaded.get("settings") == proj["settings"]
        else:
            assert "settings" not in loaded

        budget = audit_env.compute_project_budget(
            [nr["path"] for nr in norm_resources],
            global_floor,
            anchor_path=proj_anchor_path,
            repo_cache=repo_cache,
        )
        manifest_entries.append({
            "name": name,
            "id": proj_id,
            "file": f"projects/{proj_id}.json",
            "resources": manifest_resources,
            "budget": budget,
        })

    manifest_path = os.path.join(out_dir, "manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump({"projects": manifest_entries}, f, indent=2)
        f.write("\n")

    return projects_out, manifest_path, manifest_entries


def main():
    audit_env.configure_stdio()
    parser = argparse.ArgumentParser(description="Stage and validate Antigravity project JSON files.")
    parser.add_argument("--spec", required=True, help="Path to grouping spec JSON file")
    parser.add_argument("--out", required=True, help="Staging output directory")
    parser.add_argument("--workspace-root", default="~/environment", help="Workspace root directory")
    parser.add_argument("--anchor", default=None, help="Optional Anchor Folder to prepend as resource #0")
    args = parser.parse_args()

    try:
        projects_out, manifest_path, entries = stage_projects(
            args.spec, args.out, args.workspace_root, anchor_name=args.anchor
        )
    except (OSError, ValueError, AssertionError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        sys.exit(1)

    print(f"Staged {len(entries)} project JSON(s) into: {projects_out}")
    print(f"Manifest written to: {manifest_path}\n")
    for e in entries:
        b = e["budget"]
        flag = " [TIGHT/OVER]" if b["rules_tokens_35"] > 17000 else ""
        print(
            f"  {e['name']:28s} | {e['id']} | dirs={len(e['resources']):2d} | "
            f"rules={b['rules_tokens_4']:,}–{b['rules_tokens_35']:,} tok ({b['rules_pct_35']}%) | "
            f"cust={b['cust_pct_35']}%{flag}"
        )
        for note in b["truncations"] + b["warnings"]:
            print(f"    note: {note}")

    backup_script = os.path.join(SCRIPT_DIR, "backup_restore.py")
    print("\nNext commands (review before running):")
    if os.name == "nt":
        print("  # Recommended (PowerShell): verified backup + copy staged configs")
        print(
            f'  python "{backup_script}" backup --label pre-reorg --yes; '
            f'Copy-Item "{projects_out}\\*.json" "$HOME\\.gemini\\config\\projects\\"'
        )
        print("\n  # Reload Remote Control safely (headless Session-0 S4U task; never run 'agy remote-control stop' directly inside an agent shell):")
        print("  agy-rc-restart --no-update --delay 5   # or from a separate terminal: agy remote-control stop; agy remote-control start")
        print("\n  # Rollback if needed (restores exact backup without removing files):")
        print(f'  python "{backup_script}" list-backups')
        print(f'  python "{backup_script}" restore "$HOME\\.gemini\\config\\projects-backup\\<backup-folder>" --yes')
    else:
        print("  # Recommended: verified backup + copy staged configs")
        print(f"  python3 {backup_script} backup --label pre-reorg --yes && \\")
        print(f"    cp {projects_out}/*.json ~/.gemini/config/projects/")
        print("\n  # Pure-shell single-timestamp alternative:")
        print(
            "  TS=$(date +%Y%m%d-%H%M%S) && mkdir -p ~/.gemini/config/projects-backup/$TS && "
            f"cp -a ~/.gemini/config/projects/*.json ~/.gemini/config/projects-backup/$TS/ && "
            f"cp {projects_out}/*.json ~/.gemini/config/projects/"
        )
        print("\n  # Reload Remote Control (use agy-rc-restart --no-update --delay 5 if installed):")
        print("  agy remote-control stop && agy remote-control start")
        print("\n  # Rollback if needed (restores exact backup without removing files):")
        print(f"  python3 {backup_script} list-backups")
        print(f"  python3 {backup_script} restore ~/.gemini/config/projects-backup/<backup-folder> --yes")


if __name__ == "__main__":
    main()
