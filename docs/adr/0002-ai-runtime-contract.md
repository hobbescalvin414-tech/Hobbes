# ADR-0002: Extensible AI runtime contract

- Status: Proposed
- Date: 2026-08-29
- Scope: product and technical boundaries for AI tasks after the walking skeleton

## Context

Hobbes should not grow into a collection of unrelated AI buttons. The manuscript remains the product center. Stuck?, focused review, background understanding, AI comments, and future visualizations are different projections of one work and one evolving interpretation of it.

The walking skeleton already proves a useful boundary: a shared `AgentCore` runs a profile with an allowlisted tool set, while `StuckService` owns the user-visible interaction and saves an author intent only after confirmation. Persistent annotations are author-owned, and document saves use optimistic revisions.

The next stage needs a contract that can support two execution channels without implementing the full background system now:

- **interactive tasks** are explicitly invoked by the author and optimized for low latency and a short visible exchange;
- **background tasks** are invoked by application policy and optimized for incremental, unobtrusive maintenance of project understanding and AI-owned artifacts.

Both channels should reuse the same runtime primitives. Adding a capability should normally mean adding a Task Profile, any necessary tools, a structured artifact, a presentation view, and a trigger policy—not editing `AgentCore`.

This ADR defines that target boundary. It does not authorize proactive AI, a knowledge graph, or background model calls in V0.

## Decision

### Runtime terminology

The runtime uses the following terms consistently:

| Term | Meaning |
|---|---|
| Task | A reusable capability defined by a versioned Task Profile, such as Stuck? or chapter-comment extraction. |
| Session | A product interaction that may contain multiple user-visible turns and multiple Agent invocations. The two-round Stuck? flow is one session. |
| User-visible turn | One author input followed by one visible AI response. A short interaction may contain more than one turn. |
| Job | An application scheduling record. One job attempt executes one Agent invocation. Interactive tasks may invoke the Agent without first persisting a Job. |
| Agent invocation | One call to `AgentCore.run`. It owns one bounded internal model/tool loop and returns one validated result or failure. |
| Model call | One request to a model Provider inside an Agent invocation. |
| Tool call | One invocation of an allowlisted application tool inside an Agent invocation. |
| Loop step | One model decision followed by zero or more requested tool calls, or by a final structured result. |

One Agent invocation is explicitly **not** the same as one model call:

```text
Agent invocation
  -> model call 1
  -> tool call(s)
  -> model call 2
  -> more tool call(s), if needed
  -> model call N
  -> validated structured result
```

The Task Profile budget bounds the entire invocation: maximum loop steps/model calls, tool calls, tokens, wall time, and eventually cost. The Scheduler starts or cancels complete invocations; it does not control individual reasoning steps inside the loop.

### 1. Separate invocation, reasoning, persistence, and presentation

The runtime has four distinct responsibilities:

```text
application event or user command
  -> Trigger Policy / interactive command
  -> Job and Scheduler
  -> Agent Core invocation
  -> validated task result
  -> application commit policy
  -> AI Memory or Artifact Store
  -> Presentation View
```

The boundaries are intentional:

- A **Trigger Policy** decides whether application events justify work. It does not call a model directly.
- A **Job/Scheduler** coalesces, budgets, queues, cancels, and records work. It does not reason about the manuscript.
- **Agent Core** performs one bounded model/tool loop. It does not decide when the application should run AI and does not directly commit manuscript or author-owned state.
- An application **commit policy** validates output, evidence, privacy, and freshness before writing AI-owned state or proposing an author-owned change.
- A **Presentation View** renders stored or transient results. It is not a truth source.

An internal Agent loop may make several model calls and tool calls to produce one result. Starting another invocation because the author paused, changed chapters, or saved is application scheduling and remains outside that loop. An Agent must never schedule itself recursively.

### 2. Keep one small Agent Core

`AgentCore` remains a task-agnostic bounded loop. Its eventual stable responsibilities are:

- pass task instructions and available tools to `ModelGateway`;
- execute only allowed tool calls;
- enforce invocation budgets;
- propagate cancellation and deadlines;
- validate the final structured result through the Task Profile;
- return usage, tool trace, provenance, and input revision information;
- normalize model, tool, timeout, cancellation, and validation failures.

It does not own:

