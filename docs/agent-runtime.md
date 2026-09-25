# Agent Runtime

This document defines the current Runtime contract. `vision.md` governs long-term product direction; the Runtime should grow only when a validated author experience requires it.

## Role

Hobbes uses one task-neutral Runtime for bounded AI work. Product services decide when a task runs, what project data it may see, how its result is presented, and whether any durable state may change.

The Runtime does not own product sessions, author confirmation, manuscript persistence, Project Memory commit policy, background scheduling, or UI copy.

## Durable boundaries

- The manuscript and editor remain the center of the product.
- The application, not the model, owns durable state transitions.
- Current tasks have no manuscript-write capability.
- Model output is a typed candidate until an application service validates and accepts it.
- Provider, tool, Journal, Audit, compaction, and model failures must not block editing or saving.
- Runtime recovery data never becomes manuscript content, StoryInfo, an author annotation, or Project Memory implicitly.
- Tasks may read only the current project. A model-supplied identifier cannot widen project scope.

## Invocation model

A Product Session may contain multiple independent Runtime Invocations. Each Invocation has:

- one declarative Task Profile;
- an immutable project snapshot;
- explicitly selected Context Contributors and tool grants;
- one task-specific terminal action;
- its own canonical model/tool history, evidence, usage, Journal, and Audit events.

Separate Invocations do not inherit hidden reasoning, Provider state, tool history, or transcript. Product services pass only explicit validated state between them.

## Canonical protocol

- Only complete assistant envelopes enter canonical continuation history.
- Every canonical tool call with a call ID receives exactly one matching result.
- Parsing, schema, domain, scope, and permission checks happen before execution.
- Complete invalid calls receive a same-call-ID error result; truncated calls are never guessed or executed.
- Plain assistant text cannot complete a task.
- The declared primary terminal action must be called alone and is the only successful completion path.
- Provider-specific types and partial streaming state remain inside the Provider adapter.

Provider capabilities distinguish tool choices accepted natively by the wire API from explicit adapter fallbacks. A Provider that accepts only `auto` may declare bounded Runtime enforcement for canonical `required` or `specific` semantics; the Runtime still rejects prose-only completion, and terminal preparation exposes only the primary terminal action. Prose-only, invalid-terminal, and mixed-terminal repair share the same bound of eight terminal attempts for the current Stuck profiles.

Provider reasoning is private continuation state. Canonical assistant envelopes may retain it when a Provider requires it for later tool rounds, and the owning adapter may return it to that same Provider. It must not be projected into Renderer results, activity, durable Audit, or user-visible output.

For prompt diagnosis, unpackaged development builds may additionally append reasoning text from complete or failed DeepSeek attempts to a private local developer log and expose it in an explicit development-only panel beside structured Runtime and cruise scheduling events. This diagnostic path is outside canonical history and Audit, records no API key, tool arguments, or raw Provider body, and does not exist in packaged builds.

Provider attempts are committed atomically. Response-start timeout, stream-idle timeout, cancellation, pre-stream network failure, and Provider contract failure remain distinct diagnostic categories. Only complete successful attempts may add assistant text, tool calls, or reasoning continuation to canonical history. A DeepSeek attempt may run longer than 60 seconds while chunks continue to arrive; each chunk resets the idle watchdog.

## Task and tool design

Task Profiles declare objective, prompt sections, Context Contributors, available sources, tool grants, Provider requirements, activity mapping, and one terminal schema. They do not implement a custom loop or infrastructure policy.

Task Profiles also declare a bounded turn policy. Stuck permits 32 assistant turns containing ordinary tools. A prose-only assistant response moves the next request directly to terminal-only mode, as does reaching the ordinary-tool limit. Terminal-only mode exposes only the primary terminal action and allows at most eight attempts; the terminal action must still be called alone. Ordinary tools are optional and should be used only to gather relevant context, verify manuscript understanding, trace characters or narrative relationships, or read relevant Memory.

Model-facing actions must be bounded, coherent, and locally validatable. Programs generate IDs, revisions, authority, evidence, provenance, persistence state, deduplication, and final object assembly.

Tools declare access, effects, approval, idempotency, repeatability, schemas, and activity metadata. New tools and tasks should attach through these contracts without changing the Runtime loop.

