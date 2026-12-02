#!/usr/bin/env python3
"""Audit Antigravity projects, workspace repos, and rules/customization token budgets."""

import argparse
import concurrent.futures
import json
import os
import re
import subprocess
import sys
import urllib.parse

PER_FILE_RULE_CAP = 24000
RULES_TOKEN_BUDGET = 20000
CUSTOMIZATION_TOKEN_BUDGET = 20000
SKIP_WALK_DIRS = {
    ".git",
    "node_modules",
    "vendor",
    ".terraform",
    "dist",
    "build",
    ".next",
    "coverage",
    "__pycache__",
    ".venv",
    "venv",
}


def configure_stdio():
    """Ensure stdout and stderr handle UTF-8 cleanly on Windows consoles."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except AttributeError:
            pass


def norm_real(path):
    """Return case-normalized real path for cross-platform deduplication."""
    return os.path.normcase(os.path.realpath(path))


def file_uri_to_path(uri):
    """Convert file:// URIs (POSIX, Windows drive, file://X:/..., and UNC) to local paths."""
    if not uri:
        return ""
    parsed = urllib.parse.urlparse(uri)
    if parsed.scheme != "file":
        return uri
    netloc = urllib.parse.unquote(parsed.netloc)
    path = urllib.parse.unquote(parsed.path)
    if re.match(r"^[A-Za-z]:$", netloc):
        return os.path.normpath(netloc + path)
    if netloc and netloc.lower() != "localhost":
        if os.name == "nt":
            return os.path.normpath(f"\\\\{netloc}{path}")
        return os.path.normpath(f"//{netloc}{path}")
    if re.match(r"^/[A-Za-z]:(/|$)", path):
        return os.path.normpath(path[1:])
    return os.path.normpath(path) if os.name == "nt" else path


def parse_skill_index_bytes(skill_md_path):
    """Return (skill_name, prompt_index_bytes) for a SKILL.md file."""
    fallback_name = os.path.basename(os.path.dirname(skill_md_path))
    try:
        with open(skill_md_path, encoding="utf-8", errors="replace") as f:
            txt = f.read()
    except OSError:
        return fallback_name, 0

    name = fallback_name
    desc = ""
    m = re.match(r"^---\s*\n(.*?)\n---", txt, re.DOTALL)
    if m:
        fm = m.group(1)
        m_name = re.search(r"^name:\s*(.+)$", fm, re.MULTILINE)
        if m_name:
            name = m_name.group(1).strip().strip('"').strip("'")
        m_desc = re.search(r"^description:\s*(.*)$", fm, re.MULTILINE)
        if m_desc:
            val = m_desc.group(1).strip()
            if val in (">-", ">", "|-", "|"):
                rest = fm[m_desc.end():].splitlines()
                lines = []
                for line in rest[1:]:
                    if line.startswith((" ", "\t")) or line == "":
                        lines.append(line.strip())
                    else:
                        break
                desc = " ".join(x for x in lines if x)
            else:
                desc = val.strip('"').strip("'")

    injected = f"- {name} ({skill_md_path}): {desc}\n"
    return name, len(injected.encode("utf-8"))


