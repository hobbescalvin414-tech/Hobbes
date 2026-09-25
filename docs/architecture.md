# Architecture

This document describes the current implemented system. `vision.md` defines the protected long-term product direction; future capabilities named there do not become current architecture until separately designed, implemented, and accepted.

## Shape

Hobbes is a local desktop application:

```text
React + Tiptap renderer
  -> narrow preload API
  -> validated Electron IPC
  -> application services
  -> domain ports
     -> node:sqlite adapter
     -> task-neutral Agent Runtime
        -> DeepSeek Chat / OpenAI Responses / Anthropic Messages / Qwen and Doubao Chat
        -> immutable project snapshots and read-only tools
        -> Execution Journal, ContentRefs, Evidence, and Audit
```

SQLite is the durable source of truth. The renderer owns current editing buffers, but it does not receive SQL, filesystem, arbitrary network, or provider-secret access. AI can read bounded project context and propose a result; application services retain authority over every durable write.

## Desktop boundary

The application uses Electron, React, TypeScript, Vite, and Tiptap 3/ProseMirror. The main window has context isolation, disabled Node integration, Chromium sandboxing, blocked navigation/new windows, and sender-validated IPC.

Preload exposes only typed Hobbes operations for projects, Documents, StoryInfo, editor preferences, recovery, annotations, memory, and the bounded exchange flow. All payloads are validated with strict schemas before application services receive them.

The writing surface has one function button and a resizable right sidebar. Its home view groups interactions, author workspace tools, export, cruising, and display preferences; individual views return to that home. Its width is device-local UI state. Dragging below the close threshold removes the column entirely; the function button or a paragraph bookmark reopens the sidebar. Annotation bookmark overlays never enter ProseMirror JSON.

## Projects and manuscript structure

Hobbes supports multiple local projects. `Project.title` is a lightweight local label; the author-facing novel title belongs to StoryInfo.

Each project chooses one immutable presentation mode at creation:

```text
single
  -> exactly one stable Document
  -> the UI presents one continuous manuscript and hides chapter concepts

chapters
  -> one or more ordered Documents
  -> the UI presents a continuous writing flow with chapter navigation
```

Both modes use the same Document storage, autosave, annotations, and Agent readers. A full manuscript is not a second body model. Mode conversion and user-controlled reordering are intentionally absent.

Documents and annotations can be `active` or `trashed`. Moving a chapter to the wastebasket is a structure-revision CAS operation that preserves its ID, content revision, title, body, order position, and annotations. It is rejected for the single-manuscript body, the last active chapter, or a chapter with unresolved recovery. Restoring reactivates the same Document and resolves an occupied order position transactionally. Removing an individual annotation changes only its own state and does not increment project structure revision. Permanent deletion is not exposed.

Chapter creation inserts an empty Document after the active chapter. Renaming changes project `structureRevision` but does not change manuscript content revision or annotation anchors. Chapters remain separate Documents even though the renderer presents them as a continuous vertical writing flow.

## Manuscript representation and counting

A Document stores versioned ProseMirror JSON and an optimistic content revision. New Documents contain an empty paragraph; instructional placeholder text is rendered rather than persisted. Existing manuscript text is never rewritten during migration.

One canonical manuscript projection defines plain text, structural separators, ProseMirror-position conversion, UTF-16 offsets, and Unicode code-point offsets. Renderer and Runtime use the same word-count rule:

- each CJK character counts as one;
- each consecutive non-CJK letter or number sequence counts as one word;
- whitespace and punctuation do not count.

This shared layer prevents chapter statistics, Agent ranges, emoji, and non-BMP text from using incompatible coordinate systems.

## Saving and recovery

Autosave is serialized independently for each Document. The sidebar’s save-and-quit action and native close share the renderer flush handshake; the explicit quit flag additionally terminates the macOS application after the window closes. Pending generated reports are flushed and active AI work is cancelled/cleaned before quitting. Input is temporarily inactive during the close flush, and persistence failure restores editing. Project switching, structural operations, exchange start, and window close flush manuscript saves and pending chapter-title changes. Each queue belongs to one opened project, can refresh canonical revisions, and ignores callbacks that arrive after disposal. Late title responses merge only structure-owned fields and cannot replace a newer manuscript buffer or content revision.