- application triggers or cruising mode;
- job deduplication, retry schedules, or background concurrency;
- UI conversation state;
- author confirmation;
- direct manuscript writes;
- artifact lifecycle transitions;
- AI Memory merge policy;
- view-specific graph construction.

This keeps the Core reusable without turning it into a workflow engine.

### 3. Make Task Profile the extension seam

A Task Profile is a versioned declaration for one kind of bounded reasoning. The conceptual contract is:

```ts
type TaskProfile<Input, Output> = {
  id: string;
  version: number;
  channel: "interactive" | "background";
  prompt: string;
  tools: ToolGrant[];
  budget: InvocationBudget;
  privacy: PrivacyRequest;
  freshness: FreshnessPolicy;
  parseInput(value: unknown): Input;
  parseOutput(value: unknown): Output;
};
```

The exact TypeScript shape should be introduced only when a real task needs each field. The required semantics are:

- `id` and `version` identify prompt/output behavior for provenance and rebuilds;
- `channel` supplies safe defaults but does not create separate cores;
- `tools` grants named capabilities, not broad storage access;
- `budget` covers loop steps/model calls, tool calls, input/output tokens, wall time, and eventually estimated cost;
- `privacy` declares the maximum data classes the task may send;
- `freshness` states what input fingerprint must still match when a result is committed;
- input and output are schema-validated and versioned.

Persistence is not a generic `AgentCore` action. A task-specific application handler maps validated output into a transient response, AI Memory delta, AI-owned artifact, or proposed author action.

### 4. Treat tools as narrow capabilities

`ToolRegistry` is shared by both channels, but a profile receives only an allowlist. Tools declare:

- a stable name and input/output schema;
- required capability, such as manuscript read, author-annotation read, AI-memory read, or candidate proposal;
- privacy/data class exposed by the result;
- whether execution is local and deterministic;
- support for `AbortSignal` and a deadline;
- optional result-size accounting for budgets.

Tools should receive an invocation-scoped context containing IDs, granted readers, revision scope, and cancellation—not the entire application `Store`. Selection-specific data is optional. This permits a background chapter task, a project-wide view task, and Stuck? to use the same registry without pretending every invocation has a text selection.

Write-like tools may create typed candidates in invocation-local state. They do not mutate the manuscript or author annotations. Application commands perform durable writes after policy checks and, where required, explicit author confirmation.

### 5. Use Job/Scheduler only for application-level work

A Job is a persisted description of an intended task invocation, not an Agent thought step:

```text
Job
  id, task profile id/version, channel
  project and input scope
  input fingerprint
  priority and not-before time
  state: queued | running | succeeded | failed | cancelled | superseded
  attempt count and compact error category
  created/started/finished timestamps
```

The Scheduler provides:

- interactive priority over background work;
- a small background concurrency limit, initially one;
- deduplication by task, scope, and input fingerprint;
- coalescing of changed block IDs before a job starts;
- cancellation or supersession when inputs change;
- project/session/monthly budget checks;
- bounded retry only for retryable infrastructure failures;
- crash recovery for persisted background jobs.

Interactive Stuck? does not need a durable queue in V0. It may use the same invocation API directly while still producing an invocation record. Durable jobs are introduced only when background execution exists.

### 6. Keep three kinds of durable truth separate

Hobbes must distinguish:

1. **Author-owned facts**: manuscript text, author annotations, and later inspiration cards. These are never silently rewritten by AI.
2. **AI Memory**: Hobbes's private, structured, rebuildable understanding of the work.
3. **Artifacts**: typed outputs presented to the author or consumed by a view.

#### AI Memory

AI Memory is not a chat transcript and is not the annotation lane. Its smallest useful unit is an evidence-backed claim:

```text
Claim
  id and claim type
  subject, predicate, structured value
  authority: manuscript-derived | author-confirmed | ai-inference
  confidence and uncertainty
  evidence references
  input fingerprint and producer profile version
  freshness: current | stale
  optional supersedes/superseded-by links
```

Author-confirmed information may be mirrored into the claim layer for retrieval, but the author annotation remains the authoritative source. Clearing or rebuilding AI Memory must never delete author-owned data. The user must eventually be able to inspect, clear, and rebuild AI Memory.

The first implementation should use a few typed claim records and ordinary SQLite queries. It should not introduce a general graph database, ontology engine, embeddings store, or arbitrary triple editor.

