# Implementation Status

This file records the current candidate state. Protected long-term direction lives in `vision.md`; current product and architecture constraints live in `product.md`, `architecture.md`, and `agent-runtime.md`; historical delivery records live under `archive/`.

## Status

The current candidate adds device-level “模型与隐私” settings, safeStorage migration, and native OpenAI, Qwen, Doubao and Anthropic adapters while retaining DeepSeek and the existing writing/Runtime features. The latest architecture-audit verification is **619 automated tests passed, 6 manual Provider tests skipped**, with TypeScript, ESLint, production build and diff checks passing. An isolated Electron smoke opened the settings UI and confirmed synthetic manuscript creation/save/read with no model configured and network disabled. See `model-settings.md` for exact candidates, architecture, migration and privacy boundaries.

The new adapters have synthetic protocol/Runtime coverage, not real-account acceptance. No actual API keys, author project data or live Provider requests were used in this increment. OS key-store access and cross-platform behavior remain manual acceptance. Earlier DeepSeek/Memory/cruising verification below is historical evidence; it does not validate the new adapters. The candidate is not yet a fully accepted release.

The next product step is sustained writing and *The Lake* acceptance, not broader Agent infrastructure. New Runtime capabilities should be driven by failures observed in that work.

## Implemented

### Projects and manuscript organization

- Multiple local projects with explicit project selection and remembered last-opened project.
- Two creation templates: a chapterless full manuscript and an ordered chapter manuscript.
- Both templates use Document-backed ProseMirror JSON; a single-mode project has one stable hidden Document.
- Chapter creation after the active chapter and chapter renaming.
- Recoverable chapter removal and restoration through a wastebasket; the last active chapter and the single full-manuscript body cannot be removed.
- Continuous chapter writing flow with navigation that scrolls to each independent Document.
- Empty new manuscripts and chapters; placeholder guidance is not persisted.
- Live chapter and full-manuscript counts using one Renderer/Runtime counting rule.

### Writing surface

- Device-level presets for font, size, line height, and manuscript width.
- Sticky writing toolbar and save/count status.
- Serialized per-Document autosave with project-scoped queue lifecycles.
- Durable recovery snapshots for genuine content divergence; overwrite requires explicit author choice.
- Edits made while a recovery snapshot is being preserved remain queued and are not replaced by the recovered version.
- Pending chapter-title edits flush before project switching, window close, Stuck start, and structural operations; late title responses cannot roll back manuscript state.
- One fully collapsible, resizable function sidebar for author tools, Hobbes interactions, Memory, export, cruising, and display settings.
- Paragraph-end bookmark entrances that open and focus the relevant annotation.
- Recoverable removal and restoration of individual author annotations.
- Borderless controls and a lightweight display toolbar with hover, selected, destructive, disabled, and keyboard-focus feedback.

### StoryInfo

- Author-owned novel title and optional overall story description, separate from the local project label.
- Explicit save and clear with independent revision checks.
- Failed saves retain drafts; dirty close requires continuing or explicitly discarding.
- StoryInfo is separate from Project Memory and has no Agent mutation path.

### “卡住了？” and Agent Runtime

