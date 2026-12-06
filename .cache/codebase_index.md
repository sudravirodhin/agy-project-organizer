# Codebase Index
Auto-generated map of `6` source files (3,462 LOC). Read target `sym:Line` slices instead of whole files; reuse **Shared Helpers** before adding new utilities.

## 1. Shared Helpers & Canonical Utilities
- `skills/agy-project-organizer/scripts/_common.mjs` (291L): `DEFAULT_PROJECTS_DIR:9`, `CliUsageError:15`, `isPlainObject:32`, `expandPath:42`, `normReal:58`, `quoteCmdArg:91`, `readJsonFile:104`, `writeJsonPretty:119`, `formatTimestampLocal:129`, `runGitSync:148`, `runGitAsync:175`, `mapWithConcurrency:203`, `parseCliFlags:232`

## 2. Duplicate Symbol Radar (Consolidation Candidates)
- `parseArgs` (4x): `skills/agy-project-organizer/scripts/audit_env.mjs:1017`, `skills/agy-project-organizer/scripts/backup_restore.mjs:424`, `skills/agy-project-organizer/scripts/cli_sessions.mjs:728`, `skills/agy-project-organizer/scripts/stage_projects.mjs:525`

## 3. Module Map
- `skills/agy-project-organizer/scripts/_common.mjs` (291L): `DEFAULT_PROJECTS_DIR:9`, `CliUsageError:15`, `isPlainObject:32`, `expandPath:42`, `normReal:58`, `quoteCmdArg:91`, `readJsonFile:104`, `writeJsonPretty:119`, `formatTimestampLocal:129`, `runGitSync:148`, `runGitAsync:175`, `mapWithConcurrency:203`, `parseCliFlags:232`
- `skills/agy-project-organizer/scripts/audit_env.mjs` (1082L): `PER_FILE_RULE_CAP:25`, `RULES_TOKEN_BUDGET:26`, `CUSTOMIZATION_TOKEN_BUDGET:27`, `SKIP_WALK_DIRS:28`, `fileUriToPath:49`, `stripYamlQuotes:88`, `parseFrontmatter:104`, `parseSkillIndexBytes:171`, `hasGitMarker:197`, `buildGitResult:215`, `detectGitInfo:249`, `detectGitInfoAsync:275`, `statRegularFile:312`, `isExistingDir:326`, `isWithinReal:340`, `scanDotAgentsCustomizations:351`, `measureRepo:416`, `measureSkillsDir:515`, `measureGlobalFloor:536`, `computeProjectBudget:627` *(+5)*
- `skills/agy-project-organizer/scripts/backup_restore.mjs` (519L): `DEFAULT_BACKUP_ROOT:24`, `DEFAULT_CLI_FILENAME:25`, `LABEL_RE:26`, `validateLabel:33`, `listJsonFiles:46`, `uniqueDirPath:59`, `resolveBackupDir:74`, `readJsonSummary:91`, `verifyJsonObjectDirectory:115`, `copyAndVerifyJsonSet:137`, `cmdBackup:180`, `cmdListBackups:245`, `moveExtraFilesSafely:302`, `cmdRestore:329`, `parseArgs:424`, `main:487`
- `skills/agy-project-organizer/scripts/cli_sessions.mjs` (923L): `DEFAULT_TIMEOUT:23`, `IDEMPOTENT_METHODS:25`, `closeHttpAgent:36`, `parseLsAddress:47`, `isTransientConnectionDrop:66`, `sendSingleRpcRequest:87`, `callConversationService:178`, `loadTargetProjects:213`, `resolveTargetProject:243`, `getTranscriptPath:273`, `buildMigrationPrompt:292`, `listAllConversations:316`, `cmdList:366`, `updateAnnotationFlag:441`, `cmdRename:525`, `cmdMigrate:561`, `parseArgs:728`, `main:844`
- `skills/agy-project-organizer/scripts/stage_projects.mjs` (583L): `pathToFileUri:38`, `resolveAnchorPath:87`, `verifyGitBranch:111`, `normalizeResource:165`, `assertSafeStagingDir:278`, `stageProjects:310`, `parseArgs:525`, `main:555`
- `tools/refresh_cache.mjs` (64L): `resolveGenerator:14`
