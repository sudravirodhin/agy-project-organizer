---
name: agy-project-organizer
description: >-
  Audit Antigravity workspaces, design Anchor-first multi-repo sidebar projects
  within context budgets, back up and restore ~/.gemini/config/projects/*.json
  safely without rm, stage validated configs, and guide CLI Project session
  transitions (programmatic transcript-handoff migrate, rename, /fork, archive,
  unarchive, and pin). Use whenever the user wants to organize Antigravity Web UI
  projects, clean up the sidebar, recalculate AGENTS.md or skill budgets, roll
  back a project config change, or migrate/transition CLI Project threads.
---

# Antigravity Project Organizer

Optimize the `antigravity.google.com` Web UI sidebar and terminal CLI workflow by grouping flat repositories into budget-safe multi-folder projects anchored on an **Anchor Folder** (`cwd` / resource `#0`), staging clean project JSONs, and transitioning old `CLI Project` threads safely.

Always read [references/schema-and-budgets.md](references/schema-and-budgets.md) before proposing project splits or mutating conversation state.

## Hard Guardrails

- **Never auto-mutate live `~/.gemini/config/projects/`** without explicit operator approval—always stage generated `<uuid>.json` files into a scratch directory first and present exact backup + copy/restore commands.
- **Zero-`rm`, dry-run-first mutations:** `scripts/backup_restore.mjs` (`backup`, `restore`) and `scripts/cli_sessions.mjs` (`migrate`, `rename`, `archive`, `unarchive`, `pin`, `unpin`) preview changes without mutating anything unless `--yes` is explicitly passed after operator confirmation. `backup_restore.mjs restore` moves extra live `<uuid>.json` files into a `pre-restore-<timestamp>/` safety snapshot rather than deleting anything, `cli_sessions.mjs migrate` preserves original source threads by default until confirmed, and `cli_sessions.mjs archive` skips pinned conversations by default unless `--allow-pinned` is passed.
- **Never delete or archive `~/.gemini/config/projects/default-cli-project.json`** (`CLI Project`). Deleting it orphans `CLI Project` threads. `backup_restore.mjs restore` refuses any backup missing `default-cli-project.json`. Archive individual *conversations* inside `CLI Project`, not the fallback project file.
- **Never silently overwrite an existing project UUID** if the operator already has active conversations under that project—reuse the UUID in the spec so existing threads stay attached.

## Workflow

### 1. Audit the Environment
Run the bundled read-only scanner against the operator's workspace root (default `~/environment`):

```bash
node scripts/audit_env.mjs --workspace-root ~/environment
```

If the operator already has a candidate Anchor Folder (e.g., `workbench`), pass `--anchor <folder>` to model its fixed rules and customization floor across every project.

> [!NOTE]
> **Windows & Multi-Root Workflows:**
> - On both POSIX and Windows, invoke helper scripts identically with `node` (`>= 22`, zero npm deps), and use `--exclude` / `--extra-dir` on `scripts/audit_env.mjs` to run separate **Work** vs **Personal** passes cleanly.
> - `scripts/stage_projects.mjs` encodes Windows drive paths (`file:///c%3A/...`) automatically, supports per-project `"anchor"` (`false` to omit or a folder/path to override) and optional `"settings"`, and falls back unborn git repos (no commits yet) to `folderUri`.
> - **Safe Windows Daemon Reload:** Never run `agy remote-control stop` directly inside an agent shell hosted by `AntigravityCliDaemon` (it kills the active session). Prefer [`agy-rc-restart`](https://github.com/sudravirodhin/agy-rc-restart) (`agy-rc-restart --reload-only --delay 5` or `--no-update --delay 5`, which launches a headless Session-0 `S4U` transient scheduled task with no console window; routine `agy` updates are handled by the Web UI updater). Only if `agy-rc-restart` is unavailable, use a detached one-shot scheduled task with `-LogonType S4U` (never `Interactive`, which opens a console box on the desktop) or run `agy remote-control stop; agy remote-control start` from a separate interactive shell.

Surface:
- Stale/broken entries in `~/.gemini/config/projects/` (e.g., old OS paths or missing folders).
- Global baseline size (`~/.gemini/AGENTS.md`, global/builtin skills, and whether `~/.gemini/settings.json` includes `AGENTS.md`).
- Per-repo hazards: root `AGENTS.md` files over `24,000` bytes (line-truncated), `CLAUDE.md`-only repos (not auto-loaded by Antigravity), broken `.agents` symlinks, and skill/subagent counts.

### 2. Choose an Anchor Folder (`cwd`, Resource `#0`)
Guide the operator to choose (or explicitly opt out of) an **Anchor Folder** (also called a **Workbench**) to place as `projectResources.resources[0]` in every project:
- Antigravity uses the first resource in `projectResources.resources[]` as the initial `cwd`. Making a personal workbench/notes repo resource `#0` gives every Web UI or CLI session a consistent home for notes, scratch scripts, worklogs, and shared personal skills.
- **Warn about the Anchor tax:** The Anchor Folder's `AGENTS.md` and `.agents/skills/` load in **every** project where it is `#0`. Recommend keeping its `AGENTS.md` lean (`< ~6 KB`) and checking for overly broad rules (such as blanket *"read-only on sibling repos"* constraints) that could cause friction inside code-editing projects.

### 3. Design Budget-Safe Multi-Repo Groupings
Group related repositories (app + infra + docs/contracts) into focused projects while staying safely under both `20,000`-token caps:
- **Rules budget (`20,000` tokens):** Global `~/.gemini/AGENTS.md` + Anchor `AGENTS.md` + sum of capped (`min(bytes, 24000)`) subproject `AGENTS.md` / `GEMINI.md` files. Aim for **≤ 85% (`~17,000` tokens @ `3.5 B/tok`)** so overflow files don't demote to file-path pointers.
- **Customization budget (`20,000` tokens):** Global + builtin + workspace `.agents/skills` descriptions and `.agents/agents` definitions. Flag groups with dozens of workspace skills so operators know what loads.
- Omit dormant, archived, duplicate, or symlink-alias clones to keep the sidebar readable; note that unmounted sibling folders can still be accessed on demand or via `agy --add-dir`.

### 4. Stage & Validate Project JSONs
Write a grouping spec JSON and run the staging tool into a scratch directory (never directly into `~/.gemini/config/projects/`):

```bash
node scripts/stage_projects.mjs \
  --spec /tmp/projects-spec.json \
  --out /tmp/agy-projects-staged \
  --workspace-root ~/environment \
  --anchor <anchor-folder>
```

Verify `0` errors, confirm every `gitFolder` `defaultBranch` matches the repo's integration branch, review the printed per-project token budgets, and show a sample JSON inline.

### 5. Backup, Install, Reload, and Rollback
Present the exact commands for the operator to review/run (or execute only after explicit confirmation):

```bash
# Recommended: verified snapshot + install
node scripts/backup_restore.mjs backup --label pre-reorg --yes && \
  cp /tmp/agy-projects-staged/projects/*.json ~/.gemini/config/projects/

# Single-timestamp shell alternative (assigns TS once so paths always match):
TS=$(date +%Y%m%d-%H%M%S) && mkdir -p ~/.gemini/config/projects-backup/$TS && \
  cp -a ~/.gemini/config/projects/*.json ~/.gemini/config/projects-backup/$TS/ && \
  cp /tmp/agy-projects-staged/projects/*.json ~/.gemini/config/projects/
```

If stale non-default project JSONs should be retired, move only those specific UUID files into the backup directory—never `default-cli-project.json`. Then reload the Remote Control daemon ([`agy-rc-restart`](https://github.com/sudravirodhin/agy-rc-restart): `agy-rc-restart --reload-only --delay 5` — alias `--no-update --delay 5` — on both POSIX and Windows when installed; otherwise `agy remote-control stop && agy remote-control start` from an interactive shell on POSIX, or a headless `-LogonType S4U` one-shot scheduled task / separate terminal on Windows—never an `Interactive` scheduled task) and refresh `antigravity.google.com`.

If anything goes wrong or a project split needs to be undone, list backups and run a non-destructive rollback (saves a `pre-restore-<timestamp>/` safety snapshot and moves extra newly added `<uuid>.json` files out cleanly without `rm`):

```bash
node scripts/backup_restore.mjs list-backups
# Preview first (dry-run):
node scripts/backup_restore.mjs restore ~/.gemini/config/projects-backup/<backup-dir>
# Execute after reviewing diff:
node scripts/backup_restore.mjs restore ~/.gemini/config/projects-backup/<backup-dir> --yes
```

Then reload Remote Control again so the Web UI reflects the restored state.

### 6. Transition `CLI Project` Sessions (`migrate` / `/fork` + Archive)
Antigravity's `ConversationService` has **no** API to move an existing conversation between projects (`metadata.projectId` is immutable). Help the operator transition cleanly:
1. List active `CLI Project` sessions (outputs `pin=`/`star=`/`arch=` flags and target project UUIDs):
   ```bash
   node scripts/cli_sessions.mjs list --project-id default-cli-project
   ```
   *(Calls `http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/ListConversations` bypassing HTTP proxies with a 60s default timeout. If the terminal sandbox blocks localhost HTTP, run this single command outside the sandbox or from an interactive shell.)*
2. **Confirm the operator's target model ID before running `migrate`:**
   Inspect `~/.gemini/antigravity-cli/settings.json` (`"model"`) and run `agy models` to get exact model IDs. `CreateConversation` defaults to `flash` if omitted and maps generic aliases like `"pro"` differently from the user's configured default, so `scripts/cli_sessions.mjs migrate` requires `--model <model-id>`.
3. For each active thread worth keeping, pick one of the three transition paths:
   - **Programmatic transcript handoff (`cli_sessions.mjs migrate`, recommended for long/pinned threads):** Calls `CreateConversation` directly inside the target project, preserves title and pinned/starred annotations (`--no-preserve-pin` opts out), resets accumulated context bloat on long threads, leaves the original untouched until confirmed, and prompts the new agent to read the source `transcript.jsonl` read-only via `read_file` without running mutations:
     ```bash
     node scripts/cli_sessions.mjs migrate <conversation-id> --target-project <target-project-uuid> --model <model-id> --yes
     ```
     For batch transitions, save a reversible JSON manifest of pre-change conversation IDs, `title`/`pinned`/`archived` flags, and `old_id -> new_id` mappings before mutating so rollback is one command.
     - **Warn the operator about quota, runtime, pacing, and unread badges:**
       - **Model quota:** Local Node.js scripts (`audit_env.mjs`, `stage_projects.mjs`, `backup_restore.mjs`, `cli_sessions.mjs list|rename|pin|unpin|archive|unarchive`) and interactive `/fork` consume `0` model quota. Each `migrate` thread, by contrast, triggers an asynchronous handoff turn of `~4–6` LLM calls (`~110k–180k` uncached input, `~225k–350k` cached input, and `~4k–6k` output tokens).
       - **Selective migration (don't waste quota):** Reserve `migrate` for active or pinned threads worth continuing (compacting `400k+`-context threads down to `~20k`); archive older/finished threads directly without recreating them.
       - **Runtime & pacing:** Each `migrate` call takes `~30–60s` (`~5–8+` minutes when populating `25–40` threads in paced waves of `5–6`). Use a resumable JSON manifest and wait for spawned threads to settle to `RUN_STATE_IDLE` rather than re-running and creating duplicates.
       - **Unread badges:** `ConversationService` has no documented mark-as-read RPC or `unread` field in `UpdateConversation`, so newly created `migrate` threads will show an unread badge in the Web UI sidebar until you open/click them.
   - **Interactive `/fork` (full step-for-step history clone):**
     `agy -r <conversation-id>` → inside the prompt run `/fork <target-project-uuid>` (then optionally pin the replacement with `node scripts/cli_sessions.mjs pin <new-conv-id> --yes`)
   - **Manual UI `@`-mention:** Open a new conversation in the target project on `antigravity.google.com` (or `agy --project="<Project Name>"`) and `@`-mention the prior thread for context.
4. **Only after explicit operator confirmation**, rename/pin replacements or archive finished originals inside `CLI Project` (pinned conversations are skipped unless `--allow-pinned` is passed; preserves `default-cli-project.json`; reversible later with `unarchive`):
   ```bash
   node scripts/cli_sessions.mjs archive <conv-id-1> <conv-id-2> --yes
   # Rename/pin replacements or undo archive if needed:
   node scripts/cli_sessions.mjs rename <new-conv-id> --title "Exact Title" --yes
   node scripts/cli_sessions.mjs pin <new-conv-id> --yes
   node scripts/cli_sessions.mjs unarchive <conv-id-1> --yes
   ```