def _git_run(repo_path, args):
    try:
        proc = subprocess.run(
            ["git", "-C", repo_path] + args,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        return proc.returncode, proc.stdout.strip()
    except (subprocess.SubprocessError, OSError):
        return 1, ""


def _git_out(repo_path, args):
    rc, out = _git_run(repo_path, args)
    return out if rc == 0 else ""


def detect_git_info(repo_path):
    """Return git metadata and inferred default branch for a directory."""
    is_git = os.path.exists(os.path.join(repo_path, ".git"))
    if not is_git:
        return {
            "is_git": False,
            "has_commits": False,
            "origin_head": "",
            "current_branch": "",
            "default_branch": "",
            "last_commit": "",
        }

    log_rc, last_commit = _git_run(repo_path, ["log", "-1", "--format=%cs"])
    has_commits = log_rc == 0
    if not has_commits:
        last_commit = ""

    origin_head = _git_out(repo_path, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
    if origin_head.startswith("origin/"):
        origin_head = origin_head[len("origin/"):]
    cur_branch = _git_out(repo_path, ["symbolic-ref", "--short", "HEAD"])
    if cur_branch == "HEAD":
        cur_branch = ""
    default_branch = origin_head or cur_branch
    return {
        "is_git": True,
        "has_commits": has_commits,
        "origin_head": origin_head,
        "current_branch": cur_branch,
        "default_branch": default_branch,
        "last_commit": last_commit,
    }


def measure_repo(repo_path, anchor_real=None):
    """Measure root rules, truncation risk, symlinks, skills, and subagent definitions."""
    raw_rules = 0
    eff_rules = 0
    truncated_files = []
    for fname in ("AGENTS.md", "GEMINI.md"):
        fpath = os.path.join(repo_path, fname)
        if os.path.isfile(fpath):
            sz = os.path.getsize(fpath)
            raw_rules += sz
            eff_rules += min(sz, PER_FILE_RULE_CAP)
            if sz > PER_FILE_RULE_CAP:
                truncated_files.append((fname, sz))

    claude_only = (
        raw_rules == 0
        and os.path.isfile(os.path.join(repo_path, "CLAUDE.md"))
    )

    ag_dir = os.path.join(repo_path, ".agents")
    broken_agents_symlink = os.path.islink(ag_dir) and not os.path.exists(ag_dir)
    external_skill_symlinks = []
    skills = []
    agents_defs = []
    sub_rules_bytes = 0

    real_repo = norm_real(repo_path)
    if os.path.isdir(ag_dir):
        sub_ag = os.path.join(ag_dir, "AGENTS.md")
        if os.path.isfile(sub_ag):
            sub_rules_bytes += min(os.path.getsize(sub_ag), PER_FILE_RULE_CAP)
        rules_sub = os.path.join(ag_dir, "rules")
        if os.path.isdir(rules_sub):
            for fn in sorted(os.listdir(rules_sub)):
                fp = os.path.join(rules_sub, fn)
                if os.path.isfile(fp) and fn.endswith(".md"):
                    sub_rules_bytes += min(os.path.getsize(fp), PER_FILE_RULE_CAP)

        sdir = os.path.join(ag_dir, "skills")
        if os.path.isdir(sdir):
            for entry in sorted(os.listdir(sdir)):
                ep = os.path.join(sdir, entry)
                sp = os.path.join(ep, "SKILL.md")
                if not os.path.isfile(sp):
                    continue
                real_sp = norm_real(sp)
                if not real_sp.startswith(real_repo + os.sep):
                    external_skill_symlinks.append(entry)
                    if anchor_real and real_sp.startswith(anchor_real + os.sep):
                        continue
                sname, idx_b = parse_skill_index_bytes(sp)
                skills.append({"name": sname, "index_bytes": idx_b})

        adir = os.path.join(ag_dir, "agents")
        if os.path.isdir(adir):
            for entry in sorted(os.listdir(adir)):
                ep = os.path.join(adir, entry)
                aj = os.path.join(ep, "agent.json")
                if os.path.isfile(aj):
                    try:
                        with open(aj, encoding="utf-8", errors="replace") as f:
                            jd = json.load(f)
                        aname = jd.get("name", entry)
                        desc = jd.get("description", "")
                        idx_b = len(f"- {aname}: {desc}\n".encode("utf-8"))
                    except (OSError, ValueError):
                        aname, idx_b = entry, 200
                    agents_defs.append({"name": aname, "index_bytes": idx_b})
                elif os.path.isfile(ep) and entry.endswith(".md"):
                    aname = os.path.splitext(entry)[0]
                    agents_defs.append({"name": aname, "index_bytes": min(os.path.getsize(ep), 600)})

    return {
        "raw_rules_bytes": raw_rules,
        "eff_rules_bytes": eff_rules,
        "sub_rules_bytes": sub_rules_bytes,
        "truncated_files": truncated_files,
        "claude_only": claude_only,
        "broken_agents_symlink": broken_agents_symlink,
        "external_skill_symlinks": external_skill_symlinks,
        "skills": skills,
        "agents": agents_defs,
    }


def measure_global_floor(gemini_dir):
    """Measure global ~/.gemini rules, plugin rules, skills, builtin skills, and settings.json."""
    rule_candidates = [
        os.path.join(gemini_dir, "AGENTS.md"),
        os.path.join(gemini_dir, "GEMINI.md"),
    ]
    global_rules_dir = os.path.join(gemini_dir, "config", "rules")
    if os.path.isdir(global_rules_dir):
        for fn in sorted(os.listdir(global_rules_dir)):
            if fn.endswith(".md"):
                rule_candidates.append(os.path.join(global_rules_dir, fn))

    plugins_dir = os.path.join(gemini_dir, "config", "plugins")
    if os.path.isdir(plugins_dir):
        for plugin_name in sorted(os.listdir(plugins_dir)):
            pr_dir = os.path.join(plugins_dir, plugin_name, "rules")
            if os.path.isdir(pr_dir):
                for fn in sorted(os.listdir(pr_dir)):
                    if fn.endswith(".md"):
                        rule_candidates.append(os.path.join(pr_dir, fn))

    g_rules_bytes = 0
    global_rule_files = []
    seen_rules = set()
    for rpath in rule_candidates:
        if os.path.isfile(rpath):
            nr = norm_real(rpath)
            if nr in seen_rules:
                continue
            seen_rules.add(nr)
            g_rules_bytes += min(os.path.getsize(rpath), PER_FILE_RULE_CAP)
            global_rule_files.append(os.path.relpath(rpath, gemini_dir))

    g_skills = []
    g_sdir = os.path.join(gemini_dir, "config", "skills")
    if os.path.isdir(g_sdir):
        for entry in sorted(os.listdir(g_sdir)):
            sp = os.path.join(g_sdir, entry, "SKILL.md")
            if os.path.isfile(sp):
                sname, idx_b = parse_skill_index_bytes(sp)
                g_skills.append({"name": sname, "index_bytes": idx_b})

    b_skills = []
    b_sdir = os.path.join(gemini_dir, "antigravity-cli", "builtin", "skills")
    if os.path.isdir(b_sdir):
        for entry in sorted(os.listdir(b_sdir)):
            sp = os.path.join(b_sdir, entry, "SKILL.md")
            if os.path.isfile(sp):
                sname, idx_b = parse_skill_index_bytes(sp)
                b_skills.append({"name": sname, "index_bytes": idx_b})

    settings_path = os.path.join(gemini_dir, "settings.json")
    settings_has_agents_md = None
    if os.path.isfile(settings_path):
        try:
            with open(settings_path, encoding="utf-8", errors="replace") as f:
                sdata = json.load(f)
            fnames = sdata.get("context", {}).get("fileName", [])
            settings_has_agents_md = "AGENTS.md" in fnames if isinstance(fnames, list) else False
        except (OSError, ValueError):
            settings_has_agents_md = False

    cust_bytes = sum(s["index_bytes"] for s in g_skills) + sum(s["index_bytes"] for s in b_skills)
    return {
        "global_rules_bytes": g_rules_bytes,
        "global_rule_files": global_rule_files,
        "global_skills_count": len(g_skills),
        "builtin_skills_count": len(b_skills),
        "global_cust_bytes": cust_bytes,
        "settings_has_agents_md": settings_has_agents_md,
    }


def compute_project_budget(folder_paths, global_floor, anchor_path=None, repo_cache=None):
    """Compute nominal (4 B/tok) and conservative (3.5 B/tok) rule & customization budgets."""
    anchor_real = norm_real(anchor_path) if anchor_path else None
    seen_real = set()
    sub_eff_bytes = 0
    sub_raw_bytes = 0
    sk_count = 0
    sk_bytes = 0
    ag_count = 0
    ag_bytes = 0
    truncations = []
    warnings = []

    for fp in folder_paths:
        rp = norm_real(fp)
        if rp in seen_real or not os.path.isdir(fp):
            continue
        seen_real.add(rp)
        effective_anchor = anchor_real if rp != anchor_real else None
        if repo_cache is not None:
            cache_key = (rp, effective_anchor)
            stats = repo_cache.get(cache_key)
            if stats is None:
                stats = measure_repo(fp, anchor_real=effective_anchor)
                repo_cache[cache_key] = stats
        else:
            stats = measure_repo(fp, anchor_real=effective_anchor)
        sub_raw_bytes += stats["raw_rules_bytes"]
        sub_eff_bytes += stats["eff_rules_bytes"]
        sk_count += len(stats["skills"])
        sk_bytes += sum(s["index_bytes"] for s in stats["skills"])
        ag_count += len(stats["agents"])
        ag_bytes += sum(a["index_bytes"] for a in stats["agents"])
        for fn, sz in stats["truncated_files"]:
            truncations.append(f"{os.path.basename(fp)}/{fn} ({sz:,} B)")
        if stats["claude_only"]:
            warnings.append(f"{os.path.basename(fp)}: CLAUDE.md only (no AGENTS.md)")
        if stats["broken_agents_symlink"]:
            warnings.append(f"{os.path.basename(fp)}: broken .agents symlink")

    tot_rules_bytes = global_floor["global_rules_bytes"] + sub_eff_bytes
    tot_cust_bytes = global_floor["global_cust_bytes"] + sk_bytes + ag_bytes

    rules_tok_4 = tot_rules_bytes / 4.0
    rules_tok_35 = tot_rules_bytes / 3.5
    cust_tok_35 = tot_cust_bytes / 3.5

    return {
        "sub_raw_bytes": sub_raw_bytes,
        "sub_eff_bytes": sub_eff_bytes,
        "total_rules_bytes": tot_rules_bytes,
        "rules_tokens_4": round(rules_tok_4),
        "rules_tokens_35": round(rules_tok_35),
        "rules_pct_35": round(rules_tok_35 / RULES_TOKEN_BUDGET * 100.0, 1),
        "workspace_skills": sk_count,
        "workspace_agents": ag_count,
        "total_cust_bytes": tot_cust_bytes,
        "cust_tokens_35": round(cust_tok_35),
        "cust_pct_35": round(cust_tok_35 / CUSTOMIZATION_TOKEN_BUDGET * 100.0, 1),
        "truncations": truncations,
        "warnings": warnings,
    }


def parse_resource_paths(project_obj):
    """Extract local paths from a project's projectResources.resources list."""
    paths = []
    for res in project_obj.get("projectResources", {}).get("resources", []):
        uri = res.get("folderUri") or res.get("gitFolder", {}).get("folderUri", "")
        if uri:
            paths.append(file_uri_to_path(uri))
    return paths


def _collect_repo_entry(repo_path, anchor_real=None, precomputed_stats=None):
    is_link = os.path.islink(repo_path)
    git_info = (
        detect_git_info(repo_path)
        if not is_link
        else {
            "is_git": False,
            "has_commits": False,
            "origin_head": "",
            "current_branch": "",
            "default_branch": "",
            "last_commit": "",
        }
    )
    if precomputed_stats is not None:
        rep_stats = precomputed_stats
    else:
        rep_stats = measure_repo(
            repo_path,
            anchor_real=anchor_real if norm_real(repo_path) != anchor_real else None,
        )
    return {
        "name": os.path.basename(repo_path),
        "path": repo_path,
        "is_symlink": is_link,
        "symlink_target": os.readlink(repo_path) if is_link else None,
        "git": git_info,
        "stats": rep_stats,
    }


def run_audit(workspace_root, projects_dir, anchor_name=None, gemini_dir=None, excludes=None, extra_dirs=None):
    workspace_root = os.path.abspath(os.path.expanduser(workspace_root))
    projects_dir = os.path.abspath(os.path.expanduser(projects_dir))
    gemini_dir = os.path.abspath(os.path.expanduser(gemini_dir or "~/.gemini"))
    exclude_set = {os.path.normcase(x.strip()) for x in (excludes or []) if x and x.strip()}

    global_floor = measure_global_floor(gemini_dir)
    anchor_path = None
    anchor_stats = None
    if anchor_name:
        cand = os.path.join(workspace_root, anchor_name) if not os.path.isabs(anchor_name) else anchor_name
        if os.path.isdir(cand):
            anchor_path = os.path.abspath(cand)
            anchor_stats = measure_repo(anchor_path)
        else:
            print(f"Warning: anchor folder not found: {cand}", file=sys.stderr)

    anchor_real = norm_real(anchor_path) if anchor_path else None
    anchor_path_norm = os.path.normcase(anchor_path) if anchor_path else None

    # Audit workspace directories and optional extra directories
    candidate_repos = []
    seen_repo_paths = set()
    if os.path.isdir(workspace_root):
        for name in sorted(os.listdir(workspace_root)):
            if name.startswith(".") or os.path.normcase(name) in exclude_set:
                continue
            p = os.path.join(workspace_root, name)
            if not os.path.isdir(p):
                continue
            rp = norm_real(p)
            if rp in seen_repo_paths:
                continue
            seen_repo_paths.add(rp)
            candidate_repos.append((p, rp))

    for extra in extra_dirs or []:
        if not extra or not extra.strip():
            continue
        ep = os.path.abspath(os.path.expanduser(extra.strip()))
        if not os.path.isdir(ep):
            print(f"Warning: extra directory not found: {ep}", file=sys.stderr)
            continue
        rp = norm_real(ep)
        if rp in seen_repo_paths:
            continue
        seen_repo_paths.add(rp)
        candidate_repos.append((ep, rp))

    def _collect_item(item):
        p, _rp = item
        precomputed = (
            anchor_stats
            if (anchor_stats is not None and os.path.normcase(os.path.abspath(p)) == anchor_path_norm)
            else None
        )
        return _collect_repo_entry(p, anchor_real=anchor_real, precomputed_stats=precomputed)

    if len(candidate_repos) > 1:
        max_workers = min(8, len(candidate_repos), max(2, os.cpu_count() or 4))
        with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as executor:
            repos = list(executor.map(_collect_item, candidate_repos))
    else:
        repos = [_collect_item(item) for item in candidate_repos]

    repo_cache = {}
    for (_p, rp), repo in zip(candidate_repos, repos):
        eff_anchor = anchor_real if rp != anchor_real else None
        repo_cache[(rp, eff_anchor)] = repo["stats"]
    if anchor_real and anchor_stats is not None:
        repo_cache[(anchor_real, None)] = anchor_stats

    # Audit live projects
    live_projects = []
    if os.path.isdir(projects_dir):
        for fn in sorted(os.listdir(projects_dir)):
            if not fn.endswith(".json"):
                continue
            fp = os.path.join(projects_dir, fn)
            try:
                with open(fp, encoding="utf-8", errors="replace") as f:
                    obj = json.load(f)
            except (OSError, ValueError) as exc:
                live_projects.append({"file": fn, "error": str(exc)})
                continue

            if fn == "default-cli-project.json":
                live_projects.append({
                    "file": fn,
                    "id": obj.get("id", ""),
                    "name": obj.get("name", ""),
                    "is_default_cli": True,
                    "paths": [],
                    "missing_paths": [],
                })
                continue

            paths = parse_resource_paths(obj)
            missing = []
            existing = []
            for p in paths:
                if os.path.isabs(p) and os.path.isdir(p):
                    existing.append(p)
                else:
                    missing.append(p)

            existing_reals = [norm_real(p) for p in existing]
            has_anchor_first = bool(anchor_real and existing_reals and existing_reals[0] == anchor_real)
            current_budget = compute_project_budget(
                existing,
                global_floor,
                anchor_path=anchor_path,
                repo_cache=repo_cache,
            )
            with_anchor_budget = None
            if anchor_path:
                if has_anchor_first and os.path.basename(existing[0]) == os.path.basename(anchor_path):
                    with_anchor_budget = current_budget
                else:
                    anchored_list = [anchor_path] + [
                        p for p, rp in zip(existing, existing_reals) if rp != anchor_real
                    ]
                    with_anchor_budget = compute_project_budget(
                        anchored_list,
                        global_floor,
                        anchor_path=anchor_path,
                        repo_cache=repo_cache,
                    )

            live_projects.append({
                "file": fn,
                "id": obj.get("id", ""),
                "name": obj.get("name", ""),
                "is_default_cli": False,
                "paths": paths,
                "missing_paths": missing,
                "has_anchor_first": has_anchor_first,
                "current_budget": current_budget,
                "with_anchor_budget": with_anchor_budget,
            })

    return {
        "workspace_root": workspace_root,
        "projects_dir": projects_dir,
        "anchor_path": anchor_path,
        "anchor_stats": anchor_stats,
        "global_floor": global_floor,
        "live_projects": live_projects,
        "repos": repos,
    }


def print_report(report):
    gf = report["global_floor"]
    print("=== GLOBAL BASELINE ===")
    rule_files = gf.get("global_rule_files", [])
    print(
        f"Global rules (AGENTS/GEMINI/plugin rules, files={len(rule_files)}): "
        f"{gf['global_rules_bytes']:,} B "
        f"(~{round(gf['global_rules_bytes']/4):,}–{round(gf['global_rules_bytes']/3.5):,} tok)"
    )
    print(
        f"Global + Builtin Skills: {gf['global_skills_count']} global + "
        f"{gf['builtin_skills_count']} builtin = {gf['global_cust_bytes']:,} B prompt index"
    )
    print(f"~/.gemini/settings.json includes AGENTS.md: {gf['settings_has_agents_md']}")

    if report["anchor_path"] and report["anchor_stats"]:
        ast = report["anchor_stats"]
        floor_b = gf["global_rules_bytes"] + ast["eff_rules_bytes"]
        print(
            f"\n=== ANCHOR FLOOR ({os.path.basename(report['anchor_path'])}) ===\n"
            f"Anchor AGENTS.md: {ast['raw_rules_bytes']:,} B (eff {ast['eff_rules_bytes']:,} B), "
            f"skills: {len(ast['skills'])}\n"
            f"Fixed Rules Floor (Global + Anchor): {floor_b:,} B "
            f"(~{round(floor_b/4):,}–{round(floor_b/3.5):,} tok, "
            f"{round(floor_b/3.5/RULES_TOKEN_BUDGET*100, 1)}% of 20k @ 3.5 B/tok)"
        )

    print(f"\n=== LIVE PROJECTS ({report['projects_dir']}) ===")
    for lp in report["live_projects"]:
        if "error" in lp:
            print(f"  {lp['file']}: INVALID JSON ({lp['error']})")
            continue
        if lp["is_default_cli"]:
            print(f"  {lp['file']} | {lp['name']} (fallback CLI project — keep intact)")
            continue
        cb = lp["current_budget"]
        stale_flag = f" | STALE/MISSING={len(lp['missing_paths'])}" if lp["missing_paths"] else ""
        anchor_note = ""
        if report["anchor_path"]:
            wb = lp["with_anchor_budget"]
            flag = " [OVER/TIGHT]" if wb["rules_tokens_35"] > 17000 else ""
            anchor_note = (
                f" | w/Anchor: {wb['rules_tokens_4']:,}–{wb['rules_tokens_35']:,} tok "
                f"({wb['rules_pct_35']}%){flag}"
                + ("" if lp["has_anchor_first"] else " [anchor not #0]")
            )
        print(
            f"  {lp['name']:28s} ({lp['file']}) | dirs={len(lp['paths']):2d} | "
            f"rules={cb['rules_tokens_4']:,}–{cb['rules_tokens_35']:,} tok ({cb['rules_pct_35']}%) | "
            f"cust={cb['cust_pct_35']}%{anchor_note}{stale_flag}"
        )

    print(f"\n=== WORKSPACE REPOS ({report['workspace_root']}, total={len(report['repos'])}) ===")
    for r in report["repos"]:
        st = r["stats"]
        g = r["git"]
        notes = []
        if r["is_symlink"]:
            notes.append(f"symlink->{r['symlink_target']}")
        if st["truncated_files"]:
            notes.append("TRUNCATED(>24k)")
        if st["claude_only"]:
            notes.append("CLAUDE.md-only")
        if st["broken_agents_symlink"]:
            notes.append("BROKEN .agents symlink")
        if st["external_skill_symlinks"]:
            notes.append(f"ext-skill-symlinks:{','.join(st['external_skill_symlinks'])}")
        if st["sub_rules_bytes"]:
            notes.append(f".agents-rules:{st['sub_rules_bytes']}B")
        if g["is_git"] and not g.get("has_commits", True):
            notes.append("git(no-commits)")
        br = g["default_branch"] or "-"
        lc = g["last_commit"] or "-"
        print(
            f"  {r['name']:34s} | branch={br:22s} | last={lc:10s} | "
            f"AGENTS={st['raw_rules_bytes']:6,d}B (eff {st['eff_rules_bytes']:6,d}B) | "
            f"sk={len(st['skills']):2d} ag={len(st['agents']):2d}"
            + (f" | {'; '.join(notes)}" if notes else "")
        )


def main():
    configure_stdio()
    parser = argparse.ArgumentParser(description="Audit Antigravity workspace repos and project budgets.")
    parser.add_argument("--workspace-root", default="~/environment", help="Workspace root directory")
    parser.add_argument("--projects-dir", default="~/.gemini/config/projects", help="Antigravity projects config dir")
    parser.add_argument("--anchor", default=None, help="Optional Anchor Folder name or path for floor calculation")
    parser.add_argument(
        "--exclude",
        action="append",
        default=[],
        help="Folder basename under --workspace-root to exclude (repeatable)",
    )
    parser.add_argument(
        "--extra-dir",
        action="append",
        default=[],
        help="Additional directory outside --workspace-root to include in the repo inventory (repeatable)",
    )
    parser.add_argument("--json", action="store_true", help="Output raw JSON report")
    args = parser.parse_args()

    report = run_audit(
        args.workspace_root,
        args.projects_dir,
        anchor_name=args.anchor,
        excludes=args.exclude,
        extra_dirs=args.extra_dir,
    )
    if args.json:
        print(json.dumps(report, indent=2))
    else:
        print_report(report)


if __name__ == "__main__":
    main()