Expected revisions prevent late saves from overwriting newer content. Compatible conflicts are reconciled automatically or retried once. A genuine divergent manuscript conflict first writes a durable `document_recovery` snapshot. Edits made while that preservation is in flight remain dirty and continue through the serialized queue rather than being replaced by the recovered snapshot. Navigation or close may continue only after preservation succeeds; overwriting either version requires an explicit author choice. Recovery records are not canonical manuscript content and are never exposed to the Agent.

## StoryInfo and display preferences

StoryInfo is an author-owned aggregate containing the novel title and one optional overall description. It has its own revision and compare-and-swap update path, independent of Document revision, project structure, and Project Memory. Saving or clearing is explicit; failed saves retain the renderer draft.

Editor preferences are device-scoped semantic presets for font, size, line height, and manuscript width. They do not change manuscript or project revisions and are never sent to the Agent. The same device preferences store remembers the last opened project.

## SQLite and migration safety

Schema V7 adds project mode, structure revision, project recency, StoryInfo, device preferences, recovery snapshots, and deterministic unique Document ordering. Schema V8 adds recoverable status and deletion timestamps for Documents and annotations, with the order uniqueness constraint applying only to active Documents. Schema V9 adds project-scoped virtual Markdown Memory files, independent file revisions, directory generations, tombstones, and atomic change-set records. Schema V10 adds project cruise settings, content-free scheduling state, and static-task checkpoints; V11 adds the configurable cruise interval. Neither schema persists Provider continuation, hidden reasoning, queues, or uncommitted workspaces. Active V3 item Memory is preserved in an imported legacy topic document while the old tables remain available for backup and code rollback compatibility.

Before upgrading across these current schema generations, Hobbes creates a SQLite-aware backup with `VACUUM INTO` and verifies it with `quick_check`. Each migration runs transactionally and is followed by `foreign_key_check` and `quick_check`. Failure rolls back the migration and preserves the prior database and backup. Migration does not rewrite Document JSON, IDs, revisions, annotations, anchors, journals, ContentRefs, or audit events.

## Agent Runtime

Runtime V1 uses declarative Task Profiles, canonical messages, native provider tool calls, local schema validation, task-specific terminal actions, usage accounting, evidence, and trace metadata. Intermediate text never completes a task. Task Profiles declare turn policy explicitly; the Stuck tasks allow up to 32 ordinary tool turns, enter terminal-only mode immediately after a prose-only response or after that tool-turn limit, and allow at most eight terminal repair attempts. Terminal-only requests expose only the active terminal action.

Provider streaming uses separate response-start and chunk-idle timeouts rather than one absolute full-response deadline. The idle watchdog resets for every received chunk, so a long response remains valid while it continues making progress. Retries are bounded to transport failures before any response headers arrive; once headers or SSE data arrive, the attempt is never retried transparently. Interrupted, idle, malformed, or incomplete attempts fail atomically and contribute no partial assistant envelope. Content-free waiting, reasoning, responding, and completion progress is projected to the UI without exposing model text, hidden reasoning, tool arguments, or raw Provider bodies.

Project read tools are project-scoped and side-effect free. They cover manuscript statistics, full manuscript, chapter, range, search, annotations, and StoryInfo. Approved Tasks receive separate virtual Memory tools through explicit grants; the bounded exchange still does not receive manuscript search.

At 90% of the effective input capacity (`contextWindow - maxOutputTokens`), the Runtime may ask the configured model to summarize older complete tool rounds while preserving the newest round in full. New tool results are never replaced with a prefix preview or a local ContentRef before delivery. The compaction request receives complete old message content and is checked against its own input capacity before sending; ContentRefs remain persistence/evidence identities, not substitutes for readable content. If the newest result alone cannot fit and no older round can be compressed, the Invocation fails explicitly without truncating manuscript text. A deterministic manifest retains tool-call/result pairing, status, hashes, source versions, ContentRef and Evidence identities, authority, remaining work, and the primary terminal requirement. The model-generated summary is sent back as low-authority user context, never as a system instruction, and directs Hobbes to reread current or exact sources. Replacement is atomic only after schema and token checks; a proactive failure keeps canonical history, while a physically oversized request fails the Invocation without affecting writing or saving. The content-bearing Execution Journal is short-lived and separate from the durable content-free Audit Log. Journals expire after seven days; expired rows are removed at application startup and then hourly on a best-effort timer.

## Immutable product snapshots

