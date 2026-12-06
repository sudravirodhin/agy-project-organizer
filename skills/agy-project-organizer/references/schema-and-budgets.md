# Antigravity Project Schema, Budgets & Session Transitions

## 1. Project Config Layout (`~/.gemini/config/projects/`)

Each sidebar project is a standalone `<uuid>.json` file under `~/.gemini/config/projects/`. There is no separate project index file.

- **Plain folder (`folderUri`)** — use for Anchor/workbench folders and non-git directories:
  ```json
  {
    "id": "<uuid-v4>",
    "name": "Workbench",
    "projectResources": {
      "resources": [
        { "folderUri": "file:///home/user/environment/workbench" }
      ]
    }
  }
  ```
- **Git repo folder (`gitFolder`)** — auto-sets repo context and base branch:
  ```json
  {
    "id": "<uuid-v4>",
    "name": "My App Stack",
    "projectResources": {
      "resources": [
        { "folderUri": "file:///home/user/environment/workbench" },
        {
          "gitFolder": {
            "folderUri": "file:///home/user/environment/my-app",
            "defaultBranch": "development"
          }
        },
        {
          "gitFolder": {
            "folderUri": "file:///home/user/environment/my-app-infra",
            "defaultBranch": "main"
          }
        }
      ]
    }
  }
  ```
- Omit `"settings"` to inherit global defaults unless the operator wants per-project overrides (`fileAccessPolicy`, `internetPolicy`, `autoExecutionPolicy`, `artifactReviewMode`).
- Always keep `default-cli-project.json` (`"id": "default-cli-project"`, `"name": "CLI Project"`).