- Two visible turns: grounded recognition plus one question, followed by one marginal-note draft.
- Explicit save creates an anchored `author-note`; discard creates nothing.
- One immutable project snapshot is shared by both turns without blocking ongoing writing.
- Closing or switching the sidebar preserves the running session and unsaved exchange draft.
- Annotation and Stuck creation validate exact ProseMirror selection positions and text, including repeated passages and emoji boundaries.
- A running Stuck invocation uses its immutable snapshot while the author continues writing; saving the resulting annotation still requires the current Document revision.
- StoryInfo is versioned author-owned Agent context and has a read-only tool.
- The flow cannot use manuscript search.
- Both interactive phases may selectively recall and maintain project-scoped virtual Markdown Memory without delaying or invalidating their primary result.
- Packaged Renderer DTOs and author-facing panels do not expose model, Provider, token, invocation, tool, or loop diagnostics. Unpackaged builds provide an explicit local developer panel for current-session Runtime, scheduling, and reasoning diagnostics.
- Provider-aware Stuck initial nearby-manuscript admission sends at most 200,000 Unicode code points and records exact fragment ranges.
- DeepSeek native SSE, retries, cancellation, schema repair, terminal preparation, evidence, journaling, ContentRefs, and content-free audit.
- DeepSeek V4 Pro keeps Thinking enabled while adapter-declared `required` and terminal-specific semantics use Provider `auto`, Runtime protocol repair, a terminal-only tool surface, and bounded finalization attempts. Multi-round `reasoning_content` is returned only through the DeepSeek continuation boundary and remains outside Renderer activity and durable Audit.
- Provider liveness uses a 60-second response-start timeout and a separately reset 60-second chunk-idle timeout, so active long-running reasoning is not capped by an absolute response deadline. Transparent retries are limited to transport failures before any response headers arrive; HTTP responses and started streams are never retried transparently, and incomplete attempts cannot commit partial reasoning or tool calls.
- Stuck Task Profiles allow 32 ordinary tool turns, switch immediately to terminal-only after prose-only output, and bound terminal repair to eight attempts. Ordinary tools remain available for relevant manuscript verification, relationship tracing, and Memory reads without a global must-call-tool rule.
- Content-free waiting, reasoning, and responding progress drives low-attention activity and prevents active streams from being mislabeled as idle. Specific tool activity remains more informative, and progress is excluded from durable Journal and Audit content.
- Unpackaged development builds retain DeepSeek reasoning in a private local NDJSON log for prompt diagnosis, including failed attempts, and surface it with structured Runtime and scheduling events in a development-only panel; packaged builds do not provide either path, and API keys, tool arguments, and raw Provider bodies remain excluded.
- Invalid or mixed terminal calls consume the same bounded eight-attempt repair budget as other terminal-finalization failures.
- Production model-facing objectives, instructions, tool descriptions, repair/finalization text, Memory guidance, tool-result guidance, and compaction prompts are Chinese; protocol identifiers and schema fields remain stable. A regression test covers the production prompt and tool-description surface.
- Context pressure is measured against the configured or Provider-profile window with output capacity reserved. Successful Provider usage anchors subsequent measurements; at 90% of effective input capacity, the Runtime may run one dedicated semantic compaction request over older complete tool rounds, preserving complete newly read content. A deterministic manifest preserves source versions, authority, tool-call/result identity, hashes, ContentRefs, Evidence IDs, remaining work, and terminal requirements. The summary is low-authority user context and explicitly requires rereading exact or current sources.

### Reading, sharp review, and export (2026-09-13)

- Five simple manuscript tools: full metadata, chapter metadata, complete full manuscript, complete chapter, and inclusive natural-paragraph range reading. No manuscript cursors, target-character truncation, coverage gate, or review-specific budget fallback.
- Nonempty paragraphs are numbered independently per chapter; single mode numbers the whole manuscript. Headings and empty paragraphs keep their text position but do not consume paragraph numbers. Number labels are explicitly tool metadata, not author prose. Full reads send only one copy of the manuscript.
- Shared prompt guidance encourages sufficient reading and rereading. Stuck first-turn one-read restrictions are removed; second-turn manuscript exploration remains unchanged.
- Explicit sharp review for full/current/selected scope with optional author focus, free prose, and only an example prompt structure. Same Hobbes, read-only Memory, immutable snapshot, no manuscript writes. The author subsequently requested titled, persistent, collapsible report history, implemented through V12.
- Review cancellation during save flush or cruise preemption cannot start late work. Closing the sidebar preserves interaction state; regeneration failure preserves the previous result. Cruise status failures do not retain interactive admission.
- DOCX, Markdown, and UTF-8 text exports preserve active manuscript order; title, story description, and annotation appendix are optional. Saved snapshot and Recovery checks precede serialization; atomic file publishing is independent of project persistence.
- macOS Electron smoke verification used an isolated synthetic database and local simulated Provider: sidebar navigation, paragraph-numbered full reads, review result, close/reopen preservation, continued editing/saving, and latest-text export passed with no renderer errors. Follow-up checks confirmed visible per-chapter paragraph numbers, ending an interaction retains its collapsible report, and titles/content reload from saved history without another model request. This is integration verification, not real-model literary-quality acceptance.
- Tests cover exports and excluded content, natural paragraph/search positions, read-only review, workspace cleanup, cancellation, project switching, and IPC preemption. Real-author review quality, Windows export dialogs, and long-manuscript performance remain manual acceptance items.

