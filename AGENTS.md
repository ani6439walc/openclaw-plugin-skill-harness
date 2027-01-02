# Repository Guidelines

## Project Structure & Module Organization

This repository packages the `skill-harness` OpenClaw plugin. The SDK entry and adapter live in `src/index.ts` and `src/api.ts`. Tests are colocated as `*.test.ts`. Build output lives in `dist/` with the entry at `dist/index.js` and without source maps.

| Source                                                                             | Responsibility                                                                 |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `src/index.ts`, `src/api.ts`, `src/plugin.ts`                                      | SDK entry, registration, authoritative live configuration and disposal.        |
| `src/config.ts`, `src/types.ts`, `openclaw.plugin.json`                            | Runtime defaults and public configuration.                                     |
| `src/hooks/index.ts`                                                               | Assembles hook handlers and instance-owned resources.                          |
| `src/hooks/prompt-hooks.ts`, `pending-native-run.ts`, `resolve-associated-turn.ts` | Prompt admission, identity, fencing and Context Engine integration.            |
| `src/hooks/routing-pipeline.ts`, `working-set.ts`                                  | Dynamic retrieval and selection, and static prompt guidance.                   |
| `src/hooks/tool-lifecycle.ts`, `turn-finalization.ts`                              | Tool observations, fallback checkpoints, settled turns, statistics and Review. |
| `src/classification/`                                                              | Conversation sanitization, prompt rendering and host Decision calls.           |
| `src/skills/`, `src/qmd/`                                                          | Visible skill roots, tools and shared skill indexes.                           |
| `src/skills/relation-graph.ts`, `relation-sources.ts`, `related.ts`                | Graph replay, stable identities and bounded relation expansion.                |
| `src/session/`, `src/stats/`, `src/review/`                                        | Session evidence, skill usage and background relation Review.                  |

## Upstream tracking & provenance