Starting an exchange captures an immutable project snapshot containing the manuscript structure and versions, relevant manuscript content, StoryInfo, annotations, and the base Memory directory. Both visible turns use that snapshot. Each Runtime Invocation receives a private Memory workspace; only an explicit conflict-recovery read may inspect the latest committed version of a conflicting Memory file.

This is snapshot isolation, not a write lock. The author may continue writing or change StoryInfo and chapter structure while the model runs. A later task receives a new snapshot. Changes to the live project therefore do not mutate an active exchange transcript.

StoryInfo carries `author-story-info` authority and an independent source revision. Project structure also has an independent source version. Runtime cursor fingerprints include structure revision, Document identity and revision, title, and order.

## Stuck initial manuscript context admission

The first Stuck provider request reserves space for non-manuscript context and uses the Provider adapter's complete-request measurement to binary-search the largest manuscript payload that fits, up to 200,000 Unicode code points. For DeepSeek, after a successful request, reported Provider input usage becomes the exact token anchor for measuring subsequent additions. The four newer native adapters currently measure each complete request with the conservative UTF-8 byte bound; they do not yet use usage anchors. When no count API or usage anchor is available, the adapter uses UTF-8 byte length as a deliberately conservative upper bound. With a usage anchor, only added or replaced serialized messages and changed request fields contribute new byte estimates; unchanged messages are not charged twice. The estimate is capped by the complete current request byte bound. Context-window provenance is explicit configuration or a maintained Provider model profile. DeepSeek `/models` does not expose context limits. The official V4 Pro/Flash profile verified on 2026-09-23 supplies a 1,000,000-token window and a 384,000-token maximum output; the application requests 64,000 output tokens by default, independently of that maximum. Unknown model names require explicit limits.

In chapter mode, the active chapter has priority and the immediately adjacent chapters share remaining capacity. The allocator supports one-sided adjacency, short or long active chapters, selections near either edge, and non-BMP characters. Every fragment includes its source range and a `complete` flag; partial chapters are never represented as complete.

If required non-manuscript context cannot fit, the AI task fails clearly while editing and saving remain available.

## “卡住了？” data flow

```text
selection + author's difficulty
  -> flush current manuscript save
  -> freeze project snapshot
  -> Runtime invocation: recognition + one focused question
  -> author's answer
  -> Runtime invocation over the same snapshot: marginal-note draft
  -> explicit Save
  -> anchored author-note
```

The exchange never changes manuscript text. Starting an exchange validates the exact ProseMirror selection positions and selected text against the current Document, including repeated text and UTF-16/emoji boundaries. Both invocations bind to the selected Document revision but run over their immutable snapshot while the author remains free to continue editing. Saving the final annotation rechecks the live Document revision. The first turn may freely perform relevant project reads but cannot search the manuscript; the second turn performs no additional manuscript or annotation reads. Both turns may optionally maintain Memory through a private staged workspace and an atomic commit, and Memory failure cannot invalidate the primary result. Renderer-visible responses exclude provider, model, token, tool, invocation, and conflict diagnostics; those remain behind application boundaries. Closing the sidebar or switching tabs leaves the product session active.

## Quiet cruising

The Electron application layer owns the project-scoped cruise session and a static task registry. The first registered task is whole-directory Memory maintenance. A successful manuscript save arms an in-memory stable-pause timer when quiet cruising is enabled; cooldown, per-session run count, recovery state, system availability, interactive work, and existing work are rechecked before every Invocation. The application does not catch up missed work after restart and the Agent cannot schedule itself.

Every cruise Invocation rereads durable project state, creates a new immutable snapshot and private Memory workspace, and runs one bounded task. Continuing to edit or save does not mutate or cancel that snapshot. Starting Stuck closes admission, cancels current cruising, waits for Runtime and workspace cleanup, then creates the interactive snapshot. Atomic Memory commits completed before cancellation remain visible; uncommitted staging is discarded and cannot submit late.

The left navigation displays four author-supplied Hobbes portraits for reading, thinking, writing/organizing, and sleeping, together with one line of event-driven status. Active Stuck/review activity takes visual priority over cruising; idle or finished work returns to sleeping. The project off/quiet control lives in the function sidebar. Display assets are transparent 512-pixel derivatives; untouched originals remain in the repository. Renderer DTOs contain no Provider request bodies, tool arguments, reasoning, token details, or Memory conflict internals. First enablement presents the configured Provider/model, sent and excluded data classes, possible Provider retention, and additional-cost warning.

