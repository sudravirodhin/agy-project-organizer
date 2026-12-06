# agy-project-organizer

Cross-platform (**Linux, macOS, WSL, and Windows**) Antigravity skill/plugin and zero-dependency Node.js ESM (`>= 22`) toolkit to audit workspaces, group flat repositories into budget-safe **Anchor-first** projects for the `antigravity.google.com` sidebar, safely back up and roll back `~/.gemini/config/projects/*.json` without `rm`, and transition legacy `CLI Project` threads cleanly.

## Prerequisite / Recommended Companion: `agy-rc-restart`

> **Recommended Companion:** **[`sudravirodhin/agy-rc-restart`](https://github.com/sudravirodhin/agy-rc-restart)**  
> Antigravity's built-in Web UI updater now covers routine `agy` CLI updates, while `agy-rc-restart` remains essential alongside `agy-project-organizer`: whenever you install newly staged project JSONs into `~/.gemini/config/projects/` or roll back a backup, the Antigravity Remote Control daemon must be restarted so `antigravity.google.com` refreshes your project sidebar. Calling `agy remote-control stop` directly inside an agent session kills the calling turn mid-flight—so `agy-project-organizer` relies on `agy-rc-restart --reload-only --delay 5` (alias `--no-update`) for safe detached reloads on both Unix (`systemd-run --user` / `setsid` / `nohup`) and Windows (headless Session-0 `S4U` Scheduled Task / detached CIM-WMI).
>
> **Fallback if `agy-rc-restart` is not installed:** Stop and start Remote Control manually from a separate interactive shell (`agy remote-control stop && agy remote-control start` on POSIX, or `agy remote-control stop; agy remote-control start` on Windows).

## Features

1. **Environment & Budget Audit (`audit_env.mjs`)**
   - Inventories workspace repos, git default branches, unborn repos (`git init` with no commits), symlink aliases, and existing `~/.gemini/config/projects/*.json` entries (supporting both POSIX `file:///...` and Windows `file:///c%3A/...` / UNC URIs).
   - Calculates Antigravity's `24,000`-byte per-file rule cap, `20,000`-token rules budget (including global/plugin rules), and `20,000`-token customization budget.
   - Flags `CLAUDE.md`-only repos (not auto-loaded by Antigravity), broken `.agents` symlinks, and `--exclude` / `--extra-dir` slices for multi-root setups.
2. **Anchor-First Project Staging (`stage_projects.mjs`)**
   - Places your chosen **Anchor Folder** (`cwd` / resource `#0`) first in each project, validates branches, handles unborn git repos gracefully, supports per-project `"anchor": false` and `"settings"`, and refuses to write directly into live `~/.gemini/config/projects/`.
3. **Non-Destructive Backup & Rollback (`backup_restore.mjs`)**
   - Dry-run by default; requires `--yes` to mutate.
   - Never deletes files (`rm`/`unlink` are never called): `restore --yes` moves any extra newly created `<uuid>.json` files into a `pre-restore-<timestamp>/` safety snapshot and refuses backups missing `default-cli-project.json`.
4. **CLI Project Session Transitions (`cli_sessions.mjs`)**
   - `list`, `migrate`, `rename`, `pin`/`unpin`, and `archive`/`unarchive` over Antigravity's local `ConversationService`.
   - `migrate` requires `--model <model-id>` (from `agy models`), performs a read-only `transcript.jsonl` handoff to reset context bloat, preserves pin/star annotations, and skips pinned conversations during `archive` unless `--allow-pinned` is passed.

## Installation

### Option 1 — Antigravity Plugin

```bash
agy plugin install https://github.com/sudravirodhin/agy-project-organizer
```

### Option 2 — Global Skill or Anchor Repo Skill

**Linux / macOS / WSL:**
```bash
git clone https://github.com/sudravirodhin/agy-project-organizer.git
cd agy-project-organizer
./install.sh                    # installs to ~/.gemini/config/skills/agy-project-organizer
# Or inside your Anchor/workbench repo:
# ./install.sh --anchor-repo /path/to/workbench
```

**Windows (PowerShell):**
```powershell
git clone https://github.com/sudravirodhin/agy-project-organizer.git
cd agy-project-organizer
.\install.ps1                   # installs to ~\.gemini\config\skills\agy-project-organizer
# Or inside your Anchor/workbench repo:
# .\install.ps1 -AnchorRepo C:\path\to\workbench
```

Both installers also accept `--install-plugin` / `-InstallPlugin` and `--dry-run` / `-DryRun`.

## Quick Start

> All helper scripts use zero external dependencies and run identically via `node` across POSIX and Windows.

```bash
# 1. Audit workspace repos, rules ceiling, and existing projects
node skills/agy-project-organizer/scripts/audit_env.mjs --workspace-root ~/workspace --anchor workbench

# 2. Take a verified pre-change snapshot
node skills/agy-project-organizer/scripts/backup_restore.mjs backup --label pre-reorg --yes

# 3. Stage & validate grouped project JSONs into a scratch directory
node skills/agy-project-organizer/scripts/stage_projects.mjs \
  --spec /tmp/projects-spec.json \
  --out /tmp/agy-projects-staged \
  --workspace-root ~/workspace \
  --anchor workbench

# 4. Copy staged *.json into ~/.gemini/config/projects/ and reload safely via agy-rc-restart
agy-rc-restart --reload-only --delay 5    # alias: --no-update --delay 5

# 5. Inspect CLI Project threads & preview a migration
agy models
node skills/agy-project-organizer/scripts/cli_sessions.mjs list --project-id default-cli-project
node skills/agy-project-organizer/scripts/cli_sessions.mjs migrate <conv-id> --target-project <uuid-or-name> --model <model-id>
```

## Platform Support

- **Node.js `>= 22.0.0` built-ins only** (zero external `npm` dependencies, ESM `.mjs`).
- Tested on **Linux** and **Windows 11** (including Windows drive URI encoding, UNC paths, UTF-8 console output, and `127.0.0.1` loopback handling). Compatible with macOS and WSL.

## Running Tests

```bash
node --test tests/*.test.mjs
```

---

## Development Methodology & AI Disclosure

> **Disclosure — AI-Assisted Development:**  
> AI / LLMs were used in the development of this tool. I'm a developer by trade and worked on this with an LLM in my free time alongside testing and polish. Included here for transparency — the full skill definition, scripts, reference docs, and tests are open to inspect.