## Context and authority

Current authority order is:

```text
current explicit author input
  > saved StoryInfo and author annotations
  > current manuscript evidence
  > older active Project Memory
  > AI inference
```

Every model-visible durable source carries project scope and a revision or generation where applicable. Context Contributors assemble initial context deterministically. Read tools are project-scoped, side-effect free, repeatable where appropriate, and bind search and annotation-list cursors to source versions.

Project Memory is revisable context, not an instruction file or canonical truth. Memory selection and commit policy belong to the application/domain layer, not the generic Runtime loop.

Trashed Documents and annotations are outside active project snapshots and must not enter Agent context.

## Context pressure and evidence

The Runtime uses explicit Provider window limits, reserves output capacity, and measures the complete outbound request. DeepSeek uses reported Provider input usage as the exact anchor after a successful request. The four newer native adapters currently use the complete request's UTF-8 byte length as a conservative upper bound, even after usage is reported; usage-anchor measurement has not been generalized to them. Added or replaced serialized messages and changed request fields after an exact usage anchor are charged by the same byte upper bound, without charging unchanged messages again or subtracting uncertain removed-token estimates. The result never exceeds the complete current request byte estimate. Large tool results remain complete until delivered; they are not replaced by prefix previews or ContentRefs.

At 90% of effective input capacity, older complete tool rounds may be summarized by one dedicated model request with no ordinary tools. The compaction model receives the full old messages, after its separately constructed request passes a capacity check using its own output allowance. The newest tool round is always preserved, even under physical capacity pressure; if that result cannot fit, failure is explicit and no partial manuscript is represented as a full read. The Runtime, not the model, constructs the identity manifest containing tool-call/result pairing, status, result hashes, authority, source versions, Evidence IDs, ContentRefs, prior-summary identities, remaining work, and the primary terminal requirement. The resulting summary is low-authority continuation context, not a system instruction or source fact, and requires rereading current or exact sources when needed. Canonical history is replaced only after a non-empty schema-valid summary fits the physical limit. Proactive compaction failure leaves history unchanged; physical overflow fails only that Invocation. Cancellation propagates, Memory staging is not committed by compaction, and complete tool-call/result units are never split.

EvidenceRecords are issued by the Runtime only for content actually visible to the model. Models do not generate evidence IDs, revisions, authority, usage, or provenance.

## Journal, Audit, and activity

- The Execution Journal is local, content-bearing, short-lived recovery state. It expires after seven days and is cleaned at application startup and hourly while the application remains open.
- ContentRefs follow their owning Journal's retention and are not product artifacts.
- The durable Audit Log is content-free and may contain identifiers, versions, hashes, sizes, timing, usage, tool names, status, and error codes.
- Audit and trace failures are best-effort and cannot change task results or commit authority.
- Author-facing Renderer activity is a low-attention projection of factual Runtime events. It must not expose reasoning, raw arguments, Provider protocol details, or model text. The explicit development-only panel is the sole exception for local prompt diagnosis.
- Provider progress reports only phase, elapsed time, and chunk/frame counts. It is ephemeral, refreshes the activity quiet timer, and is not persisted to the Journal or Audit.

## Current product integration

The current “卡住了？” Product Session uses two independent Invocations over one immutable project snapshot:

1. `present_stuck_question({ recognition, question })`
2. `propose_marginal_note({ note })`

The first turn receives read-only project tools and shared guidance to read enough context; it has no prompt-level one-read limit. The second performs no further manuscript or annotation reads. Both turns may use the built-in versioned Memory instructions and virtual Memory tools; their private workspaces are independent. Before finishing, Stuck briefly considers whether the task naturally produced durable cross-task information: if so it may maintain and commit Memory, otherwise it proceeds directly to the terminal action. It does not inspect an empty Memory merely to initialize it or refresh its index, and Memory failure never changes or delays the primary result. Saving remains explicit and creates only an anchored `author-note`; it never modifies manuscript text.

Quiet cruising uses the same task-neutral Runtime through a separate Memory-maintenance Task Profile. The application creates a fresh persisted project snapshot and Memory workspace for every Invocation, grants bounded project reads and Memory tools, and derives success, no-change, deferred, cancellation, or failure from Runtime completion plus the actual Memory commit result. The terminal action cannot claim that Memory was committed.

