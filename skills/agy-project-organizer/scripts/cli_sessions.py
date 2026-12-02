#!/usr/bin/env python3
"""Inspect, migrate, rename, archive, unarchive, pin, and unpin Antigravity conversations via ConversationService."""

import argparse
import atexit
import http.client
import json
import os
import socket
import sys
import uuid

DEFAULT_TIMEOUT = 60
DEFAULT_PROJECTS_DIR = "~/.gemini/config/projects"
_IDEMPOTENT_METHODS = frozenset({"ListConversations", "GetConversation", "UpdateConversation"})
_HTTP_STATE = {"key": None, "conn": None}


def _close_http_connection():
    conn = _HTTP_STATE["conn"]
    _HTTP_STATE["key"] = None
    _HTTP_STATE["conn"] = None
    if conn is not None:
        try:
            conn.close()
        except Exception:
            pass


atexit.register(_close_http_connection)


def _get_http_connection(addr, timeout):
    key = (addr, timeout)
    conn = _HTTP_STATE["conn"]
    if conn is not None and _HTTP_STATE["key"] == key:
        return conn, getattr(conn, "sock", None) is not None
    _close_http_connection()
    conn = http.client.HTTPConnection(addr, timeout=timeout)
    _HTTP_STATE["key"] = key
    _HTTP_STATE["conn"] = conn
    return conn, False