### Report history and visible paragraph numbers

- Synthetic Electron verification confirmed feedback-driven revision carries the original report, flushes and reads newly edited manuscript text, persists both reports after reload, and lets history reopen the revision form without a Provider request.
- “按意见修订报告” passes the current report and new author feedback to Hobbes, with original scope and a fresh saved project snapshot. It returns a complete revised report, retains old history, and also works from a selected historical report. Failure/cancellation preserves the prior report and feedback; no new edit tool or migration is introduced.
- AI-written report titles and freely structured bodies are saved automatically. Ending an interaction only collapses its report; project history persists across project switches and restart. Save failures retain the generated report for retry.
- SQLite V12 additive tables store report/source/provenance independently of Journal retention. The existing pre-upgrade backup, transaction, and integrity checks remain; Memory limits now match runtime constants.
- Successfully completed V1 sharp reviews still present in Journals are recovered once with dated titles and only known source versions. Raw requests/reasoning are excluded, and removed reports are not reimported.
- Every nonempty natural paragraph displays a small paper-yellow number at its upper-left edge. Numbering matches read tools and is implemented through view decorations; it does not enter saved manuscript JSON or exports.
- The sidebar provides “保存并退出”: flush manuscript/titles and pending reports, clean up active AI work, then quit the application. Save errors retain the window. An Electron smoke check entered a final sentence and immediately quit, then verified that sentence in SQLite.
- The author’s existing V11 database was upgraded to V12 after the prior instance exited. Its retained completed review was imported with matching content hash; project, Document, annotation, StoryInfo, and Memory rows matched their pre-upgrade hashes. The original database remains the running application’s store.
- Review controls use the same seven-pixel rounded styling as Stuck. Tests cover report persistence/isolation, migration rollback, old-report import, ending/reloading history, and decoration parity.

### Agent Memory

- Project-scoped virtual Markdown directory backed by SQLite rather than the real filesystem.
- Reserved `MEMORY.md` index plus Agent-created semantic topic documents.
- Versioned built-in Memory instructions and six narrowly granted Memory tools on both interactive Stuck phases.
- General Memory invariants are separate from Stuck's opportunity-based reminder: durable information may be maintained before completion, but an empty check, initialization, or index refresh never blocks the primary result.
- Invocation-private staging, base/latest/staged conflict reads, file revisions, directory generations, atomic multi-file commits, and bounded four-conflict recovery.
- V9 migration preserves active V3 items in an imported legacy document and retains the old tables for backup and rollback compatibility.
- Project Memory is visible through read-only topic cards with one whole-project clear action; there are no direct edit, per-item, history, or undo controls.
- Memory failures remain auxiliary and cannot invalidate a valid primary Stuck result or block manuscript editing and saving.
- Clearing Memory removes both the V9 virtual directory and legacy item rows, preventing old-format Memory from reappearing after a code rollback.

### Quiet cruising