## Authority and privacy

Runtime context distinguishes:

```text
current explicit author input
  > saved StoryInfo and author annotations
  > manuscript evidence
  > older Project Memory
  > AI inference
```

Editing and persistence are local. Model tasks send only their bounded context to the configured external provider. Saved API keys are safeStorage-encrypted in a device-only userData settings file. The main process never returns saved keys to Renderer; newly typed keys pass through narrow IPC only. Keys never enter project databases, Runtime Journal, Audit or exports.

Unpackaged development builds append DeepSeek reasoning text and content-free attempt metadata to a local developer log for prompt diagnosis. They also expose a development-only local panel that combines current-session Runtime traces, cruise scheduling events, and that reasoning text. The panel is absent from packaged builds and warns that reasoning may contain sensitive project context. API keys, tool arguments, and raw Provider bodies remain excluded. The on-disk reasoning log is intentionally retained until a developer removes it.

The Journal may contain provider-visible content and has short retention. Audit records only identifiers, versions, tool names, hashes, sizes, usage, timing, status, and error codes. Observability failures cannot change task authority or block writing.

## Deferred architecture

The current implementation does not include permanent chapter or annotation deletion, chapter reordering, manuscript-mode conversion, project deletion, import, backup/restore UI, cloud sync, collaboration, mobile support, robust long-lived anchor recovery, a knowledge graph, companion cruising, derived-view cruising, AI comments, MCP, sub-agents, or a plugin framework.

## Simple manuscript reading

Project tools expose full metadata, chapter metadata, whole-manuscript reading, whole-chapter reading, and inclusive natural-paragraph range reading. Manuscript reads have no target-character or cursor parameters and never silently truncate text. Each chapter numbers nonempty natural paragraphs from one; single mode numbers the whole manuscript. Headings and empty paragraphs do not consume a number; paragraphs inside quotes and lists do, and hard breaks remain inside a paragraph. This projection does not change stored ProseMirror JSON or existing anchor coordinates. Search and author-annotation listing retain their independent pagination. Snapshot revisions and chapter/paragraph positions accompany results. Shared trusted prompt guidance encourages sufficient context and rereading, with reading choices left to Hobbes. Existing Runtime context measurement and semantic compaction remain responsible for Provider capacity.

## Sharp review interaction and export

`RuntimeReviewService` uses a separate declarative Task Profile and Context Contributor through the existing Runtime. Its terminal contains a short model-written title and free prose. It freezes the current project, grants project reads and read-only Memory tools, and closes its private workspace on every exit. It may read other active chapters for context while critiquing the requested scope. SQLite V12 adds project-scoped review reports with a title, free prose, source metadata, and internal provenance. Reports are saved by the application after Runtime success; failed persistence retains the candidate for retry. History survives restart and ending an interaction only collapses its report. Provider diagnostics stay behind the IPC boundary. Main-process interactive admission is shared with Stuck and preempts cruising before the review snapshot is taken.

Report revision reuses the same start IPC and Task with an optional report ID and author feedback. The service resolves the original report within the current project, derives its scope from saved source metadata, and captures a fresh project snapshot after the usual renderer flush. A Context Contributor separates current-author feedback from the previous report marked as AI inference. The model returns the full revised report through the existing terminal; the application appends a new history entry, leaving the old one intact. No document-edit tool, new migration, or Provider conversation continuation is needed.

Manuscript export serializes a cloned canonical project snapshot after save flush and persisted Recovery checks. Markdown and DOCX map the ProseMirror structure; plain text uses the canonical projection. The native save dialog selects the destination, an exclusive temporary file is written and synced, then renamed into place. Application data directories are protected. Export has no Store mutation, Provider dependency, history table, or database migration. Provider configuration, Memory, Recovery, and development logs are never export inputs.

## Visible paragraph numbers and report history

Paragraph numbers are ProseMirror node decorations, computed using the same natural-paragraph eligibility rule as manuscript read tools. They restart per Document, skip empty paragraphs and headings, include paragraphs in quotes/lists, and leave hard breaks inside their paragraph. Decoration attributes and CSS counters do not enter the ProseMirror schema, saved JSON, clipboard serialization, or manuscript export. They do not affect document revision or anchor positions.

