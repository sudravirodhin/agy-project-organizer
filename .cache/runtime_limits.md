# Runtime Limits & Safety Invariants
Sources: `skills/agy-project-organizer/scripts/{audit_env,backup_restore,cli_sessions,stage_projects}.mjs`

## 1. Hard Context Budgets
| Limit | Value | Source Ref |
|---|---|---|
| Per-file rule cap | `24,000` chars | `audit_env.mjs:25` |
| Combined rules budget | `20,000` tokens (`~4 chars/tok`) | `audit_env.mjs:26` |
| Customizations budget (skills + MCP) | `20,000` tokens | `audit_env.mjs:27` |

## 2. File & Backup Safety Rules
- **Zero `rm` / `unlink` in backup/restore:** Move extra files to pre-restore backup dirs via `moveExtraFilesSafely` (`backup_restore.mjs:301`); never delete project JSONs destructively.
- **Keep `default-cli-project.json`:** `DEFAULT_CLI_FILENAME` (`backup_restore.mjs:24`) must stay intact unless explicitly overridden.
- **Label sanitization:** `validateLabel` (`backup_restore.mjs:32`) enforces `^[A-Za-z0-9._-]+$` to block path traversal.
- **Walk exclusions:** `SKIP_WALK_DIRS` (`audit_env.mjs:28`) skips `.cache`, `.git`, `node_modules`, build trees.

## 3. Session Migration & HTTP Transport
- **Idempotent vs mutating RPCs:** Only methods in `IDEMPOTENT_METHODS` (`cli_sessions.mjs:24`) may retry on transient socket drop (`isTransientConnectionDrop`); never retry `CreateConversation`.
- **Direct loopback HTTP:** `callConversationService` (`cli_sessions.mjs:177`) uses `agent: false` on `node:http` to bypass proxy env vars and normalizes `localhost` for loopback stability.