#### Artifact Store

An Artifact is a versioned, AI-owned result with a specific product meaning, for example an AI comment, a Stuck? response candidate, or a cached relationship-view projection. Every durable artifact records:

- artifact type and schema version;
- producer Task Profile and model invocation;
- project/document scope;
- evidence references;
- input fingerprint;
- created and updated timestamps;
- freshness and artifact-specific lifecycle fields.

Artifacts are not author facts. An artifact may be deleted or rebuilt without changing the manuscript or author annotations.

The generic artifact lifecycle is deliberately small:

```text
transient candidate
  -> committed current artifact
  -> stale after relevant input change
  -> superseded after a replacement commits
  -> deleted by user action or retention policy
```

Only validated, policy-approved candidates are committed. Task-specific states such as read, dismissed, or promoted sit alongside this lifecycle rather than redefining freshness. Superseded artifacts may be retained for provenance or cleaned up by a declared retention policy; they are not returned as current results.

### 7. Define evidence and revision semantics before background work

Every durable AI-derived claim or artifact binds to both evidence and an input fingerprint.

An evidence reference contains at least:

- document ID and input revision;
- an anchor or stable block ID when available;
- exact quote for inspection and recovery;
- evidence role, such as support, contradiction, or context.

The input fingerprint records all inputs whose change can invalidate the result: relevant document revisions or content hashes, author-annotation revision, AI-memory generation, and Task Profile version. A result may commit only if its required fingerprint still matches.

Freshness is not the same as correctness:

- `current` means the recorded inputs still match;
- `stale` means a relevant input changed and the result has not been revalidated;
- a current result can still be an uncertain or wrong inference;
- a stale result can remain historically inspectable but must not be presented as current understanding.

V0 may conservatively use whole-document revision equality, as Stuck? does now. Later background work may invalidate by changed stable block IDs to avoid recomputing an entire chapter. Silent rebinding to different text is forbidden.

### 8. Give AI comments their own domain and lifecycle

An AI comment is a user-visible Artifact owned by Hobbes. It is not an `Annotation` and never appears in the author annotation lane by default.

A single enum such as `new | read | dismissed | promoted | stale` mixes attention, resolution, and freshness. Use separate axes:

```text
AIComment
  attention: new | read | dismissed
  resolution: open | promoted
  freshness: current | stale
  deleted_at: optional timestamp
  promoted_annotation_id: optional author annotation ID
```

Lifecycle rules:

- creation starts as `new`, `open`, and `current`;
- opening the comment changes `new` to `read` without changing its validity;
- dismissing hides it from normal attention surfaces but preserves it until deletion or cleanup;
- relevant manuscript or author-fact changes mark it `stale` independently of read/dismissed state;
- re-analysis may confirm it, replace it with a new comment, or leave it stale;
- promotion creates a new author annotation through an explicit author-confirmed command and links the comment to it;
- promotion never changes the AI comment itself into an author fact;
- deleting an AI comment affects only the AI-owned artifact;
- deleting or clearing AI Memory must not delete the promoted author annotation.

Each comment must show or open its evidence, uncertainty, and freshness. A stale comment should not create a new low-attention signal.

### 9. Generate views from shared understanding

Plot-clue, character-relationship, and reader-mind views are queries or projections over shared claims plus manuscript order. They do not maintain separate truths.

For example:

- a plot-clue view selects clue introduction, reinforcement, apparent resolution, and unresolved-question claims;
- a character-relationship view selects entity and relationship claims with evidence and validity intervals;
- a reader-mind view filters claims by what is evidenced before a chosen reading position and distinguishes belief from author-hidden truth.

A view may cache a layout or projection for performance, but the cache records the source claim generation and can be discarded. View-specific UI state such as node positions, filters, and collapsed groups may persist separately because it is presentation state, not project truth.

The first relationship implementation should support only the claim types demanded by a real view. It should not define a complete literary knowledge graph in advance.

### 10. Define cruising as attention policy, not an always-running Agent

Cruising mode is a project-level product setting:

