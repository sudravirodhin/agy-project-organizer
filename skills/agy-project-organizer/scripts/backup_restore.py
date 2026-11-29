#!/usr/bin/env python3
"""Non-destructive backup, listing, and rollback for Antigravity project JSON configs."""

import argparse
from datetime import datetime
import json
import os
import re
import shlex
import shutil
import sys

DEFAULT_PROJECTS_DIR = "~/.gemini/config/projects"
DEFAULT_BACKUP_ROOT = "~/.gemini/config/projects-backup"
DEFAULT_CLI_FILENAME = "default-cli-project.json"
LABEL_RE = re.compile(r"^[A-Za-z0-9._-]+$")


def configure_stdio():
    """Ensure stdout and stderr handle UTF-8 cleanly on Windows consoles."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except AttributeError:
            pass


def norm_real(path):
    return os.path.normcase(os.path.realpath(path))


def py_cmd():
    return "python" if os.name == "nt" else "python3"


def quote_arg(val):
    if os.name == "nt":
        if any(ch in val for ch in (" ", "\t", '"', "'", "$", "&", "|", ";")):
            return '"' + val.replace('"', '\\"') + '"'
        return val
    return shlex.quote(val)


def expand_path(path):
    return os.path.abspath(os.path.expanduser(path))


def list_json_files(directory):
    if not os.path.isdir(directory):
        return []
    return sorted(
        fn
        for fn in os.listdir(directory)
        if fn.endswith(".json") and os.path.isfile(os.path.join(directory, fn))
    )


def unique_dir_path(base_dir, name):
    candidate = os.path.join(base_dir, name)
    if not os.path.exists(candidate):
        return candidate
    idx = 1
    while True:
        alt = os.path.join(base_dir, f"{name}-{idx}")
        if not os.path.exists(alt):
            return alt
        idx += 1


def read_json_summary(path):
    fallback_name = os.path.splitext(os.path.basename(path))[0]
    try:
        with open(path, encoding="utf-8") as f:
            obj = json.load(f)
    except (OSError, UnicodeDecodeError, ValueError) as exc:
        return False, fallback_name, str(exc)

    if not isinstance(obj, dict):
        return False, fallback_name, "Expected a JSON object at top level"

    name = str(obj.get("name") or obj.get("id") or fallback_name).strip()
    return True, name, None


def format_cmd_suffix(projects_dir_raw, backup_root_raw, include_projects=True, include_backup_root=True):
    parts = []
    if include_projects and projects_dir_raw != DEFAULT_PROJECTS_DIR:
        parts.append(f"--projects-dir {quote_arg(projects_dir_raw)}")
    if include_backup_root and backup_root_raw != DEFAULT_BACKUP_ROOT:
        parts.append(f"--backup-root {quote_arg(backup_root_raw)}")
    return (" " + " ".join(parts)) if parts else ""


def validate_label(label):
    if label is None:
        return None
    cleaned = label.strip()
    if not cleaned:
        raise ValueError("--label cannot be empty")
    if cleaned in (".", "..") or "/" in cleaned or "\\" in cleaned or not LABEL_RE.match(cleaned):
        raise ValueError(
            f"Invalid --label '{label}': use only letters, digits, '.', '_', or '-'."
        )
    return cleaned


def cmd_backup(args):
    projects_dir = expand_path(args.projects_dir)
    backup_root = expand_path(args.backup_root)

    if not os.path.isdir(projects_dir):
        raise ValueError(f"Projects directory does not exist: {projects_dir}")

    files = list_json_files(projects_dir)
    if not files:
        raise ValueError(f"No .json files found in {projects_dir}")

    label = validate_label(args.label)
    ts = datetime.now().strftime("%Y%m%d-%H%M%S")
    folder_name = f"{ts}-{label}" if label else ts
    target_dir = unique_dir_path(backup_root, folder_name)

    invalid_files = []
    for fn in files:
        valid, _name, err = read_json_summary(os.path.join(projects_dir, fn))
        if not valid:
            invalid_files.append((fn, err))
            print(f"Warning: {fn} has invalid JSON ({err}); backing up raw file anyway.", file=sys.stderr)

    has_default = DEFAULT_CLI_FILENAME in files
    suffix = format_cmd_suffix(args.projects_dir, args.backup_root)
    script_path = os.path.abspath(__file__)

    if not args.yes:
        print("Dry run (no files written; pass --yes to create backup):")
        print(f"  Source projects dir : {projects_dir}")
        print(f"  JSON files found    : {len(files)}")
        print(f"  {DEFAULT_CLI_FILENAME}: {'present' if has_default else 'MISSING'}")
        print(f"  Target backup dir   : {target_dir}")
        if invalid_files:
            print(f"  Invalid JSON files  : {len(invalid_files)}")
        label_flag = f" --label {quote_arg(label)}" if label else ""
        print("\nRun with --yes to create this backup:")
        print(f"  {py_cmd()} {quote_arg(script_path)} backup{label_flag}{suffix} --yes")
        return

    os.makedirs(target_dir, exist_ok=False)
    for fn in files:
        shutil.copy2(os.path.join(projects_dir, fn), os.path.join(target_dir, fn))

    backed_files = list_json_files(target_dir)
    if backed_files != files:
        raise RuntimeError(
            f"Backup verification failed: expected {len(files)} files, found {len(backed_files)}"
        )
    for fn in files:
        src_size = os.path.getsize(os.path.join(projects_dir, fn))
        dst_size = os.path.getsize(os.path.join(target_dir, fn))
        if src_size != dst_size:
            raise RuntimeError(f"Size mismatch after copy for {fn}: {src_size} != {dst_size}")

    print(f"Backed up {len(backed_files)} project JSON file(s) to: {target_dir}")
    print(f"  {DEFAULT_CLI_FILENAME}: {'present' if has_default else 'MISSING'}")
    print("\nRollback command (restores this exact snapshot without removing files):")
    print(f"  {py_cmd()} {quote_arg(script_path)} restore {quote_arg(target_dir)}{suffix} --yes")


def cmd_list_backups(args):
    backup_root = expand_path(args.backup_root)
    if not os.path.isdir(backup_root):
        print(f"No backup directory found at {backup_root}.")
        return

    candidates = []
    for entry in os.listdir(backup_root):
        full = os.path.join(backup_root, entry)
        if not os.path.isdir(full):
            continue
        files = list_json_files(full)
        if not files:
            continue
        candidates.append((os.path.getmtime(full), entry, full, files))

    if not candidates:
        print(f"No JSON backups found under {backup_root}.")
        return

    candidates.sort(key=lambda item: (item[0], item[1]), reverse=True)
    print(f"Found {len(candidates)} backup(s) under {backup_root}:\n")
    for _mtime, _entry, full, files in candidates:
        has_default = DEFAULT_CLI_FILENAME in files
        names = []
        for fn in files:
            if fn == DEFAULT_CLI_FILENAME:
                continue
            valid, name, _err = read_json_summary(os.path.join(full, fn))
            names.append(name if valid else f"{fn}(invalid)")
        if not names and has_default:
            names = ["CLI Project"]
        preview = ", ".join(names[:5])
        if len(names) > 5:
            preview += f" ... (+{len(names) - 5} more)"
        default_status = "OK" if has_default else "MISSING"
        print(f"  {full}")
        print(f"    files={len(files)} | {DEFAULT_CLI_FILENAME}={default_status} | projects: {preview}")


def resolve_backup_dir(raw_dir, backup_root):
    direct = expand_path(raw_dir)
    if os.path.isdir(direct):
        return direct
    joined = os.path.abspath(os.path.join(backup_root, os.path.expanduser(raw_dir)))
    if os.path.isdir(joined):
        return joined
    raise ValueError(f"Backup directory does not exist: {raw_dir}")


def describe_file_list(directory, filenames):
    lines = []
    for fn in filenames:
        valid, name, _err = read_json_summary(os.path.join(directory, fn))
        label = name if valid else "invalid JSON"
        lines.append(f"    - {fn} ({label})")
    return lines


def cmd_restore(args):
    backup_root = expand_path(args.backup_root)
    projects_dir = expand_path(args.projects_dir)
    backup_dir = resolve_backup_dir(args.backup_dir, backup_root)

    if norm_real(backup_dir) == norm_real(projects_dir):
        raise ValueError("Backup directory cannot be the same as --projects-dir.")

    backup_files = list_json_files(backup_dir)
    if not backup_files:
        raise ValueError(f"Backup directory contains no .json files: {backup_dir}")

    invalid = []
    for fn in backup_files:
        valid, _name, err = read_json_summary(os.path.join(backup_dir, fn))
        if not valid:
            invalid.append((fn, err))
    if invalid:
        details = "; ".join(f"{fn}: {err}" for fn, err in invalid)
        raise ValueError(f"Refusing restore because backup contains invalid JSON ({details}).")

    if DEFAULT_CLI_FILENAME not in backup_files:
        raise ValueError(
            f"Refusing restore because {DEFAULT_CLI_FILENAME} is missing from {backup_dir}. "
            "Restoring without it risks orphaning CLI Project threads."
        )

    live_files = list_json_files(projects_dir)
    live_set = set(live_files)
    backup_set = set(backup_files)

    to_overwrite = sorted(live_set & backup_set)
    to_add = sorted(backup_set - live_set)
    to_move_out = sorted(live_set - backup_set)

    ts = datetime.now().strftime("%Y%m%d-%H%M%S")
    safety_dir = unique_dir_path(backup_root, f"pre-restore-{ts}")
    suffix = format_cmd_suffix(args.projects_dir, args.backup_root)
    script_path = os.path.abspath(__file__)

    print(f"Restore plan ({'EXECUTE' if args.yes else 'DRY RUN'}):")
    print(f"  Backup source   : {backup_dir} ({len(backup_files)} file(s))")
    print(f"  Target live dir : {projects_dir} ({len(live_files)} file(s))")
    print(f"  Safety snapshot : {safety_dir}")
    print(f"  Overwrite ({len(to_overwrite)}):")
    for line in describe_file_list(backup_dir, to_overwrite) or ["    (none)"]:
        print(line)
    print(f"  Restore missing ({len(to_add)}):")
    for line in describe_file_list(backup_dir, to_add) or ["    (none)"]:
        print(line)
    print(f"  Move extra live files out to safety snapshot ({len(to_move_out)}):")
    for line in describe_file_list(projects_dir, to_move_out) or ["    (none)"]:
        print(line)

    if not args.yes:
        print("\nNo changes made. Run with --yes to execute restore:")
        print(f"  {py_cmd()} {quote_arg(script_path)} restore {quote_arg(backup_dir)}{suffix} --yes")
        return

    os.makedirs(projects_dir, exist_ok=True)
    os.makedirs(safety_dir, exist_ok=False)

    # Save complete pre-restore state without calling rm/unlink:
    # move extra live files out, copy remaining live files into safety snapshot.
    to_move_set = set(to_move_out)
    for fn in live_files:
        src = os.path.join(projects_dir, fn)
        dst = os.path.join(safety_dir, fn)
        if fn in to_move_set:
            shutil.move(src, dst)
        else:
            shutil.copy2(src, dst)

    for fn in backup_files:
        shutil.copy2(os.path.join(backup_dir, fn), os.path.join(projects_dir, fn))

    # Post-condition verification
    post_files = list_json_files(projects_dir)
    if post_files != backup_files:
        raise RuntimeError(
            f"Restore verification failed: live files {post_files} != backup files {backup_files}"
        )
    for fn in backup_files:
        src = os.path.join(backup_dir, fn)
        dst = os.path.join(projects_dir, fn)
        if os.path.getsize(src) != os.path.getsize(dst):
            raise RuntimeError(f"Size verification failed after restore for {fn}")
        valid, _name, err = read_json_summary(dst)
        if not valid:
            raise RuntimeError(f"Restored file {fn} failed JSON validation: {err}")

    print(f"\nRestored {len(post_files)} file(s) into {projects_dir}.")
    print(f"Pre-restore safety snapshot saved at: {safety_dir}")
    print("  (To undo this restore, run restore against that safety snapshot directory.)")
    if os.name == "nt":
        print("\nReload Remote Control to refresh the Web UI sidebar (headless Session-0 S4U task):")
        print("  agy-rc-restart --no-update --delay 5   # or from a separate terminal: agy remote-control stop; agy remote-control start")
    else:
        print("\nReload Remote Control to refresh the Web UI sidebar:")
        print("  agy-rc-restart --no-update --delay 5   # or: agy remote-control stop && agy remote-control start")


def add_common_dir_args(parser, include_projects=True, include_backup_root=True):
    if include_projects:
        parser.add_argument(
            "--projects-dir",
            default=DEFAULT_PROJECTS_DIR,
            help=f"Antigravity projects directory (default: {DEFAULT_PROJECTS_DIR})",
        )
    if include_backup_root:
        parser.add_argument(
            "--backup-root",
            default=DEFAULT_BACKUP_ROOT,
            help=f"Backup storage root directory (default: {DEFAULT_BACKUP_ROOT})",
        )


def main():
    configure_stdio()
    parser = argparse.ArgumentParser(
        description="Non-destructive backup, inspection, and rollback for Antigravity project JSONs."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_bak = sub.add_parser("backup", help="Snapshot live project JSONs (dry-run unless --yes)")
    p_bak.add_argument("--label", default=None, help="Optional label appended to backup timestamp")
    add_common_dir_args(p_bak)
    p_bak.add_argument("--yes", action="store_true", help="Create the backup snapshot")
    p_bak.set_defaults(func=cmd_backup)

    p_list = sub.add_parser("list-backups", help="List available project JSON backups (newest first)")
    add_common_dir_args(p_list, include_projects=False, include_backup_root=True)
    p_list.set_defaults(func=cmd_list_backups)

    p_res = sub.add_parser("restore", help="Restore a backup snapshot (dry-run unless --yes)")
    p_res.add_argument("backup_dir", help="Backup directory path (or folder name under --backup-root)")
    add_common_dir_args(p_res)
    p_res.add_argument("--yes", action="store_true", help="Execute non-destructive restore")
    p_res.set_defaults(func=cmd_restore)

    args = parser.parse_args()
    try:
        args.func(args)
    except (OSError, ValueError, RuntimeError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
