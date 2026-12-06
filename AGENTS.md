# AGENTS.md — agy-project-organizer

Zero-dependency Node.js ESM (`>= 22.0.0`) Antigravity skill and toolkit to audit workspaces, stage Anchor-first sidebar project JSONs within token budgets, safely back up/restore `~/.gemini/config/projects/`, and migrate CLI Project sessions.

---

## 1. Token-Efficiency & Reuse Rules (PRIORITY #1)

1. **Read `.cache/` FIRST**: Open `.cache/codebase_index.md` (and `.cache/runtime_limits.md` when touching budgets, backups, or RPC transport) before scanning source files.
2. **Scope searches strictly**: Search inside `skills/`, `tools/`, `tests/`, and `.cache/`. `.ignore` excludes logs, dependencies, and artifacts.
3. **Read targeted line ranges**: Use `sym:Line` pointers from `.cache/codebase_index.md` instead of loading large scripts (`audit_env.mjs`, `cli_sessions.mjs`) whole.
4. **Reuse Before Creating**: Check **Shared Helpers** (`skills/agy-project-organizer/scripts/_common.mjs`) in `.cache/codebase_index.md` before writing path, JSON, git, concurrency, or CLI flag helpers.
5. **Batch parallel calls**: Group independent searches, reads, and edits cleanly; never repeat unchanged reads.
6. **Refresh cache after source edits**: Run `node tools/refresh_cache.mjs` (or `npm run cache:refresh`). Update `.cache/runtime_limits.md` if hard budgets or safety invariants change.

## 2. Cache Index

| Cache File | Purpose | Open When |
|---|---|---|
| `.cache/codebase_index.md` | Module map, exports (`sym:Line`), **Shared Helpers**, **Duplicate Radar** | **Start of every code/audit task** |
| `.cache/runtime_limits.md` | Context budgets, zero-`rm` backup rules, RPC retry safety | Before editing budgets, backups, staging, or session migration |

## 3. Build, Verify & Constraints

- **Verify**: `node --test tests/*.test.mjs`
- **Hard Constraints**:
  - Zero external npm dependencies; pure Node.js ESM (`>= 22.0.0`), cross-platform (Linux, macOS, WSL, Windows).
  - Never use `rm` / `unlink` for backup/restore cleanup — move superseded files to timestamped backup dirs (`moveExtraFilesSafely`).
  - Keep `default-cli-project.json` intact and never retry non-idempotent `CreateConversation` RPCs on socket drops.
  - Never commit AI watermarks, private paths, or company-specific strings.