| Mode | Background behavior | Presentation behavior |
|---|---|---|
| Off | No policy-triggered model jobs. Interactive tasks remain available. | No proactive signals. Existing AI-owned artifacts remain inspectable. |
| Quiet | Eligible maintenance jobs may run within budget. | Results update inspectable understanding and inboxes without manuscript markers or attention requests. |
| Companion | Same bounded maintenance, with stricter value thresholds for surfacing. | A high-value current AI comment may create a subtle, dismissible signal; never a pop-up or focus change. |

Eligible trigger inputs are editor events, not model calls:

- a durable edit batch records dirty block IDs;
- idle detection may make accumulated changes eligible;
- chapter switch or explicit save may shorten the delay;
- project close persists pending dirty scope but does not delay closing to run AI;
- reopening may resume eligible maintenance only after the manuscript is usable.

Initial policy rules for a future implementation:

- never invoke on every keystroke;
- do not count IME composition as idle;
- require all pending manuscript saves to finish before capturing an input revision;
- use a meaningful quiet period, initially measured in tens of seconds, not a tiny debounce;
- merge repeated edits to the same scope;
- deduplicate unchanged content hashes;
- pause or cancel background calls when an interactive task starts or the author resumes sustained typing;
- cap concurrent background work at one until measurement justifies more;
- stop scheduling when the project, session, or monthly budget is exhausted;
- switching cruising off or choosing a temporary pause cancels queued background jobs, requests cancellation of running jobs, and preserves already committed AI-owned artifacts;
- surface failure only in a passive status area unless data integrity is at risk;
- never block editing, saving, chapter switching, or closing;
- do not replay a stale result as a fresh notification after restart.

“Companion” changes when valuable results are surfaced, not how often the model is allowed to interrupt.

### 11. Share primitives, not behavior, across the two channels

Interactive and background tasks share:

- Agent Core and ModelGateway;
- Tool Registry and capability checks;
- structured input/output validation;
- evidence and input-fingerprint semantics;
- invocation budgets, privacy checks, cancellation, errors, usage, and provenance;
- read access to author facts and AI Memory;
- Artifact Store types where a product artifact is needed.

They differ in:

| Concern | Interactive | Background |
|---|---|---|
| Initiation | Explicit author action | Trigger Policy after application events |
| Priority | Immediate | Yield to editing and interactive work |
| Latency | User is waiting | Delay and batching are expected |
| Scope | Usually selection/local chapter | Changed blocks, chapter, or bounded project slice |
| State | Short visible session; often transient | Persisted job state and resumable maintenance |
| Retry | Usually report a concise failure | Retry bounded transient failures quietly |
| Result | Visible response or candidate action | AI Memory delta or AI-owned Artifact |
| Persistence | Often only after author confirmation | Automatic only into AI-owned, rebuildable stores |
| Presentation | Open surface requested by author | Hidden, inboxed, or low-attention signal by mode |
| Cancellation | Author cancel, timeout, input revision change | Supersession, typing resumes, budget, shutdown |

The background channel never gains implicit permission to edit the manuscript or create author annotations.

## Current skeleton review

### Boundaries already pointing in the right direction

- `AgentCore` depends on `ModelGateway`, `TaskProfile`, and `ToolRegistry`, not on Electron or a concrete model SDK.
- Tool allowlists and permissions are enforced outside the model.
- The final task output is parsed by the profile.
- `StuckService`, rather than `AgentCore`, owns the two-round product flow and author confirmation.
- Stuck? rejects a save after the document revision changes.
- `AnnotationKind` contains only `author-intent` and `author-note`; SQLite enforces the same boundary.
- AI candidates are transient and cannot silently enter the annotation lane.
- Document saves use optimistic revision checks, and IPC remains narrow.

These boundaries should be preserved.

### Couplings and gaps that would block extension

