# Implementation Status

This file records the current candidate state. Protected long-term direction lives in `vision.md`; current product and architecture constraints live in `product.md`, `architecture.md`, and `agent-runtime.md`; historical delivery records live under `archive/`.

## Status

The current candidate combines Agent Runtime V1, project-scoped Agent Memory, the writing-experience, StoryInfo, recoverable wastebasket, architecture-health increments, the quiet-cruising foundation, Chinese model-facing prompts, and threshold-based semantic context compression. Automated verification currently passes 299 tests with 6 intentionally skipped manual tests; TypeScript, lint, production build, and diff checks pass. The previously recorded six real DeepSeek smoke cases remain the latest Provider validation; quiet cruising and semantic compaction still need real-manuscript and real-Provider acceptance.

Agent Memory and the DeepSeek V4 long-running interaction have received author-run behavioral verification. The quiet-cruising foundation is automated-test complete but has not yet received real-manuscript or real-Provider acceptance. Broader writing, recovery, privacy, performance, and cross-platform acceptance are still required, so the candidate must not yet be described as release-ready or fully product-accepted.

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
- One fully collapsible, resizable right sidebar with annotation, Hobbes, and Memory tabs.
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
- Provider-aware manuscript admission sends at most 200,000 Unicode code points and records exact fragment ranges.
- DeepSeek native SSE, retries, cancellation, schema repair, terminal preparation, evidence, journaling, ContentRefs, and content-free audit.
- DeepSeek V4 Pro keeps Thinking enabled while adapter-declared `required` and terminal-specific semantics use Provider `auto`, Runtime protocol repair, a terminal-only tool surface, and bounded finalization attempts. Multi-round `reasoning_content` is returned only through the DeepSeek continuation boundary and remains outside Renderer activity and durable Audit.
- Provider liveness uses a 60-second response-start timeout and a separately reset 60-second chunk-idle timeout, so active long-running reasoning is not capped by an absolute response deadline. Transparent retries are limited to transport failures before any response headers arrive; HTTP responses and started streams are never retried transparently, and incomplete attempts cannot commit partial reasoning or tool calls.
- Stuck Task Profiles allow 32 ordinary tool turns, switch immediately to terminal-only after prose-only output, and bound terminal repair to eight attempts. Ordinary tools remain available for relevant manuscript verification, relationship tracing, and Memory reads without a global must-call-tool rule.
- Content-free waiting, reasoning, and responding progress drives low-attention activity and prevents active streams from being mislabeled as idle. Specific tool activity remains more informative, and progress is excluded from durable Journal and Audit content.
- Unpackaged development builds retain DeepSeek reasoning in a private local NDJSON log for prompt diagnosis, including failed attempts, and surface it with structured Runtime and scheduling events in a development-only panel; packaged builds do not provide either path, and API keys, tool arguments, and raw Provider bodies remain excluded.
- Invalid or mixed terminal calls consume the same bounded eight-attempt repair budget as other terminal-finalization failures.
- Production model-facing objectives, instructions, tool descriptions, repair/finalization text, Memory guidance, tool-result guidance, and compaction prompts are Chinese; protocol identifiers and schema fields remain stable. A regression test covers the production prompt and tool-description surface.
- Context pressure is measured against the configured or Provider-profile window with output capacity reserved. Successful Provider usage anchors subsequent measurements; at 90% of effective input capacity, the Runtime externalizes large tool results and may run one dedicated semantic compaction request over older complete tool rounds. A deterministic manifest preserves source versions, authority, tool-call/result identity, hashes, ContentRefs, Evidence IDs, remaining work, and terminal requirements. The summary is low-authority user context and explicitly requires rereading exact or current sources.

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
- Left navigation contains a stable Hobbes image resource slot with fallback and one-line event-driven activity text.
- Memory guidance rejects pending confirmation, follow-up questions, and task TODO placeholders while retaining evidence-based qualified observations.

### Persistence and security

- SQLite V7 for projects, structure versions, StoryInfo, device preferences, recovery, and unique chapter ordering; V8 recoverable Document/annotation state; V9 virtual Memory files, revisions, generations, tombstones, and atomic change sets; V10 cruise settings, state, and task checkpoints; and V11 configurable cruise intervals.
- Pre-migration SQLite-aware backup and integrity validation.
- Deterministic upgrade from V6 without changing manuscript JSON, IDs, revisions, annotations, or anchors.
- Strict, sender-validated IPC and a narrow preload API.
- Missing or invalid model configuration never disables writing or saving.
- Runtime Journals expire after seven days and are cleaned at startup and hourly without affecting primary task or manuscript persistence.

## Verification recorded

- Unit and integration tests: 299 passed, 6 skipped.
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

- Permanent chapter/annotation deletion, chapter reordering, and manuscript-mode conversion are not implemented.
- Project deletion, archive, folders, search, import/export, backup UI, and project bundles are not implemented.
- Text anchors still use Document revision, positions, and quote; durable recovery after unrelated large edits is not implemented.
- Active exchange sessions do not resume after restart.
- StoryInfo contains only title and one free-form description; there are no character, setting, timeline, or relationship models.
- Project Memory is inspected as read-only topic cards and can be cleared as a whole; direct editing, per-item controls, history, and undo UI are intentionally absent.
- The API key remains plaintext in a user-only configuration file; OS credential storage is not implemented.
- Cross-platform packaging, very long manuscript performance, crash behavior, and real-provider privacy behavior still require product-level validation.

## Explicitly deferred

- Permanent deletion, author-controlled ordering, volume hierarchy, and structural conversion.
- AI-generated or AI-maintained StoryInfo.
- Companion cruising, AI comments, and relationship/clue/reader-mind cruising tasks.
- AI comments, inboxes, reader-mind views, relationship/clue views, and broad review modes.
- Automated memory extraction, consolidation, embeddings, and knowledge graphs.
- Generated manuscript writes or automatic acceptance of generated prose.
- Cloud sync, collaboration, mobile, voice, MCP, sub-agents, and plugins.