V12 is additive and retains existing author tables unchanged. It uses the established pre-migration SQLite backup, transaction, and integrity checks. Migration Memory capacity checks now use the current domain constants instead of obsolete limits. MemoryStore and SQLite provide equivalent report operations. A narrow legacy import recovers only complete, accepted, successfully finished V1 sharp-review terminal results from retained local Journals, preserving existing source versions and using a dated fallback title. It does not persist raw requests or reasoning as report content, invent missing source revisions, or rerun a model. Imported invocation identities prevent duplication or reappearance after removal. Future reports do not depend on Journal retention.

The UI labels sharp review as “评稿” with “听Hobbes谈谈作品面对的问题”, quiet cruising as “唤醒 Hobbes”, and display preferences as “阅读与排版”. A page-styled switch controls waking; scope, export, and typography choices use the shared keyboard-accessible in-page menu instead of native selects.

## Memory refresh and recoverable tool errors

The Memory panel refreshes on open, after cruising completion, and after Stuck memory work. Reads belong to one opened-project lifecycle and use request ordering, so late responses cannot replace another project’s Memory or undo a successful clear. Content-only file updates refresh even when the directory generation is unchanged. Refresh merges only Memory and never reloads manuscript editing buffers.

An empty directory has no prior topics to recall, but a task with new durable information may read the existing index before creating a topic. Known domain failures return a stable code and actionable, safe correction message to the model; unexpected exceptions retain generic diagnostics. Read-before-write, snapshot isolation, and atomic commit rules remain in force.

## Device model settings (2026-09-24)

The device service, encrypted store, bounded synthetic probe and Provider factory are separate from project services. `ModelRuntime` captures a fixed Provider at each Invocation start. Configuration changes affect new Invocations and invalidate cruise admission until the author reconfirms the new target. No project schema migration is introduced. The settings page never reloads manuscript buffers. Model verification requires an explicit synthetic test followed by save; model discovery is not verification. See `model-settings.md` for supported candidates, limits, migration and real-Provider acceptance gaps.

Private reasoning and native opaque continuation now stay out of Journal payloads as well as Audit/Renderer. Compaction excludes those blocks from textual summarization while retaining complete author/tool content. Development-only DeepSeek reasoning diagnostics remain a separate existing exception, never used by probes or the new adapters. Production Renderer CSP disables network connections; development keeps only the existing local dev-server allowances.

### Explicit relay endpoints (2026-09-25)

Explicitly trusted public or corporate-network HTTPS Base URLs use a narrow main-process HTTPS transport with guarded socket DNS lookup, unmodified TLS certificate verification, no redirect following and propagated cancellation. Official endpoints keep their existing transport. Model discovery, synthetic detection and frozen Invocation bindings use the selected transport consistently. Endpoint trust is stored with device settings and is never inherited by a different target. No arbitrary network access is added to Renderer or project tools. See `model-settings.md`.

### Activation transaction and cruise admission repair (2026-09-25)

The explicit “检测并保存” action performs its synthetic probe and version-checked encrypted save in one main-process operation; Renderer accepts success only with the committed ready DTO. Cancelling before publication prevents activation, while publication winning the race returns the actual saved state. Each cancellation is scoped to its request. Unchanged ready saves preserve cruise consent and restore eligible scheduling. Admission uses a dedicated active-document recovery existence query, avoiding complete project reads on every save; full snapshots are taken only when needed for execution.

### Architecture audit repairs (2026-09-25)

Compatible Document saves can return a later canonical revision; the renderer validates document identity, submitted content and monotonic revision before accepting it. Structure replies merge only structure-owned fields, preserving live manuscript buffers and title drafts. Project handoff freezes input before flushing; late operation responses are scoped to the opened-project epoch. Stuck cancellation covers both the renderer save flush and main-process cruise preemption. StoryInfo changes made during a save remain dirty after the submitted version succeeds.

Cruise status storage, observers and diagnostics cannot turn a committed manuscript save into a failed response or prevent opening the writing workspace. Background timer failures stop scheduling until a later normal trigger. DeepSeek rejects data after stream termination, and a Journal failure after a tool result never creates a second result for that call. Manuscript search builds its coordinate index once and materializes only the requested page.

Legacy Memory rollback reconciliation operates on uniquely identifiable unchanged imported sections, preserving other sections and Agent edits. File changes and import bookkeeping commit in one transaction without a schema migration. Ambiguous or rewritten sections remain untouched. The full audit, verification and deliberately deferred report-lifecycle issue are recorded in `architecture-audit.md`.