| Current coupling or gap | Why it matters | Smallest correction when needed |
|---|---|---|
| `TaskProfile.permissions` is only `readDocument/writeDocument`, and `save` is fixed to `confirmed-intent-only`. | It encodes Stuck? policy in the general profile and cannot express memory, artifact, privacy, or channel differences. | Replace booleans with named capability grants; move durable commit policy to the application handler. |
| `ToolContext` always contains one `document`, one `anchor`, and a `Store` limited to annotations. | Background chapter/project tasks and non-selection views do not have this shape; passing a Store also broadens tools over time. | Use invocation scope plus narrow readers; make selection/anchor optional task input. |
| Tools are synchronous and receive no cancellation or deadline. | Real retrieval and future local indexing may be asynchronous; model cancellation would not stop tool work. | Allow async tools and pass `AbortSignal`/deadline. |
| `AgentCore.withTimeout` rejects locally but does not cancel `ModelGateway.next`. | A timed-out cloud request can continue spending tokens and later complete. | Add `AbortSignal` to the gateway and abort on timeout/cancel. |
| Budgets use a JSON-length token estimate and do not record actual usage or cost. | This is adequate for a mock but not enforceable or auditable with a real provider. | Keep a preflight estimate, then return provider usage and enforce turn/output/time limits. |
| `ModelGateway` has no output schema, provider capabilities, privacy request, usage, or provenance. | A real provider could leak SDK assumptions upward and cannot satisfy the V0 audit gate. | Add a Hobbes-owned generation request/result contract before the real provider. |
| `AgentResult` exposes steps and tool names only. | There is no invocation ID, prompt/profile version, input revision, usage, or normalized finish reason. | Return an invocation summary suitable for provenance without storing manuscript content in logs. |
| Stuck sessions live only in an in-memory map. | Acceptable for V0, but not a base for crash-resumable background jobs. | Keep Stuck transient; introduce a separate persisted Job only with background execution. |
| `AnnotationCandidate` has only text and anchor. | It cannot represent evidence, producer, uncertainty, lifecycle, or stale state. | Do not expand `Annotation`; introduce `AIComment` as a separate Artifact when comments are implemented. |
| The storage port combines manuscript and author annotations and has no AI-owned repositories. | Adding AI rows to `annotations` would pollute author truth; adding all runtime tables to `Store` would create a monolith. | Add separate narrow ports for jobs, AI Memory, artifacts, and invocations only as features arrive. |
| Revision checking is whole-document equality. | Safe but overly strict for long-lived background results and cannot explain partial invalidation. | Retain it for V0; later add content fingerprints and changed-block invalidation. |
| `createTools` is one fixed global composition. | Each new tool edits a central factory even if unrelated to a task. | Allow feature modules to register tools during application composition; duplicate names remain an error. |
| `MockModel` branches directly on `taskId === "stuck"`. | Fine for the skeleton but not a reusable contract-test provider. | Future profile tests should use scripted model steps independent of task names. |
| The Hobbes panel directly embeds `StuckPanel`. | Additional interactive tasks could become more buttons in one sidebar. | Add task-specific entry surfaces anchored to manuscript intent; do not build a generic chat or view registry in V0. |

None of these gaps requires a background subsystem now. They identify where to change the contract immediately before the first feature that needs it.

## Minimum interfaces to reserve before V0

V0 should remain the real-model Stuck? milestone. Before or during that work, reserve only what V0 itself needs and what would otherwise create a near-term dead end:

1. Give each Task Profile an explicit version and structured input/output contract.
2. Pass an `AbortSignal` and deadline through Agent Core, ModelGateway, and asynchronous tools.
3. Return an invocation summary containing profile version, provider/model, prompt/schema version, tool trace, finish reason, actual usage when available, and input document revision.
4. Make tool grants named capabilities and stop treating `writeDocument` as a normal Agent permission. Manuscript mutation remains outside the Core.
5. Keep persistence in the application service: Stuck? returns a candidate; confirmation creates an author annotation.
6. Record enough input scope to reject stale Stuck? output and later generalize to fingerprints.

It is acceptable for V0 to keep:

- in-memory Stuck sessions;
- whole-document revision freshness;
- a manually composed tool registry;
- one interactive Task Profile;
- no generic Job, AI Memory, Artifact Store, Trigger Policy, or presentation registry.

## Explicitly deferred until after V0

- cruising-mode UI and policy-triggered model calls;
- persisted background Job/Scheduler tables;
- AI private long-term memory and rebuild tooling;
- AI comments and their inbox/markers;
- claim extraction and incremental invalidation by block;
- plot, relationship, and reader-mind views;
- view projection caches;
- embeddings or a vector database;
- a general knowledge graph or ontology;
- multi-model routing and automatic quality tiers;
- cross-project memory, cloud sync, MCP, sub-agents, or mobile execution;
- a generic workflow DSL or plugin framework.

These features should be pulled in by validated tasks, not built as an empty platform.

## Extension examples

### Example A: Stuck? interactive task