- Project-level off/quiet setting, default off, with first-enable Provider/model, privacy, retention, and additional-cost disclosure.
- Application-owned in-memory stable-pause scheduler with persisted content-free state and static task checkpoints.
- One bounded Memory-maintenance Invocation at a time, rebuilt from the latest saved project state with a private workspace and atomic multi-file commit.
- Stuck preemption waits for cancellation and cleanup; committed change sets remain and uncommitted staging is discarded without late submission.
- Continuing to write and save does not cancel an active cruise snapshot; recovery and failed saves prevent new admission.
- Left navigation uses four supplied portraits for reading, thinking, writing/organizing, and sleeping, driven by interactive and cruise events. Original images are preserved; display derivatives remove the baked checkerboard and blend into the sidebar paper.
- Memory guidance rejects pending confirmation, follow-up questions, and task TODO placeholders while retaining evidence-based qualified observations.

### Persistence and security

- SQLite V7 for projects, structure versions, StoryInfo, device preferences, recovery, and unique chapter ordering; V8 recoverable Document/annotation state; V9 virtual Memory files, revisions, generations, tombstones, and atomic change sets; V10 cruise settings, state, and task checkpoints; and V11 configurable cruise intervals.
- Pre-migration SQLite-aware backup and integrity validation.
- Deterministic upgrade from V6 without changing manuscript JSON, IDs, revisions, annotations, or anchors.
- Strict, sender-validated IPC and a narrow preload API.
- Missing or invalid model configuration never disables writing or saving.
- Runtime Journals expire after seven days and are cleaned at startup and hourly without affecting primary task or manuscript persistence.

## Verification recorded

- Unit and integration tests: 360 passed, 6 skipped.
- Real DeepSeek smoke suite: 6 passed.
- Production-shaped DeepSeek V4 interaction: completed successfully in 66.5 seconds across two requests with 3,366 output tokens.
- Author-run Agent Memory interaction: behavior accepted.
- TypeScript: passed.
- ESLint: passed.
- Production build: passed.
- `git diff --check`: passed.
- Two independent review rounds completed; reported correctness, isolation, offset, cursor, conflict, and renderer-race findings were addressed.
- Architecture-health review completed; recovery races, pending title persistence, exact selection validation, terminal repair accounting, Journal retention cleanup, and legacy Memory clear behavior were addressed without a schema migration.
- Context-runtime review completed; semantic compression keeps canonical replacement atomic, preserves complete tool rounds and deterministic identities, propagates cancellation, and cannot commit staged Memory or block manuscript saving.

## Product acceptance remaining

Manual acceptance should cover:

1. Creating and reopening both manuscript templates.
2. Long-form continuous chapter writing, navigation, creation, and renaming.
3. Chinese IME, emoji, non-BMP text, long paste, undo/redo, and selection stability.
4. Project switching and window close with pending, failed, and divergent saves.
5. Recovery inspection, discard, canonical reload, and explicit overwrite.
6. StoryInfo save, clear, failed-save retention, dirty close, and actual Agent visibility.
7. Display presets and dense/long annotation layouts.
8. The complete two-turn “和 Hobbes 交换一下意见” flow on *The Lake*, including outbound context inspection and confirmation that saving changes only `author-note`.
9. Windows packaging and behavior; current development and validation are primarily on macOS.
10. Real-Provider long-context runs that cross the 90% threshold, including compression success, proactive compression failure, and physical-limit failure without affecting manuscript saving.

The immediate product phase is sustained author dogfood on *The Lake*, including quiet Memory cruising and Stuck preemption, then the full verification and integration gate before merging.

## Known limits

- V12 aligns migration Memory checks with current limits and adds report history; report bodies preserve their quoted evidence and known source versions, without retaining full manuscript snapshots.