def configure_stdio():
    """Ensure stdout and stderr handle UTF-8 cleanly on Windows consoles."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except AttributeError:
            pass


def py_cmd():
    return "python" if os.name == "nt" else "python3"


def call_conversation_service(method, payload, timeout=DEFAULT_TIMEOUT):
    addr = os.environ.get("ANTIGRAVITY_LS_ADDRESS", "").strip()
    token = os.environ.get("ANTIGRAVITY_CSRF_TOKEN", "").strip()
    if not addr or not token:
        raise RuntimeError(
            "ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN is not set in this shell. "
            "Run from inside an Antigravity agent shell (outside sandbox if localhost is blocked)."
        )

    if os.name == "nt" and addr.lower().startswith("localhost:"):
        addr = "127.0.0.1:" + addr.split(":", 1)[1]

    path = f"/product.v1.ConversationService/{method}"
    url = f"http://{addr}{path}"
    body_bytes = json.dumps(payload).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": token,
    }
    max_attempts = 2 if method in _IDEMPOTENT_METHODS else 1

    for attempt in range(max_attempts):
        conn, was_reused = _get_http_connection(addr, timeout)
        try:
            conn.request("POST", path, body=body_bytes, headers=headers)
            resp = conn.getresponse()
            raw = resp.read()
            if resp.will_close:
                _close_http_connection()
            if resp.status < 200 or resp.status >= 300:
                err_body = raw.decode("utf-8", errors="replace")
                raise RuntimeError(f"ConversationService/{method} returned HTTP {resp.status}: {err_body}")
            return json.loads(raw.decode("utf-8"))
        except http.client.RemoteDisconnected as exc:
            _close_http_connection()
            if attempt + 1 < max_attempts:
                continue
            raise RuntimeError(
                f"Could not connect to {url}: {exc}. "
                "If running inside a restricted terminal sandbox, re-run outside the sandbox."
            ) from exc
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError) as exc:
            _close_http_connection()
            if was_reused and attempt + 1 < max_attempts:
                continue
            raise RuntimeError(
                f"Could not connect to {url}: {exc}. "
                "If running inside a restricted terminal sandbox, re-run outside the sandbox."
            ) from exc
        except (TimeoutError, socket.timeout) as exc:
            _close_http_connection()
            raise RuntimeError(
                f"ConversationService/{method} timed out after {timeout}s against {url}. "
                "Re-run with a larger --timeout value."
            ) from exc
        except (OSError, http.client.HTTPException) as exc:
            _close_http_connection()
            raise RuntimeError(
                f"Could not connect to {url}: {exc}. "
                "If running inside a restricted terminal sandbox, re-run outside the sandbox."
            ) from exc


def load_target_projects(projects_dir):
    pdir = os.path.abspath(os.path.expanduser(projects_dir))
    targets = []
    if not os.path.isdir(pdir):
        return targets
    for fn in sorted(os.listdir(pdir)):
        if not fn.endswith(".json") or fn == "default-cli-project.json":
            continue
        try:
            with open(os.path.join(pdir, fn), encoding="utf-8") as f:
                obj = json.load(f)
            targets.append((obj.get("name", fn[:-5]), obj.get("id", fn[:-5])))
        except (OSError, ValueError):
            continue
    return sorted(targets, key=lambda x: x[0].lower())


def _list_all_conversations(timeout, page_size=100, include_archived=False, project_id="", target_ids=None):
    conversations = []
    page_token = ""
    clamped_size = min(max(page_size, 1), 100)
    remaining = set(target_ids) if target_ids else None
    while True:
        req = {
            "pageSize": clamped_size,
            "includeArchived": include_archived,
        }
        if project_id:
            req["projectId"] = project_id
        if page_token:
            req["pageToken"] = page_token
        resp = call_conversation_service("ListConversations", req, timeout=timeout)
        page = resp.get("conversations", [])
        conversations.extend(page)
        if remaining is not None:
            for conv in page:
                cid = conv.get("id")
                if cid in remaining:
                    remaining.discard(cid)
            if not remaining:
                break
        page_token = resp.get("nextPageToken", "")
        if not page_token:
            break
    return conversations


def cmd_list(args):
    conversations = _list_all_conversations(
        args.timeout,
        page_size=args.page_size,
        include_archived=args.include_archived,
        project_id=args.project_id,
    )

    pinned_count = sum(1 for c in conversations if c.get("annotations", {}).get("pinned", False))
    unpinned_count = len(conversations) - pinned_count
    print(
        f"Found {len(conversations)} conversation(s) "
        f"(projectId={args.project_id or 'ALL'}, pinned={pinned_count}, unpinned={unpinned_count}):\n"
    )
    for c in conversations:
        cid = c.get("id", "")
        ann = c.get("annotations", {})
        state = c.get("state", {})
        meta = c.get("metadata", {})
        raw_title = ann.get("title") or state.get("summary") or "(untitled)"
        title = raw_title.replace("\r", " ").replace("\n", " ")
        archived = ann.get("archived", False)
        pinned = ann.get("pinned", False)
        starred = ann.get("starred", False)
        upd = state.get("updateTime", "")
        proj = meta.get("projectId", "")
        print(f"  {cid} | {upd[:19]} | proj={proj} | pin={pinned} | star={starred} | arch={archived} | {title}")

    targets = load_target_projects(args.projects_dir)
    if targets:
        print(f"\nAvailable target projects in {os.path.expanduser(args.projects_dir)}:")
        for name, pid in targets:
            print(f"  {name:30s} -> {pid}")

    if conversations:
        py = py_cmd()
        print("\nTo fork a thread interactively into a target project (creates a copy; original stays):")
        print("  agy -r <conversation-id>")
        print("  # inside the interactive prompt:")
        print("  /fork <target-project-uuid>")
        print("\nAfter confirming transition, archive finished CLI Project originals (skips pinned by default; keeps default-cli-project.json):")
        print(f"  {py} {os.path.abspath(__file__)} archive <conversation-id>... --yes")
        print("  # Or migrate programmatically via CreateConversation + read-only transcript handoff (--model required; run 'agy models' first):")
        print(f"  {py} {os.path.abspath(__file__)} migrate <conversation-id> --target-project <target-project-uuid> --model <model-id> --yes")
        print("  # Pin a replacement forked conversation (or undo archive later):")
        print(f"  {py} {os.path.abspath(__file__)} pin <new-conversation-id>... --yes")
        print(f"  {py} {os.path.abspath(__file__)} unarchive <conversation-id>... --yes")


def resolve_target_project(target_raw, projects_dir):
    raw = (target_raw or "").strip()
    if not raw:
        raise ValueError("--target-project cannot be empty")
    if raw.lower() in ("default-cli-project", "default-cli-project.json"):
        raise ValueError("Refusing default-cli-project as a migration target; choose a grouped sidebar project.")

    targets = load_target_projects(projects_dir)
    low = raw.lower()
    for name, pid in targets:
        if pid.lower() == low or name.lower() == low:
            return pid, name

    try:
        parsed = str(uuid.UUID(raw))
        return parsed, raw
    except ValueError as exc:
        avail = ", ".join(f"{name} ({pid})" for name, pid in targets) or "(none found)"
        raise ValueError(f"Target project '{raw}' not found in {projects_dir}. Available: {avail}") from exc


def get_transcript_path(conversation_id):
    app_data_dir = os.environ.get("ANTIGRAVITY_APP_DATA_DIR", "").strip() or os.path.expanduser(
        "~/.gemini/antigravity-cli"
    )
    return os.path.join(
        os.path.abspath(os.path.expanduser(app_data_dir)),
        "brain",
        conversation_id,
        ".system_generated",
        "logs",
        "transcript.jsonl",
    )


def build_migration_prompt(source_id, source_title, transcript_path):
    return (
        f"This conversation is a clean continuation of [{source_title}](conversation://{source_id}) "
        f"(Conversation ID: {source_id}) migrated into this project.\n\n"
        "Please execute the following read-only handoff steps:\n"
        f"1. Inspect {transcript_path} using `read_file` — check the tail (latest steps) to recover "
        "the most recent state, decisions, modified file paths, and open loops, and read the opening lines "
        "if needed for original goal context.\n"
        "2. Reply with a concise handoff summary covering current status/milestones and any open loops or next actions.\n"
        "3. Strictly do NOT execute any mutating commands, file edits, external posts, or workflows until I reply."
    )


def _update_annotation_flag(args, field, value, action_lower, action_past, skip_pinned=False):
    bool_str = "true" if value else "false"
    if not args.yes:
        extra = ""
        if skip_pinned:
            extra = "; pinned conversations are skipped unless --allow-pinned is passed"
        print(f"Dry run (pass --yes after operator confirmation to {action_lower}{extra}):")
        for cid in args.conversation_ids:
            print(f"  UpdateConversation: conversationId={cid}, annotations={{{field}: {bool_str}}}")
        return

    pinned_map = {}
    if skip_pinned and len(args.conversation_ids) > 2:
        listed = _list_all_conversations(
            args.timeout,
            page_size=100,
            include_archived=True,
            target_ids=args.conversation_ids,
        )
        for conv in listed:
            cid = conv.get("id")
            if cid:
                pinned_map[cid] = bool((conv.get("annotations") or {}).get("pinned", False))

    for cid in args.conversation_ids:
        if skip_pinned:
            if cid in pinned_map:
                is_pinned = pinned_map[cid]
            else:
                got = call_conversation_service("GetConversation", {"conversationId": cid}, timeout=args.timeout)
                conv = got.get("conversation", got)
                is_pinned = bool((conv.get("annotations") or {}).get("pinned", False))
                pinned_map[cid] = is_pinned
            if is_pinned:
                print(f"Skipping pinned conversation {cid} (pass --allow-pinned to override)")
                continue
        resp = call_conversation_service(
            "UpdateConversation",
            {"conversationId": cid, "annotations": {field: value}},
            timeout=args.timeout,
        )
        conv = resp.get("conversation", resp)
        ann = conv.get("annotations", {}) or {}
        print(f"{action_past} {cid} ({field}={ann.get(field)})")


def _set_archived(args, archived):
    action_lower = "archive" if archived else "unarchive"
    action_past = "Archived" if archived else "Unarchived"
    skip_pinned = archived and not getattr(args, "allow_pinned", False)
    _update_annotation_flag(args, "archived", archived, action_lower, action_past, skip_pinned=skip_pinned)


def _set_pinned(args, pinned):
    action_lower = "pin" if pinned else "unpin"
    action_past = "Pinned" if pinned else "Unpinned"
    _update_annotation_flag(args, "pinned", pinned, action_lower, action_past, skip_pinned=False)


def cmd_archive(args):
    _set_archived(args, True)


def cmd_unarchive(args):
    _set_archived(args, False)


def cmd_pin(args):
    _set_pinned(args, True)


def cmd_unpin(args):
    _set_pinned(args, False)


def cmd_rename(args):
    new_title = args.title.strip()
    if not new_title:
        raise ValueError("--title cannot be empty")
    if not args.yes:
        print("Dry run (pass --yes after operator confirmation to rename):")
        print(f"  UpdateConversation: conversationId={args.conversation_id}, annotations={{title: {new_title!r}}}")
        return

    resp = call_conversation_service(
        "UpdateConversation",
        {"conversationId": args.conversation_id, "annotations": {"title": new_title}},
        timeout=args.timeout,
    )
    conv = resp.get("conversation", resp)
    ann = conv.get("annotations", {})
    print(f"Renamed {args.conversation_id} (title={ann.get('title')!r})")


def cmd_migrate(args):
    target_id, target_name = resolve_target_project(args.target_project, args.projects_dir)
    transcript_path = get_transcript_path(args.conversation_id)

    if not args.yes:
        title_preview = args.title.strip() if args.title else "<source title via GetConversation>"
        print("Dry run (pass --yes after operator confirmation to create replacement conversation):")
        print(f"  Source ID       : {args.conversation_id}")
        print(f"  Target project  : {target_name} ({target_id})")
        print(f"  Planned title   : {title_preview}")
        print(f"  Model           : {args.model}")
        print(f"  Transcript path : {transcript_path}")
        print(f"  Preserve pin    : {not args.no_preserve_pin} (force --pin={args.pin})")
        print(f"  Archive source  : {args.archive_source} (allow_pinned={args.allow_pinned})")
        return

    got = call_conversation_service("GetConversation", {"conversationId": args.conversation_id}, timeout=args.timeout)
    src_conv = got.get("conversation", got)
    src_meta = src_conv.get("metadata", {}) or {}
    src_ann = src_conv.get("annotations", {}) or {}
    src_state = src_conv.get("state", {}) or {}

    raw_title = src_ann.get("title") or src_state.get("summary") or args.conversation_id
    source_title = raw_title.replace("\r", " ").replace("\n", " ").strip()
    source_project = src_meta.get("projectId", "")
    if source_project == target_id:
        raise RuntimeError(f"Conversation {args.conversation_id} is already in project {target_id}.")

    source_pinned = bool(src_ann.get("pinned", False))
    source_starred = bool(src_ann.get("starred", False))
    raw_tags = src_ann.get("tags") or src_meta.get("tags") or []
    source_tags = [str(t) for t in raw_tags if isinstance(t, str) and t.strip()]

    final_title = (args.title.strip() if args.title else source_title) or args.conversation_id
    prompt_text = build_migration_prompt(args.conversation_id, source_title, transcript_path)

    create_payload = {
        "projectId": target_id,
        "title": final_title,
        "model": args.model,
        "prompt": [{"text": prompt_text}],
    }
    if source_tags:
        create_payload["tags"] = source_tags

    resp = call_conversation_service("CreateConversation", create_payload, timeout=args.timeout)
    new_conv = resp.get("conversation", resp)
    new_id = new_conv.get("id", "")
    if not new_id:
        raise RuntimeError(f"CreateConversation did not return a conversation id: {resp}")

    new_ann = new_conv.get("annotations", {}) or {}
    want_pin = args.pin or (not args.no_preserve_pin and source_pinned)
    want_star = (not args.no_preserve_pin) and source_starred

    ann_patch = {}
    if new_ann.get("title") != final_title:
        ann_patch["title"] = final_title
    if want_pin:
        ann_patch["pinned"] = True
    if want_star:
        ann_patch["starred"] = True

    if ann_patch:
        upd_resp = call_conversation_service(
            "UpdateConversation",
            {"conversationId": new_id, "annotations": ann_patch},
            timeout=args.timeout,
        )
        upd_conv = upd_resp.get("conversation", upd_resp)
        new_ann = upd_conv.get("annotations", {}) or {}

    allow_flag = " --allow-pinned" if source_pinned else ""
    print(f"Migrated {args.conversation_id} -> {new_id}")
    print(f"  Target : {target_name} ({target_id})")
    print(f"  Title  : {new_ann.get('title', final_title)}")
    print(f"  Pinned : {new_ann.get('pinned', False)} | Starred: {new_ann.get('starred', False)}")
    print(f"  Source : {args.conversation_id} left untouched in {source_project or 'original project'}")
    print(
        f"  Archive source later: {py_cmd()} {os.path.abspath(__file__)} archive "
        f"{args.conversation_id}{allow_flag} --yes"
    )

    if args.archive_source:
        if source_pinned and not args.allow_pinned:
            print(f"Skipping archive of pinned source {args.conversation_id} (pass --allow-pinned to override)")
        else:
            arch_resp = call_conversation_service(
                "UpdateConversation",
                {"conversationId": args.conversation_id, "annotations": {"archived": True}},
                timeout=args.timeout,
            )
            arch_conv = arch_resp.get("conversation", arch_resp)
            arch_ann = arch_conv.get("annotations", {}) or {}
            print(f"Archived source {args.conversation_id} (archived={arch_ann.get('archived')})")


def add_timeout_arg(parser):
    parser.add_argument(
        "--timeout",
        type=int,
        default=DEFAULT_TIMEOUT,
        help=f"HTTP timeout in seconds (default: {DEFAULT_TIMEOUT})",
    )


def main():
    configure_stdio()
    parser = argparse.ArgumentParser(
        description="Inspect, migrate, rename, archive, unarchive, pin, and unpin Antigravity conversations."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_list = sub.add_parser("list", help="List conversations and show target project UUIDs")
    p_list.add_argument("--project-id", default="default-cli-project", help="Filter by projectId (empty for all)")
    p_list.add_argument("--include-archived", action="store_true", help="Include archived conversations")
    p_list.add_argument("--page-size", type=int, default=50, help="Page size (1-100)")
    p_list.add_argument("--projects-dir", default=DEFAULT_PROJECTS_DIR, help="Projects config directory")
    add_timeout_arg(p_list)
    p_list.set_defaults(func=cmd_list)

    p_mig = sub.add_parser(
        "migrate",
        help="Create a clean continuation in a target project via transcript handoff (dry-run unless --yes)",
    )
    p_mig.add_argument("conversation_id", help="Source conversation ID to migrate")
    p_mig.add_argument("--target-project", required=True, help="Target project UUID or name")
    p_mig.add_argument("--projects-dir", default=DEFAULT_PROJECTS_DIR, help="Projects config directory")
    p_mig.add_argument("--title", default=None, help="Override title (default: source conversation title)")
    p_mig.add_argument(
        "--model",
        required=True,
        help="Exact model ID from 'agy models' (run 'agy models' to inspect available IDs); required so migrations match operator preference",
    )
    p_mig.add_argument(
        "--no-preserve-pin",
        action="store_true",
        help="Do not mirror pinned/starred flags onto replacement conversation",
    )
    p_mig.add_argument("--pin", action="store_true", help="Pin replacement even if source was unpinned")
    p_mig.add_argument(
        "--archive-source",
        action="store_true",
        help="Archive source conversation after creating replacement (skips pinned unless --allow-pinned)",
    )
    p_mig.add_argument("--allow-pinned", action="store_true", help="Allow archiving a pinned source conversation")
    p_mig.add_argument("--yes", action="store_true", help="Actually execute CreateConversation/UpdateConversation")
    add_timeout_arg(p_mig)
    p_mig.set_defaults(func=cmd_migrate)

    p_ren = sub.add_parser("rename", help="Rename a conversation title (dry-run unless --yes)")
    p_ren.add_argument("conversation_id", help="Conversation ID to rename")
    p_ren.add_argument("--title", required=True, help="New conversation title")
    p_ren.add_argument("--yes", action="store_true", help="Actually execute UpdateConversation")
    add_timeout_arg(p_ren)
    p_ren.set_defaults(func=cmd_rename)

    p_arch = sub.add_parser("archive", help="Archive conversations (dry-run unless --yes; skips pinned by default)")
    p_arch.add_argument("conversation_ids", nargs="+", help="Conversation IDs to archive")
    p_arch.add_argument("--allow-pinned", action="store_true", help="Allow archiving pinned conversations")
    p_arch.add_argument("--yes", action="store_true", help="Actually execute UpdateConversation")
    add_timeout_arg(p_arch)
    p_arch.set_defaults(func=cmd_archive)

    p_unarch = sub.add_parser("unarchive", help="Unarchive conversations (dry-run unless --yes)")
    p_unarch.add_argument("conversation_ids", nargs="+", help="Conversation IDs to unarchive")
    p_unarch.add_argument("--yes", action="store_true", help="Actually execute UpdateConversation")
    add_timeout_arg(p_unarch)
    p_unarch.set_defaults(func=cmd_unarchive)

    p_pin = sub.add_parser("pin", help="Pin conversations (dry-run unless --yes)")
    p_pin.add_argument("conversation_ids", nargs="+", help="Conversation IDs to pin")
    p_pin.add_argument("--yes", action="store_true", help="Actually execute UpdateConversation")
    add_timeout_arg(p_pin)
    p_pin.set_defaults(func=cmd_pin)

    p_unpin = sub.add_parser("unpin", help="Unpin conversations (dry-run unless --yes)")
    p_unpin.add_argument("conversation_ids", nargs="+", help="Conversation IDs to unpin")
    p_unpin.add_argument("--yes", action="store_true", help="Actually execute UpdateConversation")
    add_timeout_arg(p_unpin)
    p_unpin.set_defaults(func=cmd_unpin)

    args = parser.parse_args()
    try:
        args.func(args)
    except (ValueError, RuntimeError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