### Windows & Multi-Root Notes
- **Command & URI syntax:** Invoke all helper scripts identically across POSIX and Windows using `node` (`>= 22`, zero npm dependencies). Windows paths are stored in Antigravity project JSONs as lowercase-encoded drive URIs (`file:///c%3A/Users/you/workspace/...`) or UNC URIs (`file://host/share/...`); `scripts/stage_projects.mjs` and `scripts/audit_env.mjs` handle both Windows and POSIX formats automatically.
- **Unborn git repos:** Repositories initialized with `git init` that have no commits yet cannot serve as `gitFolder` targets; `stage_projects.mjs` defaults them to `folderUri` unless `kind: "gitFolder"` is explicitly forced.
- **Dual-pass & per-project overrides:** Use `audit_env.mjs --exclude <dir> --extra-dir <path>` to run separate Work and Personal audits. In `stage_projects.mjs` specs, individual projects can set `"anchor": false` (or a specific folder/path) and optional `"settings"` / `"isWorkspaceOnly"`.
- **Safe Windows Daemon Reload:** On Windows hosts running `AntigravityCliDaemon`, never execute `agy remote-control stop` directly inside an agent shell—use [`agy-rc-restart`](https://github.com/sudravirodhin/agy-rc-restart) (`agy-rc-restart --no-update --delay 5`, which runs headlessly via a transient Session-0 `S4U` scheduled task). Only if `agy-rc-restart` is unavailable, use a detached `-LogonType S4U` one-shot scheduled task (never `Interactive`, which opens a visible console window) or run `agy remote-control stop; agy remote-control start` from an external interactive PowerShell window.

---

## 2. Anchor Folder (`cwd` / Resource `#0`)

Placing a central Anchor Folder (workbench, notes, scripts, shared personal skills) as `projectResources.resources[0]` makes every session start with a consistent `cwd` while mounting the project's repositories alongside it.

Trade-offs to verify with the operator:
1. **Fixed token floor:** The Anchor Folder's `AGENTS.md` and `.agents/skills/` are added to *every* project where it is resource `#0`. Keep Anchor `AGENTS.md` concise (`< ~6 KB` recommended).
2. **Rule bleed:** Any blanket constraint in the Anchor Folder's `AGENTS.md` (for example, *"never edit sibling repositories"*) loads into code projects too unless narrowed to unmounted directories or kept in a standalone workbench-only project.
3. **Cross-workspace symlinks:** Skills inside a subproject that symlink *outside* that subproject's root can be skipped by workspace-root symlink checks unless the target lives in the Anchor Folder (which is already mounted) or inside the subproject itself.

---

## 3. Context Budgets & File Discovery Caps

Antigravity enforces three independent limits during rule and customization discovery:

| Limit | Threshold | Behavior When Exceeded |
|---|---|---|
| Per-file rule cap | `24,000` bytes | Single `AGENTS.md` / `GEMINI.md` files (after `@[label](path)` expansion) are truncated on line boundaries. |
| Rules budget (`rules-token-budget`) | `20,000` tokens | Shared by `~/.gemini/AGENTS.md` + all workspace `AGENTS.md` / `GEMINI.md` / always-on rules. Overflow rules demote from full inline text to file-path pointers read on demand. |
| Customization budget (`customization-token-budget`) | `20,000` tokens | Shared by skill index descriptions, subagent definitions, workflows, and MCP tool definitions. |

Additional discovery behaviors:
- Antigravity reads `AGENTS.md` and `GEMINI.md` (when configured in `~/.gemini/settings.json` `context.fileName`), **not** `CLAUDE.md`. Flag `CLAUDE.md`-only repos so instructions aren't silently missed.
- Directory-based rules walk *up* from the working directory to the repository root. Nested `.agents/AGENTS.md` files do not pre-load unless working inside that subdirectory.
- Aim for `<= 17,000` estimated rules tokens at a conservative `3.5 bytes/token` (`<= 85%` of `20,000`) to leave headroom for minor `AGENTS.md` growth.

---

## 4. Transitioning `CLI Project` Sessions

- **Why sessions cannot move in place:** In `ConversationService` (`GetConversation` / `UpdateConversation`), `metadata.projectId` is an immutable creation property. `UpdateConversation` only updates `annotations` (`title`, `tags`, `archived`, `pinned`, `starred`, `conversationGroupId`).
- **How `@conversation` actually works:** Mentioning a prior conversation in Antigravity does not inject or clone raw history—it adds the source Conversation ID and Title into `<ADDITIONAL_METADATA>`, and the new agent uses `read_file` directly on `$ANTIGRAVITY_APP_DATA_DIR/brain/<source-id>/.system_generated/logs/transcript.jsonl` to summarize state cleanly with fresh context.
- **Option 1 — Programmatic Transcript Handoff (`scripts/cli_sessions.mjs migrate`):** Reads source metadata via `GetConversation`, creates a fresh conversation inside `--target-project` via `CreateConversation` (setting `projectId`, `title`, `model`, `tags`) with a read-only handoff prompt pointing at the source `transcript.jsonl`, mirrors `pinned`/`starred` via `UpdateConversation`, and leaves the source untouched by default. Always check `~/.gemini/antigravity-cli/settings.json` (`"model"`) and run `agy models` first—`--model <model-id>` is required because `CreateConversation` otherwise falls back to generic tier defaults (`flash` / generic tier aliases). Ideal for active or pinned multi-hundred-step threads since it compacts context (`400k+` tokens -> `~20k`). Note that unlike local Node.js scripts and interactive `/fork` (`0` model quota), each `migrate` thread triggers an async handoff turn (`~4–6` LLM calls: `~110k–180k` uncached input, `~225k–350k` cached input, `~4k–6k` output tokens) taking `~30–60s` (`~5–8+` min for `25–40` threads in paced waves of `5–6`)—use a resumable manifest and wait for `RUN_STATE_IDLE` rather than re-running and creating duplicates. Also note that `ConversationService` exposes no documented mark-as-read RPC or `unread` field, so migrated threads appear with an unread badge in the Web UI sidebar until clicked.
- **Option 2 — Interactive `/fork`:** Resume the old CLI thread (`agy -r <conversation-id>`) and run `/fork <target-project-uuid>` inside the interactive prompt. This creates a **branched step-for-step duplicate** in the target project while leaving the original in `CLI Project`.
- **Option 3 — Manual UI `@`-mention:** Open a new conversation inside the target project on `antigravity.google.com` (or `agy --project="<name>"`), attach context from the old session via `@`-mention, and archive the old one.
- **Pinned conversations, Renaming & Cleanup/Rollback:** `scripts/cli_sessions.mjs list` surfaces `pin=` and `star=` flags, and `archive` checks `GetConversation` to skip pinned threads by default unless `--allow-pinned` is passed. Use `rename <conv-id> --title "..." --yes` to adjust titles and `pin <new-conv-id> --yes` / `unpin <conv-id> --yes` (`annotations.pinned`) to pin replacement threads. Archive completed originals (`"archived": true` via `UpdateConversation` or the UI); archiving is reversible at any time via `"archived": false` (`node scripts/cli_sessions.mjs unarchive <conversation-id>... --yes`). Never delete or move `default-cli-project.json`.

---

## 5. Backup & Rollback Semantics

- **Why plain `cp` restore is insufficient:** Copying a backup directory back over `~/.gemini/config/projects/` (`cp -a backup/*.json ~/.gemini/config/projects/`) restores modified project UUIDs, **but leaves any newly added `<uuid>.json` files in place**, causing split/duplicate sidebar entries to linger after a rollback.
- **How `scripts/backup_restore.mjs` restores cleanly without `rm`:**
  1. **Dry-run by default:** Both `backup` and `restore` inspect and print the exact file plan first and mutate nothing without `--yes`.
  2. **Pre-restore safety snapshot:** Before changing `~/.gemini/config/projects/`, `restore --yes` creates `~/.gemini/config/projects-backup/pre-restore-<YYYYMMDD-HHMMSS>/`, copies shared live files into it, and *moves* (`fs.renameSync`) extra live `<uuid>.json` files not in the target backup into that safety directory—zero `rm`/`unlink` calls, and the restore itself is undoable.
  3. **Fallback & JSON integrity guards:** `restore` parses every `.json` file in the backup and refuses to run if `default-cli-project.json` is absent.
  4. **Exact parity check:** After copying the backup into `~/.gemini/config/projects/`, `restore` verifies the live `.json` filename set and byte sizes match the backup before printing the Remote Control reload command.