- Permanent chapter/annotation deletion, chapter reordering, and manuscript-mode conversion are not implemented.
- Project deletion, archive, folders, project-library search, import, backup UI, and project bundles are not implemented.
- Text anchors still use Document revision, positions, and quote; durable recovery after unrelated large edits is not implemented.
- Active exchange sessions do not resume after restart.
- StoryInfo contains only title and one free-form description; there are no character, setting, timeline, or relationship models.
- Project Memory is inspected as read-only topic cards and can be cleared as a whole; direct editing, per-item controls, history, and undo UI are intentionally absent.
- Device model keys now use safeStorage with owner-only encrypted storage and guarded legacy migration. Real OS key-store acceptance is still pending; automated migration tests use synthetic encryption.
- Cross-platform packaging, very long manuscript performance, crash behavior, and real-provider privacy behavior still require product-level validation.

## Explicitly deferred

- Permanent deletion, author-controlled ordering, volume hierarchy, and structural conversion.
- AI-generated or AI-maintained StoryInfo.
- Companion cruising, AI comments, and relationship/clue/reader-mind cruising tasks.
- AI comments, inboxes, reader-mind views, relationship/clue views, and expanded expert-report views beyond the current sharp-review history.
- Automated memory extraction, consolidation, embeddings, and knowledge graphs.
- Generated manuscript writes or automatic acceptance of generated prose.
- Cloud sync, collaboration, mobile, voice, MCP, sub-agents, and plugins.

The UI labels sharp review as “评稿” with “听Hobbes谈谈作品面对的问题”, quiet cruising as “唤醒 Hobbes”, and display preferences as “阅读与排版”. A page-styled switch controls waking; scope, export, and typography choices use the shared keyboard-accessible in-page menu instead of native selects.

## Long-context and Memory repair (2026-09-24)

- Removed automatic prefix replacement of tool results. Semantic compression receives full old messages and preserves the newest complete result; an oversized new read fails explicitly instead of claiming a complete read through a preview.
- Corrected current DeepSeek V4 Pro/Flash profiles to the official 1M context window, keeping requested output allowance separate from the maximum. `/models` does not provide these limits; unknown models require explicit configuration.
- Fixed token increment accounting across multiple message/request changes and capped it by the complete request byte estimate.
- Empty-Memory instructions now permit index reads needed to save new observations. Expected domain failures return safe, actionable error codes and instructions.
- Memory refreshes on panel open and cruising/Stuck completion, with project-lifecycle, request-order, and clear-operation protection.
- Offline verification: 389 tests passed, 6 manual Provider tests skipped; TypeScript, ESLint and production build passed. Regression coverage checks a two-hundred-thousand-character manuscript at the DeepSeek request serialization boundary, Unicode tail markers, full old-history compaction input, fresh-result preservation, and Memory refresh races. The automated checks do not call a real Provider or mutate the user database. In the author-run 2026-09-24 session, quiet cruising completed with a persisted Memory update and sharp review completed with a saved report. The real review request contained all 40 chapters with content identical to the full-read tool result, without prefix substitution. No semantic compaction was triggered, so real-Provider compaction acceptance remains pending.

### Billing failure feedback (2026-09-24)

The real Stuck start failures returned HTTP 402 after a successful sharp review. The adapter now records a non-retryable billing error, and exchange/review panels explain the account balance or billing issue instead of asking for an unchanged retry. Provider response bodies remain private. The running application is not restarted automatically, preserving the author’s editing session.

## Model settings verification (2026-09-24)

- OpenAI Responses, Anthropic Messages, Qwen and Doubao Chat implemented behind the canonical Runtime. All five families including DeepSeek run synthetic tool/continuation/terminal tests. Official API sources and exact candidate profile limitations are recorded in `model-settings.md`.
- Device settings use safeStorage ciphertext, strict sender/payload IPC and explicit verification then save. No SQLite schema migration, project model settings or manuscript mutation is introduced. Real credentials and real legacy files were not accessed.
- Invocation Provider binding is captured synchronously; switching only affects new calls. Cruise consent carries the displayed configuration revision and is serialized with model publication. Private continuation is absent from Journal and textual compaction inputs.
- Independent reviews addressed malformed complete tool arguments, original call-index ordering, billing error classification, stale/cancelled probes, probe output bounds, and model-switch/consent races.
- Latest offline verification: 482 passed, 6 manual Provider tests skipped; TypeScript, ESLint, production build and diff checks passed. The tests cover encryption/migration using a synthetic encryptor; actual safeStorage OS acceptance and paid Provider probes remain outstanding.
- Document drift clarified: DeepSeek's current code defaults are 120-second response-start and 300-second idle timeout; the new native SSE adapters use 60/60 seconds. Older entries mentioning a universal 60/60 default are historical.