```text
User command: select text and invoke Stuck?
Profile: stuck-v1, interactive, local manuscript/author-note read grants
Tools: read selection, nearby text, document, author annotations
Output: structured recognition, question, and later intent candidate
Commit: only an explicit Save command creates an author-intent annotation
View: bounded Stuck? panel
Trigger: none; user only
```

The Agent Core does not know about the two visible rounds or author annotation save. `StuckService` owns them.

### Example B: background AI comment

```text
Application event: saved changed blocks become eligible after idle
Trigger Policy: chapter-comment-v1 in quiet/companion mode
Job key: task + chapter + changed-block fingerprint
Profile: background, manuscript/author-fact/AI-memory read grants
Output: zero or more evidence-backed AICommentDraft values
Commit: freshness check, then write AI-owned comments only
View: quiet inbox; companion mode may add one subtle current signal
```

No author annotation or manuscript text is created. Promotion is a later explicit application command. Agent Core is unchanged.

### Example C: character relationship view update

```text
Application event: chapter understanding is stale after a durable edit
Trigger Policy: relationship-understanding-v1 after idle or chapter switch
Profile: background, changed chapter and existing-claim read grants
Output: typed claim delta with evidence and uncertainty
Commit: freshness check, merge into AI Memory, supersede affected AI claims
View: query current relationship claims and compute a projection/layout cache
```

The view reads shared claims also used by review and reader-mind tasks. It does not own a separate relationship truth table. Agent Core is unchanged.

## Failure, privacy, and cancellation rules

- AI failure never blocks manuscript editing, saving, switching, closing, or export.
- Interactive cancellation should stop model and tool work promptly and leave no durable result unless the author already confirmed one.
- Background cancellation marks a job cancelled or superseded; late results fail the freshness check and cannot commit.
- Retry only timeout, rate-limit, and transient provider failures within task/job budgets. Do not retry schema errors or policy denials blindly.
- Renderer code never receives provider secrets. Model calls remain in main or a future isolated worker.
- Each task declares the maximum data classes it may send. The application computes the actual send scope and can present it to the user.
- Author annotations require an explicit privacy grant before leaving the device; hidden project material may be excluded by project policy.
- Logs contain IDs, sizes, timing, usage, and error categories—not manuscript or annotation contents.
- Clearing AI-owned state is recoverable through rebuild where possible and never changes author-owned state.

## Consequences

- Interactive and background tasks can share runtime infrastructure without sharing product behavior.
- The manuscript, author facts, AI understanding, and user-visible AI comments cannot silently collapse into one storage model.
- Graph-like views can grow from measured claim types without committing Hobbes to a full knowledge graph.
- Cruising remains an application attention and scheduling policy rather than a perpetual autonomous Agent.
- V0 stays small: the only immediate contract work is what the real Stuck? provider needs for cancellation, provenance, structured results, and freshness.
- Some future features will add new SQLite tables and ports, but their semantics are defined before their schema is implemented.

## Open product questions

1. In quiet cruising, should newly generated AI comments be visible only in an inspectable inbox, or should the sidebar show an unread count?
2. What threshold makes an observation valuable enough for a companion-mode manuscript signal, and can that threshold be evaluated reliably?
3. Should dismissed comments be retained indefinitely, retained for a cleanup window, or deleted immediately by default?
4. When a comment is promoted, should its wording be copied as-is, or must the author edit/confirm an explicitly author-voiced annotation?
5. Which author annotations may be sent to a cloud provider by default, if any?
6. What idle interval feels unobtrusive on real writing sessions, and should battery/network state disable background work automatically?
7. Should reader-mind views default to the current cursor position, end of chapter, or an explicitly chosen reading position?

These questions affect policy and presentation, not the Agent Core contract.

## Validation gates before accepting this ADR

- The real Stuck? implementation can add cancellation, usage/provenance, and structured output without task-specific branches in Agent Core.
- A paper or test-only profile for a background AI comment can use the same Core and Tool Registry without requiring a selection-shaped context.
- AI comment promotion can be expressed as creating a separate author annotation, with no AI kind added to `AnnotationKind`.
- A relationship-view prototype can be generated from a small shared claim set and discarded/rebuilt without losing author data.
- Dogfood evidence justifies proactive/background behavior before any cruising scheduler ships.