Cruise cancellation is coordinated outside the Runtime. Stuck waits for the cancelled Invocation and workspace cleanup before taking its interactive snapshot. Runtime cancellation checks and the atomic Memory store ensure that a change set is either wholly committed before the snapshot or wholly absent; no Provider continuation, hidden reasoning, canonical history, or uncommitted workspace is resumed.

## Extension rules

- Background or post-invocation work is scheduled by the application, never by a self-scheduling Agent loop.
- A new durable AI artifact requires an application-owned commit policy, revision checks, provenance, inspection, and an explicit correction or removal policy; UI-level undo is added only when the product interaction requires it.
- A future manuscript-edit capability requires an opt-in mode, visible candidate or diff, explicit author confirmation, atomic revision checks, and undo.
- Project Memory persistence failure must not invalidate primary task success. Memory capabilities cannot gain general SQLite, filesystem, or network-write tools.

## Out of scope unless explicitly approved

- MCP, sub-agents, dynamic plugins, or a workflow DSL;
- shell or arbitrary filesystem access;
- autonomous manuscript mutation;
- cross-project author profiles;
- cloud sync or collaboration;
- vector databases or a full knowledge graph;
- self-scheduled background loops, companion cruising, or dynamic cruise tasks.

Historical Runtime V1 research, implementation sequencing, and acceptance evidence are retained in `archive/`.

## Reading and review increment

The five manuscript APIs are full metadata, chapter metadata, full manuscript, full chapter, and natural-paragraph range reads. Full/chapter reads are complete, and ranges use one-based inclusive paragraph numbers inside the immutable snapshot. Returned positions explain where content belongs; the application does not maintain an AI reading-coverage score or require one before completion. Search and annotation pagination remain separate. Shared system instructions explicitly encourage using enough context and rereading rather than premature conclusions.

Sharp review is another interactive Task Profile over the same Runtime. Its critique structure is an optional prompt example, its terminal contains a short title and free-text content, and its Memory grants are read-only. It has no author-workspace or Memory writes. After successful completion, the application saves the report and its source/provenance in project history. Existing task turn and Provider context mechanics are reused without review-specific budget gates. Application-level cancellation and cruising preemption wrap the Invocation; the interaction returns a report with source metadata; ending it leaves the saved history intact.

Sharp-review Task version 3 also supports author-directed revision. Its input includes the previous titled report and source metadata plus the new feedback. The contributor labels feedback as current-author input and the old report as AI inference; neither enters trusted system instructions. The prompt permits selective revision or a rewrite, with project reads available as needed, and requires the complete revised title/content through the same terminal. Each revision is a fresh Invocation, without hidden reasoning or prior tool-history continuation.

## Model limits and Memory corrections (2026-09-23)

DeepSeek `/models` provides identifiers, not context capacities. Verified model profiles supply V4 Pro/Flash’s 1,000,000-token window; explicit deployment limits override the window. The requested default output allowance is 64,000, separate from the published 384,000 maximum. Unknown DeepSeek model names need explicit context and output limits. Other compatible providers continue to require explicit capabilities.

Empty Memory guidance permits reading the existing index when the task has new durable information to save. Known domain errors distinguish missing prerequisite reads, unavailable conflict views, invalid edits, and capacity constraints, and tell the model how to correct them. Unknown exceptions remain generic; model-visible messages do not expose arbitrary internal exception details.

## Native adapters and fixed invocation binding (2026-09-24)

DeepSeek, OpenAI Responses, Anthropic Messages, Qwen Chat and Doubao Chat now attach through the same canonical Runtime. A main-process runner captures the Provider synchronously before starting an Invocation; neither later tool requests nor compaction consult a mutable active Provider. Stuck continuation and report revision remain separate Invocations with explicit product state only.

Adapters can submit a complete ordered `opaque-block` JSON payload, owned by the exact Provider/model/API. These values are never stringified into reasoning deltas, Journal content or ordinary compaction text. Private state is retained or removed with its complete assistant/tool unit. Native invalid function argument strings still receive same-call-ID Runtime errors; incomplete wire envelopes fail atomically. The existing terminal, scope, Evidence and Memory authority rules remain in force. See `model-settings.md` for model-specific contracts and acceptance.