### Custom relay endpoints (2026-09-25)

The author requested custom Base URLs and cited their local Codex configuration as the reference. The page separates model API dialect from the actual destination; explicitly trusted public or corporate-network HTTPS relays are supported. Keys are not copied from Codex. The GPT-6 Astra Responses candidate includes a conservative separate input ceiling. DNS/socket, redirect, key isolation and relay configuration tests use synthetic fixtures. Latest verification: 507 automated tests passed, 6 manual Provider tests skipped; TypeScript, ESLint, production build and diff checks passed. No real relay inference was run.

The Sol detection repair adds the official `gpt-5.6-sol` profile and explicit safe preflight feedback. Latest checks: 510 tests passed, 6 manual Provider tests skipped; typecheck, lint, build and diff checks passed. No live ModelHub request was made.

ModelHub compatibility repair: explicit credential-free gateway authentication and stable Responses `thread-id` header added. A no-key validation request reproduced HTTP 400 `thread_id_required` without starting model inference. 512 tests passed; typecheck, lint, build and diff checks passed. Paid end-to-end gateway inference remains unverified.

### Consolidated activation regression gate (2026-09-25)

Three subagents reviewed model UI lifecycle, activation/persistence/cruise and Provider probe behavior. Fixed the split success/persistence gap with a single explicit test-and-save IPC, late-cancel and publication races, unchanged-save cruise timer loss, repeated manuscript reads during admission, missing per-turn probe usage validation, and terminal-only probe coverage. Actual Renderer controller → preload → IPC → main service → encrypted temporary store and restart are covered, alongside cruise admission tests. 568 tests passed, 6 manual Provider tests skipped; typecheck, lint, build and diff checks passed. The running real-data application is not forcibly restarted, and no missing proof is fabricated in user settings.

### Author acceptance and local integration (2026-09-25)

After the consolidated activation fixes were started against the original database, the author reported no further issues and explicitly approved merging this increment into local main. This records acceptance of the exercised configuration and cruising flow; it does not claim live validation of every Provider/model or cross-platform safeStorage behavior. Automated verification remains 568 passing tests with 6 intentionally skipped manual Provider cases. Real project contents and credentials are not part of the commit.

### Architecture health audit (2026-09-25)

An isolated `fix/architecture-audit` worktree adds correctness repairs to saving, legacy Memory rollback reconciliation, Stuck cancellation, relay response conversion, Runtime protocol completion, paginated manuscript search and Renderer lifecycle handling. The initial baseline was 568 passing tests and 6 skipped manual Provider cases; the current full gate is 619 passing tests and 6 skipped, with typecheck, lint, build and diff checks passing. See `architecture-audit.md` for findings, reproductions, independent review and limits. No real manuscript database, API key or model configuration was read or modified. The author explicitly deferred changing unsaved-review restoration after a project switch.

### Architecture audit author acceptance (2026-09-25)

After closing the prior process, the author requested starting the repaired audit build against the existing database and model configuration, then accepted the exercised behavior and explicitly authorized merging into local main and pushing to GitHub. This is acceptance of the author-tested flow, not a claim of exhaustive Provider, OS key-store, IME or cross-platform validation. Automated verification remains 619 passing tests and 6 skipped manual Provider cases. No manuscript or credential files are included in the commit.