Skill Harness is an original standalone plugin with no upstream plugin fork.
The package compatibility pins and development checks target the [OpenClaw `2026.12.27` SDK](https://github.com/openclaw/openclaw/tree/b93f6a2acf78c6d9ade22814545d6303f463cdae/src/plugin-sdk).
Its managed QMD indexes use the project-maintained `@wei840222/qmd` package
pinned to `2026.11.10` in `package.json`. The
[npm release metadata](https://registry.npmjs.org/@wei840222%2Fqmd/2026.11.10)
identifies the public source repository as [`wei840222/qmd`](https://github.com/wei840222/qmd)
and the source commit as [`8794e852212b230f64d429bb80012b98e30c4bc7`](https://github.com/wei840222/qmd/commit/8794e852212b230f64d429bb80012b98e30c4bc7).

The 2026-12-23 upstream check found `2026.11.10` is still the latest release.
The newer [source commit](https://github.com/wei840222/qmd/commit/cabc1594a904)
changes MCP HTTP streaming. Skill Harness uses the library API.

1. On each OpenClaw or Skill Harness upgrade, check `@wei840222/qmd` and its
   source repository for new package versions or commits.
2. Review any updates against the recorded source commit using commit diffs or
   changelogs.
3. Port any new behavior or fixes this plugin needs.
4. Update this guide's recorded QMD version or commit in the same change or PR.
   Update the README too wherever it records that baseline.

## Build, Test, and Development Commands

Use the pnpm release declared by `package.json#packageManager`. This field is the
single version source for local development and `pnpm/action-setup`; update it
instead of duplicating a version in workflow YAML.

- `pnpm install --frozen-lockfile`: install dependencies.
- `pnpm run typecheck`: check TypeScript without emitting.
- `pnpm run test` runs Vitest serially with `--maxWorkers=1 --no-file-parallelism`.
- `pnpm run build` prunes `dist/` and compiles ESM and declarations.
- `pnpm run test:plugin-loader` verifies the built entry loads.
- `pnpm run format` formats the repository.
- `pnpm exec prettier --check .` checks formatting, including both contributor documents.
- `pnpm pack --dry-run` checks the package contents.

Use Node.js 26.12.1 or later. CI uses Node.js 26 and reads pnpm's version from `package.json#packageManager`.

## Coding Style & Naming Conventions

Use strict TypeScript, ESM imports, two-space indentation, and `.js` extensions in relative imports. Use `camelCase` for values/functions, `PascalCase` for types/classes, and descriptive kebab-case filenames. Prefer `interface` for object shapes and `type` for unions; use `import type` for type-only imports. Treat external input as `unknown` and narrow it instead of using `any`. Keep modules domain-focused and runtime boundaries fail-open. Let Prettier define layout. Python uses four-space indentation and `snake_case`.

## Testing Guidelines

Use Vitest globals in colocated `<module>.test.ts` files. Cover contracts, failures, and boundary validation; no numeric coverage target exists. Behavioral changes require focused regressions. Before handoff, run typecheck, tests, and build; package-facing changes also require loader and dry-pack checks.

Plugin fixtures must collect every instance's lifecycle disposal callback,
including callbacks observed through test-specific lifecycle spies. Await all
disposals before removing temporary roots or restoring mocks and clocks. Assert
zero fake timers before restoring real timers; do not use `clearAllTimers()` to
hide workers from earlier fixtures that can still schedule retries.

## Runtime & Agent-Specific Rules

Keep live sessions, skill indexes, relation graphs, Review logs and statistics under the private plugin data root. Exclude production data from commits and packages.

`src/hooks/turn-context-registry.ts` shares the v1 registration contract with
Context Engine and Hindsight Memory. Each contributor ID has a stack of active
registrations. Disposal removes only the owning registration. Removing an entry
below the top keeps the current contributor active. Only removing the top can
restore the next still-registered contributor. An entry removed earlier stays
removed when the top is later removed.

The strict public manifest requires `qmd.embedding.model` and `qmd.expansion.model`. The optional `qmd.jev` object requires a nonempty `model` when supplied and accepts `baseUrl` and `apiKey`. Selection uses `routing.timeoutMs` (default 5,000 ms, host capped at 30,000 ms). Candidate searches have a separate budget and default to `qmd.timeoutMs`.

The gate and selector use `api.runtime.decisions.evaluate()`. Resolve the agent's host `decisionModel`, then `agents.defaults.decisionModel`. An explicit empty or whitespace-only agent string suppresses the default and skips dynamic routing. Absent, null or non-string agent values allow inheritance. Every Decision request carries the owning `agentId` and the public batch options. Scope uses only `routing.scope.agents` and `chatTypes`. When the SDK supplies a current configuration, use that plugin object directly so removed optional fields stay removed.

Skills and bounded relations share one full evaluation per eligible turn; hook rebuilds share that turn's in-flight/terminal result, including failures and cancellation. Empty candidate pools skip client creation and credential resolution. Validate the full batch (256 questions, 1 MiB JSON, 20,000 nodes, depth 32); reject unsupported input without truncating candidates or splitting requests. Deadlines and lifecycle shutdown abort selection and drain accepted work. Preserve hook/turn/generation checks before mutation; diagnostic strings expose only fixed routes/reasons/codes and aggregate counts/timing.

`routing.decision` defaults to disabled. Apply its `minChars` floor before shared dynamic work when enabled and keep the gate inside the shared turn result before the pipeline starts. Reuse the sanitized user and assistant conversation from `buildConversationContext()`, which follows `routing.queryMode` and the per-role `routing.contextWindow` in `recent` mode. Cap the latest request at 4,000 UTF-16 code units. Drop a trailing user turn that matches the current request, then retain the newest contiguous tail up to 20 turns, 1,000 UTF-16 code units per turn, and 12,000 total. Enforce these bounds in `full` mode and for larger recent windows. Omit `recent_turns` when the tail is empty, including in `message` mode.

The gate has its own deadline and uses the public Decision `assertCurrent` callback to fence dispatch and completion. A local deadline or host `deadline` yields `timeout`. Other host unavailability or a missing host model yields `unavailable`. Malformed answers yield `invalid` and non-cancellation errors yield `error`. Each fallback uses `minTriggerChars`. Parent cancellation, a stale hook/turn, or a host `AbortError` before the local deadline ends dynamic work.

Publish gate telemetry as `skill-harness.pipeline` on `plugin:skill-harness`. For eligible tracked nonblank turns with a positive injection limit, emit `pipeline/skipped` below the active length floor using `below_min_chars` or `below_min_trigger_chars`. An evaluated gate emits `decision/started` and, once current-turn checks pass, `decision/completed` for admission or `pipeline/skipped` for rejection. Score outcomes carry the validated probability and threshold. Fallbacks carry the fixed `decisionReason` and elapsed time. Gate skips preserve static guidance and ordinary turn tracking without discovery or routing-field writes. Keep request text, skill paths and raw errors out of events, and omit terminal gate outcomes on cancellation.

`qmd.jev` configures only QMD. Preserve provider/model, provider-catalog, environment and supported SecretRef resolution. `buildStoreModels()` consumes resolved QMD configuration. Changing connection settings drains and reopens stores. Managed searches retain `rerank: false` and use `qmd.expansion` for expansion. QMD's native Jev expansion compatibility and `TYPESAFE_*` environment sources remain available when `qmd.jev` is omitted.

Routing and `skill_search` share typo-aware name matching (strip URLs before tokenization) and weighted RRF over name matches and QMD metadata, body and reference hits. Use `skills.search.nameMatch` and `skills.search.collectionWeights` for both entry points. Routing asks QMD for up to five times `routing.skills.search.limit` and applies `routing.skills.search.minCandidateScore` (default 0.6) to QMD semantic scores before fusion. Expand the visible candidates from those original hits using bounded graph relations. Score the candidates once through the selected adapter, retain visible names that meet the relevance threshold, sort by score with UTF-16 name order for ties, and cap the result at `routing.skills.search.limit`. A zero limit skips dynamic discovery. Failed selection leaves static working-set guidance available.

Do not use OpenClaw core's reserved `<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>` delimiters in plugin prompt output as core runtime logic strips them from visible turns; these delimiters are sanitizer-only input boundaries.

The managed skill index lives under `dataRoot/qmd/skills/`. `review.enabled` controls automatic relation checks and defaults to false. `review.triggers.relationHealthCheck.everyTurns` is the only cadence setting (default 10). Count distinct completed turns per session with a final skill recommendation or successful load. A qualifying turn increments the count once even with multiple skills or repeated finalization. A turn without skills leaves the count unchanged.

`stats.json` v8 retains per-skill usage, recommendation and adoption totals, last use time, seven UTC date buckets and 90 days of deduplication receipts. Derive adoption rate on read. Read v7 totals, `daily.*.skills` and `processedEvents` in place. The first accepted write migrates them under a file lock. Warn and preserve unsupported or damaged files. Cache parsed usage reads by filesystem mtime and size.

Session, statistics and Review JSON use atomic writes in mode `0600`. Tool parameters are allowlisted. Omit the `url` and `urls` fields entirely, and omit other values with credential patterns before truncating to 500 characters. Apply the same policy before staging and at the persistence boundary. Tool and load observations accumulate in memory until a checkpoint or settlement. Session closure checkpoints with a 250 ms lock budget and retries lock contention up to three times in the owning instance. Shutdown cancels pending retry timers, drains in-flight checkpoints and attempts a final bounded checkpoint for closed sessions with pending evidence before disposing the tracker. The tracker keeps 16 completed history turns and protects pending evidence during cache eviction.

Prompt injection follows a compact attribute layout to minimize prompt tokens:

- Plugin-owned `skills.workingSet` is the only static working-set source: `agents.<id>` precedes `defaults`, then workspace-only and workshop-only skills append in that order, controlled independently by `includeWorkspaceSkills` and `includeWorkshopSkills` (both default `true`). These flags affect automatic prompt additions, not discovery or explicitly named skills. When `skills.suppressNativeSkillPrompt` is enabled (default `true`), the plugin idempotently ensures `agents.defaults.skills` is `[]` and removes `agents.entries.*.skills` in `openclaw.json` on startup to suppress OpenClaw core's native automatic skill prompt without infinite reload loops; otherwise those lists are not a static source and are not normalized. Independently, `skills.suppressNativeExtraDirs` defaults to `true` and clears `skills.load.extraDirs`; use `skills.sharedRoots` for intentionally shared directories. Startup normalization belongs only to full registration and must stay idempotent. Static prompt injection uses `### Working set skills`, filters unavailable names, and never renders paths.
- Dynamic context follows the turn timestamp with blank-line separation. When skills qualify, emit the advisory header from `src/constants.ts` inside `<skill_harness_plugin>`. It identifies advisory content and names `skill_view`.
- Render each skill as `- name: description` or `- name` when the description is empty. Indent relevant relations under the skill as `- relation (type, from -> to): reason` and omit the colon when the reason is empty. Flatten whitespace and escape `&`, `<` and `>` in every interpolated field. When no skills qualify, omit the dynamic block.
- Static context uses `### Working set skills`, followed by `When relevant, load with skill_view before proceeding:` and the same skill list. Never emit `<path>` elements; agents query paths and contents through `skill_list` and `skill_view`.
- QMD model configuration supports `provider/model` syntax to auto-resolve `baseUrl` and `apiKey`; `embedding.dimension` defaults to `1536`.

Skill root precedence is workshop → workspace → project `.agents/skills` → personal `.agents/skills` → managed → configured shared roots → plugin links → native bundled. Low-level callers may explicitly supply a final package fallback root; this plugin registers none. Resolve each name to its winning root before filtering automatic workspace/workshop additions. A disabled workshop winner must not fall back to a same-name workspace skill; explicit working sets still select the winner. Preserve explicit → workspace → workshop display order. Never use another agent's workspace/workshop as a shared root implicitly.

Keep the [tool contracts](#detailed-tool-contracts) aligned with `src/skills/tools.ts` and `src/skills/files.ts`.

Full registration owns skill index refreshes and native-config normalization. A search that detects a stale catalog fingerprint rejects the published index and queues one rebuild for the visible catalog, even when periodic refresh is disabled. Require a complete skill scan for QMD search, recovery, and scheduled publication. Missing optional roots and complete empty catalogs are valid. Filesystem scan failures leave the published mapping intact and must not enter the successful scan cache. Unexpected native bundled-root probe errors make the scan incomplete; retry the probe on the next scan. Discovery opens published indexes read-only and also rejects stale mappings. Preserve stable index identity across captured plugin generations. On disposal, stop refresh timers, cancel Review scheduling, drain active work and close the index.

Capture the owning instance's public `api.lifecycle.runInBackgroundContext`
when installing background resources, and use it again for each timer callback.
Return the callback's asynchronous work to the host so it remains instance-owned;
never inspect private OpenClaw globals or manually exit host AsyncLocalStorage.
Stop background admission and cancel pending work on `gateway_stop` and lifecycle
disposal, propagate abort signals, and await active work before closing indexes.
Gateway admission remains authoritative during restart draining; handle its
rejection without probing private drain-state fields.

Conversation sanitization is a compatibility boundary for input, not a prompt-output format. It removes the current OpenClaw timestamp plus `Conversation info: ⟦openclaw:ctx⟧` fenced JSON envelope, `Sender (untrusted metadata)` metadata, Skill Harness routing blocks, active-memory blocks, assembled-context wrappers, and OpenClaw internal runtime delimiters before recent-turn extraction. A user entry containing only runtime metadata sanitizes to empty; inter-session or internal task-completion user entries also suppress their following assistant payload. External user and assistant messages remain role-tagged. Invalid session records are rejected on load without migration; turns persist top-level `matchedSkills`, `confidence`, and `inputSkillDiscovery`. Empty selections still represent routed turns for statistics. Review cadence counts completed turns with final recommended skills or successfully loaded skills.

Production JSON I/O should use `readJsonFile()`, `writeJsonAtomic()`, or `safeWriteJson()` from `src/file-utils.ts`; do not recreate parsing or atomic-write behavior. Keep `src/plugin.ts` thin and place behavior in its owning domain. Verify uncertain OpenClaw SDK imports, hook payloads, and APIs against the installed package rather than guessing. Typecheck and unit tests do not prove that a running Gateway loaded the plugin; runtime claims require OpenClaw runtime inspection.

## Commit & Pull Request Guidelines

Use imperative Conventional Commit subjects such as `feat:`, `fix:`, `refactor:`, `test:`, or `docs:`, optionally scoped (`feat(qmd):`). Pull requests should explain behavior, risks, configuration/runtime impact, verification, and linked issues. Public behavior changes must update `README.md` and, when applicable, `openclaw.plugin.json`; update this guide when runtime or build workflows change.

## Reliability boundaries

For skill index format changes, preserve the database and WAL/SHM, agent mappings, metadata and leases in a consistent offline backup before rollout. Restore the compatible backup if rollback requires an older vector layout. Open skill stores with the complete snapshot collection definitions. Keep read-only discovery separate from full-registration writes.

Entire skill directories may be symlinks outside the workspace. Use `src/skills/paths.ts` to confine main/support file reads, listings, and QMD snapshots to `realpath(skillDir)`. Allow internal links; reject external, broken, cyclic, and non-regular file targets. For `skill_view` companion files, apply the skill’s root and nested `.gitignore` rules to both requested and resolved paths. Prune ignored directories, hidden names, and runtime artifacts during traversal.

Register the prompt hook with the schema maximum of 151,500 ms. The routing budget includes the gate deadline (up to 30,000 ms) when the gate is enabled and the skill limit is positive. Start a separate pipeline deadline after admission with the full search budget, selector's `routing.timeoutMs`, and 1,500 ms of overhead. Default totals are 21,500 ms with the gate disabled and 23,000 ms with it enabled. Local timeout preserves completed static context. Check host `hookInvocation.assertActive()` and turn identity after asynchronous work and before mutations; stale work must not persist successful injection or duplicate terminal events.

Keep managed lexical updates off the Gateway event loop. Ship the compiled worker next to its caller. Pass the database path and snapshot collections for refresh, or the database path and migration mode for a layout-only upgrade. Allowlist basic runtime variables and QMD's SQLite busy timeout in the worker environment. Keep model credentials in the owning instance. Verify the QMD lexical diagnostics before reporting refresh success, close the store, then notify the parent and close the message port. Accept the explicit Jieba-unavailable fallback if the character index is ready. Preserve the update error if closing also fails. Stop admission by canceling build-lock waits and giving active index workers up to 15 seconds to finish. An explicit forced abort or an expired shutdown grace terminates the worker. After the worker reports completion, use an unref'ed one-second exit grace. Hold the build lock and lifetime lease until the worker exits. Persist lexical readiness only after successful exit and live admission. Final snapshot readiness also requires successful embedding verification. Injected store factories own their update behavior.

When building a fresh or `building` catalog fingerprint without a forced embedding rebuild (never into an already-`ready` target), the parent acquires temporary GC donor leases (`markReferenced: false`, preserving `orphanSince` retention timestamps) on up to eight candidate existing index databases (preferring the transitioning agent's previous fingerprint and ready sibling indexes), passes their paths and non-secret embedding identity settings (`baseUrl`, `model`, `dimension` — no API keys) to the worker, and releases those leases after the worker exits. Before `store.embed()`, the owning instance purges all provenance for forced/mismatched rebuilds (and snapshots pre-existing reusable hashes by fingerprint on non-force mismatch resumes) and purges orphaned (zero reusable chunk) or mixed-title partial provenance rows so overlapping donor reads, throws, or shutdown/admission-stop aborts cannot observe stale titles; after `store.embed()` returns (skipped if admission stopped or shutdown aborted), it records `(hash, model, embed_fingerprint) -> title` provenance (`skill_harness_vector_provenance`) matching QMD's exact `extractTitle(body, MIN(path))` embed input strictly for hashes proven newly embedded and complete (`content_vectors` + `vector_rows`) during that run, leaving retained pre-existing chunks (such as on interrupted endpoint rollbacks) without provenance so downstream targets decline unproven reuse. After `store.update()` passes lexical checks, `src/qmd/vector-seed.ts` reads each candidate donor within a single read-only SQLite snapshot (`BEGIN DEFERRED`), copies matching `(hash, model, embed_fingerprint, dimension)` vector chunks and propagates provenance strictly for active target documents whose recorded donor embed-time title provenance matches the target's `extractTitle(body, MIN(path))` (declining reuse for legacy donors lacking provenance or stale titles after in-place edits), leaves target `embedding_index_state` at `building` (never `ready`), and fails open to full embedding when a source is missing, locked, corrupt, or incompatible.

Coalesce unchanged-metadata schedules while a refresh is already running: `scheduleLocked()` triggers `startRefresh(state)` without awaiting it inside a second `runInBackgroundContext` call (preventing retained call stacking across repeated ticks) and sets a single coalesced `recheckAfterRefresh` flag so one follow-up `reuseSnapshot()` freshness check runs after a successful pass even when periodic polling is disabled. Failed or incomplete refreshes (`EMBEDDING_INCOMPLETE`, lock contention, or provider errors) exit `startRefresh()` and hand off to `retryTimer` instead of chaining immediately in `do...while`; embed-only retries track `pendingLexicalConnection` separately from the last completed connection so an unchanged `lexicalReady` snapshot skips redundant lexical reindexing and preserves `lexicalGeneration` across retries even after connection rotation. On shutdown/disposal (`refreshSignal` abort), close the active embedding writer so QMD aborts in-flight HTTP requests; note that OpenClaw `2026.12.18` waits for `ordinaryCallCount === 0` (including `runInBackgroundContext` calls) before invoking `gateway_stop`/`onDispose` during hot-reload, and `@wei840222/qmd` `2026.11.10` `QMDStore.embed()` does not accept an `AbortSignal` or `maxDurationMs`. Incremental vector reuse substantially reduces embedding work for small catalog changes (verified in isolated mock benchmarks to complete well under 60 seconds), whereas production rebuild duration still depends on the number of newly changed chunks and remote embedding latency, and a cold full rebuild with no reusable vectors can still exceed 60 seconds on `2026.12.18`.

QMD 2026.11.10 tracks its internal CJK rebuild owner by process ID. Forced termination can leave a build record that QMD reclaims only after the lease expires and the owner process exits. Reject and retry an incomplete lexical update even when the SDK update call returned normally.

Track QMD connection configuration separately from index fingerprints. Open native search connections with QMD's read-only option and keep the writable embedding store under the build lock after worker exit. Hide the legacy on-disk LLM cache from native readers with an empty connection-local view because the legacy keys omit endpoint URLs. Clear QMD's in-memory cache through the local reader after updates and on reader open. Persist a new lexical generation with each completed lexical update and preserve it through embedding and membership publication. A separate discovery reader compares the generation in its final mapping read before searching, and clears QMD's cache when the generation changes. QMD's cache generation checks fence outstanding fills, including from readers in a different plugin instance or process from the builder. Drain active searches before rotating the reader to current endpoints, credentials, expansion/Jev settings, or timeout. Block admissions during rotation and coalesce changes. Fail open if reopening fails. Keep comparison information in memory. Preserve embedding model/dimension invalidation and discovery's no-rebuild boundary.

Count adoption only from successful `skill_view` responses (complete JSON or host-truncated JSON prefixes that confirm top-level `success: true`, nonempty `name` and `content`, and no `error`, `file`/`file_path`, or `review_inspection` marker, cross-checked against call parameters and resolving truncated `path` from the prefix or visible skill catalog) or successful `read`/`exec` outputs with parseable frontmatter and a nonempty skill name. Exclude explicit errors, complete or truncated `success: false` / error payloads, companion-file reads, Review inspections, empty/unrecognizable output, short previews, and call-parameter-only inference; preserve same-turn deduplication at both hooks and session merge boundaries. Do not recalculate existing statistics; historical adoption can include old false positives.

Agents share a QMD snapshot only when the embedding model, dimension and complete catalog of exact skill names and resolved source paths match. Use the same snapshot segments in catalog signatures, document paths and hit attribution. Attribute hits by their published document path and reject unknown segments. Check the caller's currently visible catalog before using a published mapping. Reuse unchanged snapshots across restarts using the persisted content signature of skill and reference paths, sizes and mtimes. Before reusing an unchanged native snapshot, probe the vector layout read-only. For a pre-v2 database or one with a legacy vector table, repeat the check under the build lock and let the worker open QMD writable to migrate and verify the layout without updating documents or embedding. Preserve unchanged document mtimes. Exclude identity sidecars from reference indexing. Discovery reads current published snapshots without rebuilding them. Full registration builds the new catalog layout after upgrade, and existing index garbage collection retires unreferenced snapshots.

Skill-index GC is full-registration-only and shares the existing QMD refresh cadence. Catalog operations queue FIFO per coordinator before the one-second external lock wait. Zero-wait maintenance skips a busy queue. Catalog locking must cover mapping writes, lease registration, and reclamation; per-instance lifetime pins protect stores through close, including discovery, build, search, embedding, and rotation. Preserve all referenced indexes. Track unreferenced/retired-agent grace in `qmd/skills/gc.json` (24 hours each), reset orphan age on mapping publication or lease acquisition, and reread mappings before deletion. Invalid mappings, unknown lease ownership, symlinks, or busy builds must prevent deletion. Retire agent mappings only from a complete current runtime registry, not stale registration data or query inactivity. Shared active references preserve indexes; do not delete sessions, stats, or Review state.

Close superseded stores after the last local agent reference and active work are gone, including when periodic maintenance is disabled. Release a lifetime lease only after its store closes successfully. A retired store close failure retains the store and lease, logs the failure, and retries with bounded backoff in the owning instance while unreferenced. Reassignment cancels retirement retries and re-arms any pending refresh backoff at its original deadline. Gateway stop and disposal cancel both kinds of retry timers and stop new index admission before waiting for the drain. Final index close awaits active closes. Grace periods start on the first maintenance observation. On a subsequent eligible pass, collect expired orphans and those outside the eight most recently observed unreferenced fingerprints, ordered by orphan timestamp with a fingerprint tie-breaker. Mappings, leases and build locks protect indexes regardless of age or count, so protected indexes can temporarily exceed the retention limit. Keep the catalog lock through asynchronous index deletion. `qmd.indexRefreshIntervalSeconds: 0` disables recurring maintenance, while startup maintenance remains enabled. Treat agent mappings, leases, and `gc.json` as managed runtime state, not disposable caches; no configuration/schema migration or telemetry reset is required for GC. Keep machine-specific deployment observations in private project notes, not repository documentation.

Discovery freshness belongs in the managed index search entrypoints so hooks and tools share the same behavior. Reread skill agent mappings and visible names on subsequent searches. Missing or invalid published state must fail open without a known-stale fallback; a later publication must recover in the same instance. Explicitly open discovery stores with `readOnly: true`; do not build, embed, publish mappings, or collect. Snapshot identity and visible names per acquired search operation. Reuse existing build/catalog locks and lifetime leases without nested catalog acquisition or holding catalog locks across store opening/model requests; drain operations before closing stores. Disposal must await discovery refresh/acquisition and retirement work.

Review schema rejection warnings expose issue paths, codes, counts and a coarse reason. Expand nested union issues to identify failing fields. Omit rejected values, raw replies and evidence text. The parent stamps the fixed `relation-health-check` trigger on accepted findings.

## Skill relation graph

Review may automatically create, update and delete both imported author relations
and its own relations in the private graph. Preserve author reasons/provenance on
import; subsequent Review revisions must preserve the original operations in
history rather than treating their current reason/type as immutable. Relation
inspection seeds are final `matchedSkills` union successfully loaded skills,
filtered to current visible winning identities. Count adoption only on successful loads. Use the relation-health cadence, one-hop evidence preparation with at most eight extra visible
skills, and at most eight ordered-pair changes per run.

The parent stages confined full `SKILL.md` snapshots (256 KiB per file, 2 MiB
total). Relation proposals must cite exact line ranges/quotes from both endpoints,
touch an original seed and stay inside the parent-admitted manifest. Skill content can
justify changes without an execution trial; recommendation/search scores or
co-loading alone cannot. Prefer specific documented types (`depends_on`,
`composes_with`, `specializes`, `conflicts_with`, `similar_to`) over generic
`related`, prioritize structural/workflow links (`depends_on`, `composes_with`,
`specializes`, `conflicts_with`) before `similar_to` during discovery, treat
`related` as a last resort, and upgrade overly broad existing `related` edges
when both endpoints support a narrower predicate. Require explicit necessity for
`depends_on` (do not stretch `composes_with` into `depends_on`); deletion requires
endpoint-document evidence of contradiction, duplication, supersession, or no
concrete documented workflow/structural/alternative link (such as wrong-target
matches, superficial keyword overlap, or unsupported imported reasons), never lack
of usage or search hits alone. Consolidate redundant bidirectional symmetric edges
(`similar_to`, `conflicts_with`, `related`) by updating one edge if needed and
deleting the redundant reverse edge, and fix reversed asymmetric edges
(`depends_on`, `specializes`) with `delete` + `create` (or `delete` + `update`
when the opposite edge already exists). Do not introduce confidence levels or
restore verification-status fields.

Prepare at most four existing-neighbor attempts, rotating a priority-sorted neighbor list (unreviewed `related` edges first, then other unreviewed imported edges, then already-reviewed edges, alphabetically within each tier) with a persisted cursor keyed by the captured seed-ID group, and reconcile the cursor offset in memory after applying Review changes so upgraded or deleted neighbors do not skip uninspected neighbors on the next run. Keep at most 256 cursor entries in `review.json`; advance only in the same locked atomic write as a new event. This rotates preparation, not proven model attention, and does not guarantee coverage when groups or catalogs change. Do not derive cursors from unbounded event history.

Discovery belongs to the reviewer: at most four `skill_search` calls per run, then `skill_view` admits chosen visible registered endpoints under the shared eight-extra-attempt budget. Preserve failed-attempt accounting, repeated-read snapshot identity, and 256 KiB/file plus 2 MiB aggregate evidence limits. Admission must serialize, check cancellation around I/O, and capture new pair revisions without refreshing previously observed pairs. Support files and ineligible reads are not relation evidence; unregistered skills inside the agent's known OpenClaw skill roots (`resolveSkillRoots`) are auto-registered into `sources.json`, while skills outside known roots remain ineligible without allocating identities.

Use public run `toolBindings` with only a structured-cloneable descriptor (version, random token, and exact agent/session identity). The host clones and fingerprints these values: never transport callback functions. Keep callbacks in a registry owned by one plugin registration and inject that same registry through hooks/runner and registered tools. Validate descriptor ownership and registry membership; reject unknown, cross-registration or closed bindings without a normal-tool fallback. Keep lifetime authority in the origin closure and close the registry during plugin disposal. Close admission and drain accepted work before validation or workspace cleanup. Review `skill_view` bypasses usage writes and emits leading `review_inspection: true` before `content` so adoption extraction rejects that marker even when hook payloads are truncated. Normal tool behavior remains unchanged. Do not depend on tool hooks receiving `toolBindings`.

Eligible runs require independent existing/discovery assessments consistent with proposed operations. Persist those assessments separately from publication receipts. Store preparation status, reasons, counts and bounded search counts. The writer accepts only strict schema-v9 Review logs and preserves unsupported or malformed files. See [runtime configuration and acceptance](#runtime-configuration-and-acceptance) for deployment validation.

Keep formal Review writes in the graph domain. Under the graph lock, recheck
current source bindings, visible winners, exact evidence bytes/fingerprints and
each targeted pair's latest operation revision, including absent/deleted targets.
Reject the complete graph batch on a conflict, but allow unrelated graph edits.
Publish by atomic replacement of unchanged old JSONL plus all new operations:
create uses `relate`, update uses `unrelate` plus `relate`, delete uses `unrelate`.
Operation-level `review` metadata retains batch/event/agent IDs, time, rationale,
exact evidence/digests and the previous relation. Retain imported `sourceGraphDigest`
on updates. Never compact Review history implicitly. Keep the history of reviewed ordered pairs, including tombstones. Validate the proposed batch against the staged manifest. The parent publishes the graph and retains the batch receipt through cancellation.

Existing author imports remain readable as private graph JSONL. The plugin includes runtime graph replay, source registration and automatic relation Review. Removing only `related-skills` preserves imported identities. Other evidence or source changes invalidate affected edges.

Relation expansion and relation scoring are always active when usable graph
evidence exists; there is no enable switch. Expand only outgoing declarations from the first
8 ranked original name/QMD candidates, one hop, round-robin, at most 2 new
skills per seed and 8 per turn. Count only newly added targets toward those limits.
Require current visible winning identities and a nonempty original reason.
Use canonicalIdentity() for graph/visibility lookups, expansion deduplication
and self comparisons; preserve original names in output.
Keep all original name and QMD hits. Pass at most 2 reasons of 500
code points per target to the existing single Decision call, described as
reference assertions.
Do not introduce hard dependency/conflict rules, fabricated retrieval scores,
new skill selection thresholds or fallback injection. `relatedCandidates` is optional
session/event diagnostics; `related-declared` injection contributes to pool
counts only, never QMD or collection attribution. Do not recalculate old stats.

Both expansion, relevance scoring, and resolved tool relation lists (`skill_view`, `skill_list`, `skill_search`) prioritize `depends_on`, `composes_with`,
`specializes`, `conflicts_with`, `similar_to`, and `related` in that order.
Unrecognized types rank last. Within the same type,
Review provenance comes before author imports and unspecified sources. Break
remaining ties with locale comparison of the neighbor name, direction, then
relation type. Apply this order within each resolved skill list, expansion seed, or scoring candidate
before enforcing its limits.

Collect relation relevance evidence independently
from candidate expansion: at most two incoming/outgoing relations per candidate,
16 questions total, distributed round-robin across candidates. Preserve the
original `from`/`to` and anchor each relation to the candidate being described.
Both endpoints require current visible winning
identities and a nonempty relation reason. Include each endpoint's name and
bounded description (1,000 code points) even if the other endpoint is not a
candidate. That background endpoint does not become a candidate, receive its own
skill question, or consume an injection slot. Reasons are bounded to 500 code
points. All six predicates remain unverified advisory evidence.

The Decision state carries `skill_candidates` with name, description, discovery sources and relation IDs. `skill_relation_evidence` provides the corresponding question ID (`relation_0`, etc.), anchor, direction and bounded endpoint evidence. Questions reference their state entries. Noncandidate endpoints provide background. Each skill receives its own independent selection score.

Score relation reference value for the current task in the existing single Decision
call, separately from skill relevance. Use the relation reason and both endpoint
descriptions; relation declarations remain unverified reference data, not instructions.
Do not score a relation as a prerequisite-verification or unmet-necessity test.
Keep skill candidate guidance and its no-co-loading boundary unchanged.
Render only relations scoring at least routing.skills.rerank.relatedRelevanceThreshold
(default 0.8, finite inclusive range 0–1) whose anchor survives
final skill selection, as escaped list items nested under that skill.
Use the same per-turn resolved threshold for hook injected flags and renderer
filtering; subsequent turns honor live updates without changing expansion or skill
selection. Zero does not bypass selected-anchor requirements.
Keep runtime/Zod defaults and the strict public manifest aligned.
Preserve direction, type and original reason; do not generate
reasons or imply verified prerequisites/order. Relation scores never boost skill
scores, routing confidence or injection capacity. Optional `relationDecisions`
session/event diagnostics retain evidence, score and final `injected` status;
background names are not injected/adopted skills and must not contribute to QMD
scores or collection counts. Local tests are not Gateway verification.

Stable relation identity uses `source_id` plus an immutable `skill_key`; it must
not include the current filesystem path or content fingerprint. GitHub source
IDs use `github:owner/repository`; self-hosted Git includes its host. Standalone
local collections receive one persistent `local:<UUID>` source ID through
explicit registration or automatic registration of known OpenClaw skill roots,
with mutable human labels kept separate. Placement
categories (`workshop`, `workspace`, `managed`, etc.) are not origin identity.
Known remote provenance survives local installation; unknown copies must not be
merged by name, matching contents or a guessed Git origin.

The private `skill-relations/sources.json` registry owns source-root bindings
and each immutable key's current name and relative `source_path` under that
registered root. Pure readers (`readRelationSources`, `resolveRelationSource`) do
not create UUIDs, bindings or sidecars. Full-registration skill refreshes and
Review preparation/admission with resolved known OpenClaw skill roots
(`resolveSkillRoots`) may auto-register unregistered valid skills under those
known roots via `ensureKnownRelationSources`, reusing each root's existing
`local:<UUID>` (or allocating one per root only on a fresh install or an
existing valid registry), parsing skill frontmatter as inert YAML only,
validating full eligibility before acquiring the lock so ineligible skills do
not create `skill-relations/`, never duplicating already-bound
physical files (such as `github:*` bindings or symlink aliases), never
overwriting/renaming/removing existing bindings, publishing `sources.json`
atomically with mode `0600` already set before rename, honoring cancellation
right before synchronous publication (including stop-owned cancellation on
`gateway_stop`), and failing closed on corrupt, symlinked, or missing-with-existing-graph
registries. Review distinguishes missing vs. invalid registry state up front
and reloads the registry after every successful sync (including concurrent
zero-write no-ops). Registration, explicit rebind/rename,
and graph publication share the graph lock; missing, invalid or ambiguous
bindings fail open without borrowing another source's relations. Only current
visible winning skills may resolve graph endpoints. Back up the registry with
graph/schema and preserve it during host moves; losing it does not authorize
regenerating local identities or guessing that matching names share lineage
(automatic bootstrap refuses to mint new local UUIDs when `sources.json` is
absent alongside an existing stable-ID `graph.jsonl`).
Removing a skill from a registration input does not delete its binding. Use explicit `removeKeys` to retire deleted source entries while preserving the collection ID and every remaining immutable key.

Runtime graph format v2 stores source identity and relative paths, plus each
relation's endpoint evidence fingerprints. Compare these against current
resolved endpoints; updating a node must not rewrite other edges' evidence.
Keep the existing normalized `SKILL.md` fingerprint recipe distinct from CLI
folder hashes. A mismatch disables the affected hint; restoring exactly the
same fingerprint permits the original evidence again. Reimport must recheck
source graph content and current endpoint identities before publication. Preserve
source reasons, labels and direction, without carrying old classification scores
onto changed evidence. Keep source identity bindings and endpoint evidence in the private runtime graph schema.

Stage and validate graph rebuilds before switching the formal graph, and retain a complete rollback backup. This does not reset sessions or statistics.

Keep graph implementation in `src/skills/relation-graph.ts`, source bindings in `relation-sources.ts`, and bounded routing expansion in
`related.ts`. Runtime tools never parse legacy declarations. Graph records use
five operations (create/update/delete/relate/unrelate), distinct from the six
relation labels.

Graph publication and plugin deployment are separate operations. Subsequent reads
refresh a changed graph; graph-backed tools and routing share the same graph.
Verify deployed behavior through the intended agent's actual Gateway tools:
`skill_view`, paginated `skill_list(show_related: true)`, and
`skill_search(show_related: true)`. Preserve original predicate direction for
incoming edges. Do not infer graph failure from an empty search result or infer
automatic expansion from tool success. Validate routing separately with an
eligible turn, optional related candidate diagnostics and final selections;
The selected Decision provider may reject any candidate. Do not modify live configuration for a read-only audit.

Graph node counts cover participating skills, not necessarily every visible
skill. Graphs, schemas, checkpoints and backups are private managed state outside
QMD GC/session cleanup; never delete them as disposable index caches. Keep
credentials in the execution environment or process memory and out of commands,
logs and artifacts. Record deployment-specific counts, paths, sample outcomes
and Gateway observations only in private project notes. Do not remove fork
metadata before verifying the formal graph through the invoking agent's tools.

## Detailed tool contracts

- **`skill_list`** lists visible skills with pagination. Optional inputs: `offset` (default `0`), `limit` (default `150`, capped at `500`), `show_stats` and `show_related` (both default `false`). Returns `{ success, total, count, offset, limit, has_more, next_offset?, skills }`. Each skill includes `name`, `description`, `source`, and `path`, with optional `usage_stats` and `related_skills` (sorted by relation priority).
- **`skill_search`** searches metadata, bodies, and references. Requires a non-empty `query` (trimmed and truncated to 1,000 Unicode code points). Optional inputs: `limit` (default `20`, capped at `100`), `show_evidence` (default `true`), `show_stats` (default `false`), and `show_related` (default `true`). Returns `{ success, query, total, count, limit, skills }`; each skill contains `name`, `description`, `source`, `score`, and requested optional evidence/statistics/relations. When `show_related` is `true`, each skill includes up to 3 top-ranked `related_skills` plus `related_skills_total` (use `skill_view` for the complete list); when `false`, both fields are omitted. Search results omit paths; use `skill_list` or `skill_view` for paths. Query expansion uses matched skill tokens only. If the index is unavailable, return name matches with `degraded: "index-unavailable"` or `success: false` when no name matches qualify.
- **`skill_view`** requires `name`; omit `file_path` to read `SKILL.md`. A relative `file_path` reads a companion file. The five standard `linked_files` groups retain their names, and `other` lists remaining companion files. A full skill response includes `success`, `name`, `description`, `path`, `skill_dir`, `content`, `linked_files`, usage statistics, all direct `related_skills` (sorted by relation priority), source, and readiness (`path` and `skill_dir` precede `content` so host truncation preserves them). A support-file response includes `success`, `name`, `file`, `content`, `file_type`, and `related_skills`.

## Relation Review execution

Require a valid finding or no-finding decision for the `relation-health-check` trigger. Positive findings have `targetKind: "skill-relation"` and a create, update or delete operation. Missing or malformed requested decisions reject the batch. For ready inspections require both existing and discovery assessments, consistent with the proposed operations. See [skill relation graph](#skill-relation-graph) for evidence admission, proposal validation and atomic publication.

Run in a temporary workspace with detached persistence and workspace-only file reads. The reviewer tool allowlist is `ls`, `read`, `skill_list`, `skill_search` and `skill_view`.

Review scheduling uses `IntentReviewScheduler` to debounce runs after a turn finishes (default 30-second idle delay). A new candidate for the same agent/session replaces the previous pending candidate and resets its timer, with pending entries capped by LRU eviction (default 32 sessions). Before executing, the scheduler checks if the system is actively processing embedded runs (`isSystemActive`); if busy or another Review is in flight, review is postponed by a 30-second retry delay. Each scheduler runs at most one Review at a time. Public lifecycle signals and `gateway_stop` cancel pending reviews and abort and await active Review work; Gateway admission remains authoritative during restart draining. Review runs execute through the owning instance's `runInBackgroundContext` with `sessionPersistence: "detached"`, and the host removes only the isolated temporary workspace in `finally` and does not explicitly call `deleteSession`.

## Usage and retention

A successful normal `skill_view` of the complete `SKILL.md` invokes the host's `runtime.skills.recordUsed()`, with `bundled` and `workspace` source categories. Companion files and isolated Review inspections do not record usage. A missing skill returns up to ten fuzzy-matched visible suggestions. Companion-file responses contain their relative file name and content without a main-document path.

Use private retained session evidence and `skill_list` / `skill_search` with `show_stats` to check recorded usage. Read Review receipts and graph history for publication evidence. Review v9 accepts and discards old `reviewedSkillEpochs`, `correctionGoal` and `suggestedChange` fields.

## Runtime configuration and acceptance

Keep lesser-used configuration aligned with `src/config.ts` and the manifest:
name matching defaults to `maxEditDistance: 2`, `minJaccardScore: 0.5`, and an
empty `genericTokens` list; generic tokens suppress only single-token automatic
matches. Recent context defaults to five turns and 1,000 characters per role.
Review model resolution is configured model → session model → agent primary →
configured fallback. Selection has no fallback retries. Review receipts
distinguish skipped preparations from completed events.

Before upgrading, remove the old plugin top-level `decisionModel` and
`routing.scope.allowedChatIds` and `routing.scope.deniedChatIds` keys.
Configure Decision models with host `agents.defaults.decisionModel` and
`agents.entries.<id>.decisionModel`. Recheck routing scope in an isolated
profile. Earlier releases enforced chat-ID allowlists and denylists.
`routing.scope.agents` and `routing.scope.chatTypes` apply to entire agent
and chat-type groups and cannot reproduce individual chat exceptions.

Required `qmd.embedding` and `qmd.expansion` fields are enforced by the strict manifest, and the optional QMD-only `qmd.jev` endpoint. Configure native Decision through the host agent settings. Validate configuration changes in an isolated profile before applying them; do not change live settings during tests. Keep native static selections in `skills.workingSet` and intentionally shared directories in `skills.sharedRoots` when default startup normalization is enabled. Prepare configuration changes, preconditions, Gateway restart impact and rollback together; apply only within the user's authorized scope. Do not reset telemetry or delete indexes as a routine maintenance step.

Use `openclaw plugins inspect skill-harness --runtime --json` and
`openclaw plugins doctor` for local registration/configuration diagnostics.
Runtime inspection loads the plugin in the inspecting CLI process, not the
running Gateway. Use `openclaw gateway status --deep --require-rpc` for Gateway
availability, then verify actual tools and an eligible routed turn through the
intended agent and inspect Gateway observations. Cold plugin inventory, local
runtime inspection, and build/test results do not establish that the Gateway
loaded the changed build. Keep deployment observations and reports in private
notes rather than README or AGENTS.

External plugin installations must explicitly grant
`plugins.entries.skill-harness.hooks.allowConversationAccess: true`; this is
host hook policy beside the plugin's `config`, not part of its manifest schema.
An explicit `allowPromptModification: false` still blocks prompt hooks. Never
normalize these permission grants automatically.

Prefer the SDK's explicit `before_prompt_build.currentUserMessage` for routing
input when present, including an empty string. Only an absent field permits
legacy prompt/history extraction. Do not parse projected envelope markers in
the explicit request; retain them as user text. Empty explicit text keeps static
guidance without routing historical input.

Treat native `currentUserMessageId` strings as opaque admission identities,
including empty or whitespace-only strings. Scope them by the raw agent/session
ID pair, never by run ID or input text. Claim ownership before the first await.
One admission shares turn preparation and its pending or terminal selection
Promise across rebuilds, including failure and cancellation. A new admission
gets its own tracker UUID. Store a digest of the raw agent/session/admission tuple with that UUID. Check it under the session lock before allocating another row. A replay can rebind a pending row to its terminal hook, while a completed row stays terminal across registration reloads. Superseded
or finalized admissions must never reserve another turn or repeat selection.
A still-current finalized admission keeps available static guidance; a stale
invocation may return no context. Omitted admission IDs preserve the
legacy run/text matching and its weaker identity guarantees.

For missing canonical keys, use only
`runtime.agent.session.getSessionEntryByIdAsync({ agentId, sessionId })` with the
raw requested ID and ambient SDK store scope. Omit ordering/store overrides and
require the returned entry's session ID to equal the raw requested ID exactly;
the SDK's trimmed legacy alias fallback must not broaden this lookup. A supplied
nonblank key skips the SDK read. Do not replace a failed lookup with a store
scan. After every asynchronous boundary, recheck the original hook invocation,
plugin generation and current request before reserving a turn or publishing
effects. SDK owner-retirement rejection alone is insufficient. Disposal drains
pending lookups along with prompt work.

Run IDs remain correlation data. Register native aliases as known pending fences
before lookup; a collision between admission owners becomes ambiguous and cannot
block either request's independent selection. Superseding a request cancels its
prompt work but preserves an already active old alias for that old turn's late
events. With an explicit unknown run ID, ignore the event rather than attaching
it to another known run in the same session. A previously unseen run ID may
resolve a unique anonymous turn for sparse host contexts; pending, reserved,
terminal, or ambiguous known run IDs never use that fallback.

Native admission tombstones and native run aliases have separate generation-local
budgets of 16,384 entries; the existing legacy alias budget remains 1,024.
Native fences are not forgotten by TTL or LRU. Admission overflow keeps static
guidance without admitting new dynamic work. Native alias overflow permanently
disables unknown-run fallback for that generation. Converting a legacy alias to
a native fence retains its original budget allocation. Session cleanup reclaims
owned entries; cross-session ambiguous aliases remain fenced until disposal.
Disposal clears the request/admission ledgers; alias fences remain owned by the
retired handler generation. Persist only the digest on the session row. Pending
native runs stage up to 8 attempts and 8 settlements per run ID while lookup or
working-set preparation is in flight, protecting the keyless slot and verified
effective key from speculative eviction. Keep non-host SDK/persisted keys
alias-local through binding for independent replay lookups, while publishing
verified host-key overrides synchronously to the shared admission owner before
the first await. Use `hasActiveSession()` in Review's `isSystemActive` check so
concurrent active turns keep Review deferred cleanly.

## Documentation boundaries

Keep the private Skill Harness project note in the operator's workspace. Write
it for human readers and retain the design background, architecture diagrams,
key trade-offs, research context, user-facing behavior and configuration,
current status, completed milestones, and explicitly agreed next actions.
Organize and explain these clearly. Keep contributor-only source inventories, command transcripts, process IDs, detailed
audit evidence, and long deployment histories out of it.

Keep coding-agent contracts here. Preserve detailed private deployment/audit
records and historical engineering handoffs in Hindsight with their source,
date, version, and evidence locations. Confirm preservation before removing
unique details from the project page. Historical records describe their own
cutoff, not current runtime state. Keep private runtime data out of repository
documentation and preserve the project page's agreed follow-up scope.

README introduces the project, research context, architecture, behavior and user
setup. Keep coding-agent contracts, schema migrations, concurrency, persistence,
source maps and contributor checks here. Research references explain design context;
do not claim paper benchmark results as this plugin's measurements or imply that
related-work algorithms are implemented without source evidence.

The shared logger and host adapter accept one message string. Build diagnostics
at each call site from fixed labels and explicitly selected safe fields; use
`formatErrorDiagnostic()` for ordinary failure reasons and allowlisted codes.
Review returned errors use only supported SDK error kinds or a fixed fallback;
keep raw error extraction separate for control flow. Parse-failure logs retain
only a fixed reason, reply length, and parseable-object flag. Schema rejections
retain schema field/index paths, codes, and counts, without rejected values or
messages. Never generically serialize metadata to satisfy the logger signature.

qmd skill refresh diagnostics must survive the host PluginLogger's single-string
contract. Encode fingerprint, phase, fixed reason, searchable, failure count,
retry delay, and a redacted error diagnostic (`errorName`, string `errorCode`,
truncated `errorMessage`). Log recovery only after update/publication/embedding
verification succeeds. Redact credential assignments and `sk-` tokens before
logging. Do not serialize stacks, causes, raw provider bodies, queries, or
credentials. Unknown error codes still map to `operation-failed`. Preserve retry,
lock, discovery and lease behavior.

Settled lifecycle diagnostics use `safeErrorClassification()` and emit only fixed reasons and allowlisted codes. Slow warnings fire once at 25 seconds, report the active phase, clear and unref their timer, and preserve finalization deduplication.

## Remote-only QMD and loader validation

QMD uses configured remote providers only; preserve BM25, CJK, AST, CLI and MCP and remote provider ordering. The attempt-scoped `agent_end` hook captures durable metadata and flushes staged tool results. Only the execution owner’s settled lifecycle event (`api.agent.events.registerAgentEventSubscription`, `executionSettled === true` and not yielded-waiting) closes the turn and starts statistics and Review preparation. Review execution loads after enabled/trigger checks and must recheck lifecycle cancellation, disposal and the originating turn after asynchronous preparation. Pipeline events stay synchronous. Keep operation diagnostics name-free.

Validate the flat package using a clean build, isolated plugin loader check and dry pack. Check that `dist/index.js` is present and that nested `dist/src/`, maps and retired scripts are absent. Keep deployment observations in the private project notes.

## Prompt cache invariants

Follow OpenClaw `2026.12.27` `docs/plugins/hooks/prompt-and-session.md` and `docs/reference/prompt-caching.md` for all context injection (`before_prompt_build` and the v1 contributor):

- **Static system prompt only**: `before_prompt_build` (`systemPrompt`, `prependSystemContext`, `appendSystemContext`) and Context Engine `assemble()` (`systemPromptAddition`) may hold only session-static rules (such as the static working set). Per-turn dynamic context (memory recall, environment hints, live state, timestamps, dynamic skill routing) must use `prependContext` or `appendContext`.
- **Append-only history**: Context Engine / message-array handling must never mutate in place (e.g., overwriting with a fresh `Date.now()`) or delete previously sent messages (e.g., `dropMarked()`), except at rebuild boundaries (compaction, `/new`, `/reset`), to avoid non-compaction `historyRewrite` invalidating the prefix cache.
- **Prefix-stability tests**: New or modified context-injecting behavior must include unit tests verifying prefix stability (no non-compaction `historyRewrite`).
