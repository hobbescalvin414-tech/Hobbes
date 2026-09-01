# Agent Runtime

> Archived design record. This file preserves the Runtime V1 rationale and original target design. It is not a current implementation guide. See `../agent-runtime.md`, `../architecture.md`, and `../status.md` for current rules and status.

- Status: Implemented Runtime V1 architecture; author-run *The Lake* product acceptance remains deferred
- Scope: a clean replacement for the V0 `AgentCore`
- Product surface: Stuck? first; chapter review, character discussion, AI comments, reader understanding, and cruising later
- Historical documentation rule: this was the condition proposed before Runtime V1 was integrated; it is no longer an active instruction

Historical implementation note (2026-08-31): the author deferred *The Lake* acceptance and authorized deletion of the legacy `AgentCore` before that acceptance. The later writing-experience increment addressed the separate editor and frontend work that blocked the test, but *The Lake* product acceptance itself remained outstanding at the time. Current status is tracked in `../status.md`.

## 1. Decision

Hobbes should reuse the proven substrate of mature coding agents without copying their product shape.

The reusable substrate is:

- a native tool-use loop with complete message and call-ID semantics;
- locally validated, per-tool schemas;
- structured error tool results and bounded protocol recovery;
- provider adapters and explicit capability negotiation;
- context accounting, large-result handling, automatic compaction, and invocation resume;
- content-bearing execution recovery plus content-free durable audit;
- versioned prompts, tools, context sources, terminal actions, providers, budgets, and trace sinks.

The parts that remain specific to Hobbes are:

- the manuscript, cursor, and current writing problem are the center of the interaction;
- data authority distinguishes current author statements, manuscript evidence, author annotations, project memory, reader understanding, and AI inference;
- the model proposes typed results while the application owns permissions, state transitions, and durable product data;
- visible interaction is brief and anchored to the manuscript rather than an open-ended chat;
- shell access, coding tools, sub-agents, and autonomous manuscript mutation are not implied by using a coding-agent-grade runtime.

The architectural strategy is:

> Reuse the shape and rigor of a mature agent harness, then replace its workspace model, prompts, tools, terminal actions, permissions, and presentation with writing-domain components.

This is a strong runtime with a deliberately narrow initial product exposure. Stuck? is its first task, not its architecture.

## Locked Decisions

These decisions are confirmed and should not be reopened during implementation unless product direction explicitly changes:

1. The old `AgentCore` receives no further architectural evolution. Runtime V1 is a clean implementation; after full V1 and real *The Lake* acceptance, it replaces the old implementation and the old `AgentCore` is deleted. Rollback uses Git, not a permanent Legacy/New product switch.
2. Product Session and Runtime Invocation are separate lifecycles.
3. A Task Profile is a declarative task contract. It never contains or implements its own Agent loop.
4. Current focus manuscript and a generous, adaptive nearby context are preloaded. Other material is read on demand through repeatable, ranged, queryable, and cursor-based tools.
5. Runtime V1 and real *The Lake* validation come first. V1 is not delivered until canonical protocol, fake-Provider tests, DeepSeek SSE, complete Stuck? migration, repeatable project reading, activity events, token accounting, large-result externalization, tool-result reduction, basic automatic compaction, old `AgentCore` deletion, and real acceptance all finish. Cross-restart resume, cruising, graph projections, Anthropic, and a second task remain later work.
6. Every Task and every independently invoked phase declares its own primary terminal action. The Runtime has no universal business-level completion payload.
7. Provider SSE is a transport capability, not a requirement for token-by-token chat UI. Electron uses internal runtime events and typed IPC to expose only selected low-attention progress.
8. `ProjectContext` identifies the current project and focus document; it is not a chapter allowlist. Authorized project-read tools may read any chapter in the current project.
9. Evidence, usage, trace, and diagnostics are produced by the Runtime. V1 terminal payloads contain only fields indispensable to the task.
10. V1 does not pre-install auxiliary suggestions, model-selected evidence, generalized scope objects, or other speculative extension fields in its public interfaces.
11. Model Output Minimalism is mandatory: models emit bounded coherent actions or bounded homogeneous batches; programs generate IDs, evidence, state, metadata, associations, and final complex artifacts. Minimalism reduces ambiguity and system-owned fields, not useful action size.
12. Task Profiles describe tasks, not infrastructure policy. Recovery, context management, compaction, retry, usage accounting, and emergency protection are uniform Runtime responsibilities.
13. The Agent normally continues until the Task's primary terminal action succeeds. Ordinary fixed step, tool-call, token, cost, or no-progress counts are diagnostics, not normal stopping conditions.

## 2. Status, authority, and document drift

This document is a design proposal. It intentionally differs from parts of the current implementation and current fact documents:

- the current V0 preloads the author's difficulty and a memory digest but reads the visible selection and nearby text through one-use tools; the target preloads the focus context directly;
- current read tools disappear after successful use; the target supports repeated, ranged, and cursor-based reads;
- current `AgentCore` embeds Stuck?-specific exploration/finalization logic; the target runtime is task-neutral;
- current model configuration assumes one OpenAI-compatible request shape; the target resolves capabilities per provider and model;
- current audit is content-free and cannot reconstruct an invocation; the target adds a separate local Execution Journal while retaining a content-free Audit Log;
- current documentation defers a public plugin framework. This proposal keeps that boundary: the first implementation uses explicit in-process components, not MCP, third-party loading, a marketplace, or a generic service locator.

When this document conflicts with current code, it describes the intended replacement. When it conflicts with product authority, the order remains:

```text
current explicit author statement
  > current manuscript and author annotations
  > older active project memory
  > AI inference
```

## 3. Product invariants and current-stage policy

### 3.1 Durable invariants

1. The manuscript and editor remain the visual and semantic center of Hobbes.
2. The application, not the model, owns durable product-state transitions.
3. Every model-visible source has scope, authority, revision or generation facts where applicable, and provenance.
4. Provider, tool, compaction, journal, trace, or AI failure must not block editing or saving.
5. Background triggering and cruising policy remain outside the Agent loop.
6. New tasks should normally add task configuration and domain components rather than change the runtime loop.
7. Runtime recovery data must not silently become project memory, author annotation, or manuscript truth.

### 3.2 API-key boundary

Hobbes treats manuscript text, prompts, SQLite data, Execution Journals, and Content Reference Storage as ordinary local application data under the user's filesystem permissions. The Runtime does not define a local security or privacy policy system.

Provider API keys are the exception. An API key:

- must not enter the repository;
- must not be exposed to the Renderer;
- must not be stored in ordinary SQLite business data;
- must not be inserted into prompts, tool results, Execution Journals, Audit Logs, traces, or diagnostic recordings;
- must not be sent anywhere except the selected Provider authentication channel;
- must be redacted from configuration and transport errors.

Provider data-sending scope and disclosure are product UI responsibilities. They are not fields on Task Profile.

### 3.3 Current-stage restrictions, not permanent runtime limitations

The first implementation grants no manuscript-write capability. The Agent may produce an annotation, replacement, insertion, or generated-prose candidate, but cannot apply it.

This is a current product policy, not a permanent runtime limitation. A future manuscript-edit capability may be added only with:

- an opt-in product mode;
- a visible diff or candidate artifact;
- explicit author confirmation;
- revision checks and an atomic application command;
- undo and provenance;
- a complete disable switch.

The runtime models permissions and effects generally, while initial Task Profiles receive manuscript/project read access and transient candidate output only.

## 4. Reproducible research basis

The following sources informed the design. Direct code evidence, design borrowing, and Hobbes-specific conclusions are distinct.

### 4.1 minicode4j

- Local source: `/Users/bytedance/minicode4j-main`
- Inspected commit: `5ae41973a17af54d63436173defa8757abf73917`
- Direct evidence:
  - `src/main/java/minicode/core/loop/AgentLoop.java`
  - `src/main/java/minicode/tools/registry/ToolRegistry.java`
  - `src/main/java/minicode/context/manager/ContextManager.java`
  - `src/main/java/minicode/model/openai/OpenAiModelAdapter.java`
  - `src/main/java/minicode/model/anthropic/AnthropicModelAdapter.java`
- Borrowed mechanisms: typed message history, same-ID error results, validation before execution, safe compaction boundaries, large-result replacement, and explicit persistence plans.
- Not established by this source: a complete Provider capability matrix or a writing-domain authority model.

### 4.2 Claude Code

- Archive supplied for this research: `/Users/bytedance/Library/Containers/com.tencent.xinWeChat/Data/Documents/xwechat_files/wxid_1pxpbjkksdb922_0c8a/msg/file/2026-08/claude-code-sourcemap-main.zip`
- Package identity: `@anthropic-ai/claude-code` version `2.1.88`
- Source status: restored source from the distributed source map, not the original repository layout
- Direct evidence:
  - `restored-src/src/Tool.ts`
  - `restored-src/src/services/tools/toolExecution.ts`
  - `restored-src/src/QueryEngine.ts`
  - `restored-src/src/query/stopHooks.ts`
  - `restored-src/src/services/compact/autoCompact.ts`
  - `restored-src/src/services/compact/microCompact.ts`
- Borrowed mechanisms: Zod validation, native tool-result errors, structured terminal output, stop hooks, compaction boundaries, and failure circuit breakers.
- Not copied: shell/file permissions, infinite REPL behavior, direct memory-file writes, and coding-specific tools.

### 4.3 DeepSeek Harness

- Repository: `https://github.com/deepseek-ai/DeepSeek-Harness.git`
- Inspected commit: `cd5ef8148158c3a752a658978873241fdf8e2bbc`
- Direct evidence:
  - `docs/architecture.md`
  - `packages/core/agent/src/runtime-types.ts`
  - `packages/core/session/src/types.ts`
  - `packages/core/session/src/invariant.ts`
  - `packages/core/session/src/repair.ts`
  - `packages/core/tools`
  - `packages/core/agent-loop`
- Borrowed mechanisms: capability seams, append-only session events, durable/live event separation, event-derived replay, and the rule that model-visible state must be reconstructable.
- Adaptation: Hobbes uses an explicit composition root first, not DSH's full dynamic plugin tree.

### 4.4 Pi

- Repository: `https://github.com/badlogic/pi-mono.git`
- Inspected commit: `853a80d26c90a14c1886f0ebb8ffaae133ca2185`
- Direct evidence:
  - `packages/agent/src/agent-loop.ts`
  - `packages/agent/src/types.ts`
  - `packages/agent/src/agent.ts`
  - `packages/ai/src/types.ts`
  - `packages/ai/src/api/transform-messages.ts`
  - `packages/ai/src/utils/validation.ts`
  - `packages/coding-agent/src/core/agent-session.ts`
- Borrowed mechanisms: canonical agent messages, provider-specific compatibility, explicit capability flags, context transformation, next-turn preparation, synthetic results for incomplete tool rounds, and refusal to execute possibly truncated tool calls.
- Not copied: open-ended steering/follow-up chat and coding-specific shell/edit behavior.

These sources demonstrate mechanisms, not that their source code can be copied unchanged or that every experimental path is enabled in production.

## 5. Target architecture

```text
Product Session / background Job
  -> application task handler
     -> flush, revision/generation, Provider-send disclosure, and permission boundary
     -> Runtime Invocation
        -> RuntimeComponents
           -> Task Profile
           -> Context Assembler, Contributors, and Sources
           -> Canonical Messages
           -> Provider Adapter
           -> Tool Executor
           -> Terminal Action Validator
           -> Runtime accounting, recovery, and emergency guardrails
           -> Execution Journal
           -> Audit Log and Trace Sink
     <- RuntimeOutcome containing the validated primary terminal value and diagnostics
     <- factual Runtime activity events
        -> application Activity Projector
        -> typed Electron IPC
        -> optional low-attention UI status
  -> application commit policy
     -> transient response, AI artifact,
        author-confirmed annotation, or future confirmed manuscript edit
```

### 5.1 Runtime responsibilities

The runtime owns:

- one invocation's canonical message and execution history;
- provider requests and normalized responses;
- native tool-call execution and call-ID pairing;
- local schema and domain validation;
- protocol repair and recoverable provider failure handling;
- context accounting, result reduction, compaction, and invocation checkpointing;
- usage and progress diagnostics plus uniform Runtime recovery and emergency guardrails;
- primary terminal action validation and Runtime-generated diagnostics;
- normalized usage, cost, provenance, execution events, and audit metadata.

It does not own:

- when proactive or background work should run;
- Product Session state or an infinite conversation;
- author confirmation;
- manuscript, annotation, project-memory, or artifact commit policy;
- post-invocation artifact lifecycle;
- product-specific presentation.

### 5.2 First-version composition, not a service locator

The first implementation uses one explicit composition root:

```ts
type RuntimeComponents = {
  provider: ProviderAdapter;
  tools: readonly ToolDefinition[];
  contextContributors: readonly ContextContributor[];
  contextSources: readonly ContextSourceDefinition[];
  terminalActions: readonly TerminalActionDefinition[];
  executionJournal: ExecutionJournal;
  auditLog: AuditLog;
  traceSink: TraceSink;
  clock: Clock;
  ids: IdGenerator;
};
```

First-version interfaces:

- `ProviderAdapter`
- `ToolDefinition`
- `ContextContributor`
- `ContextSourceDefinition`
- `TerminalActionDefinition`
- `ExecutionJournal`
- `AuditLog`
- `TraceSink`

First-version ordinary versioned objects:

- `TaskProfile`
- prompt sections
- tool grants
- context plan
- Provider capability declarations

A Registry is introduced only when runtime selection by stable ID is actually needed, such as multiple configured Providers or several installed Task Profiles. Dynamic plugin loading, public plugin APIs, MCP, hot reload, and a marketplace are deferred.

Runtime V1 implements only the components required for the canonical loop, deterministic fake Provider tests, DeepSeek SSE, repeatable project reading, activity projection, Stuck?, and basic automatic context management. Cross-restart resume, Anthropic, cruising, graph projections, and a second task stay behind later boundaries instead of being built speculatively.

## 6. Product Session and Runtime Invocation

These are different lifecycles.

### 6.1 Product Session

A Product Session is an application-owned interaction. Stuck? is one Product Session containing:

```text
Runtime Invocation A
  -> present_stuck_question
author answers in the application
Runtime Invocation B
  -> propose_marginal_note
author saves or discards
Product Session closes
```

The author answer is application state passed into a new invocation. It is not a resumed model conversation by default.

Within one Stuck? Product Session, the application carries this explicit shared state across Invocation A and B:

- the author's difficulty;
- the validated recognition;
- the consequential question;
- the author's answer;
- document and project identity plus explicit revision/generation facts.

Different Stuck? Product Sessions do not inherit conversational transcript, hidden model reasoning, Provider-opaque state, or previous Invocation tool history. Each new Product Session assembles context again from current manuscript, Author Annotations including confirmed `author-intent`, active Agent/Project Memory, and future evidence-backed derived views. This prevents an old conversation from becoming an undeclared source of truth.

### 6.2 Project context

Runtime V1 uses a minimal project identity:

```ts
type ProjectContext = {
  projectId: string;
  currentDocumentId: string;
  currentDocumentRevision: number;
};
```

`ProjectContext` is used to:

- isolate all reads to one project;
- identify the current focus document;
- validate the revision of the current manuscript context.

It is not a list of permitted chapters. Once a Task grants project manuscript read access, its tools may read any chapter belonging to `projectId`. Each non-current chapter read returns and internally binds that chapter's own document revision.

Tools may accept a `documentId`, range, query, or cursor, but the Runtime/application reader verifies that every resolved document belongs to `ProjectContext.projectId`. The model cannot widen project scope by supplying another project identifier.

Project-memory generation is carried by the project-memory Context Source or the specific application input that needs it. It is not placed in a generalized `scope` object. Other source-specific revision or generation values follow the same rule.

### 6.3 Runtime Invocation

A Runtime Invocation owns one bounded model/tool process and one primary terminal action. Runtime V1 records enough execution state for diagnostics and deterministic replay; resumable checkpoints are added in the post-V1 resume phase.

`suspended` is permitted only when an invocation awaits a typed continuation such as:

- an application permission decision;
- a required tool resource becoming available;
- a typed answer explicitly declared by the Task Profile.

Suspension has a checkpoint, expiry, and continuation schema. It cannot silently become an unlimited chat. Product-level multi-turn flows remain application-owned.

When resume is implemented, its granularity is one Runtime Invocation. Product Session recovery separately records which invocation completed and what application input is still required.

### 6.4 Application-facing Runtime handle

```ts
interface AgentRuntime {
  start<Input, Result>(
    task: TaskProfile<Input, Result>,
    input: Input,
    project: ProjectContext
  ): RuntimeHandle<Result>;
}

interface RuntimeHandle<Result> {
  result: Promise<RuntimeOutcome<Result>>;
  subscribe(listener: RuntimeEventListener): () => void;
  cancel(reason?: string): void;
}

type RuntimeOutcome<Result> = {
  value: Result;
  diagnostics: RuntimeDiagnostics;
};

type RuntimeDiagnostics = {
  invocationId: string;
  provider: string;
  model: string;
  usage: ProviderUsage;
  estimatedCostUsd?: number;
  startedAt: string;
  finishedAt: string;
  toolTrace: readonly RuntimeToolTrace[];
  errors: readonly RuntimeDiagnosticError[];
  internalEvidence: readonly EvidenceRecord[];
  sourceVersions: readonly SourceVersion[];
};
```

Subscription semantics:

- events are delivered in invocation sequence order;
- `subscribe()` returns an idempotent unsubscribe function;
- listeners added after completion receive no new events and use `handle.result` for the terminal outcome;
- completion, cancellation, or failure emits one terminal Runtime event and closes the event source;
- listener exceptions are isolated and cannot stop the Runtime or other listeners;
- `cancel()` is idempotent and propagates to Provider streaming, retry waits, and tools.

`AsyncIterable` remains inside Provider adapters for SSE. It is not the main Hobbes application interface.

## 7. Canonical protocol

### 7.1 Ordered content blocks

An assistant response may contain mixed text, reasoning, and tool calls in provider order. Tool calls are not a separate mutually exclusive assistant message type.

```ts
type CanonicalMessage =
  | {
      id: string;
      role: "system" | "user";
      content: readonly TextBlock[];
    }
  | {
      id: string;
      role: "assistant";
      content: readonly AssistantContentBlock[];
      completeness: "complete" | "incomplete";
      stop: CanonicalStop;
      provider: ProviderProvenance;
    }
  | ToolResultMessage
  | ContextSummaryMessage;

type AssistantContentBlock =
  | TextBlock
  | ProgressBlock
  | ReasoningBlock
  | ToolCallBlock
  | ProviderOpaqueBlock;

type ToolCallBlock = {
  type: "tool_call";
  callId?: string;
  toolName?: string;
  rawInput: string | JsonValue;
  parsedInput?: JsonValue;
  parseError?: ProtocolErrorDetail;
  completeness: "complete" | "truncated" | "unknown";
};

type ToolResultMessage = {
  id: string;
  role: "tool";
  callId: string;
  toolName: string;
  status: "ok" | "error" | "cancelled" | "rejected" | "skipped";
  content: readonly ToolResultBlock[];
};
```

The adapter retains `rawInput` even when parsing succeeds. This supports debugging, replay, and detection of Provider or parser drift.

### 7.2 Invalid and truncated calls

- Provider streaming deltas and partially received assistant envelopes are diagnostic trajectory, not canonical continuation messages. The adapter may append partial blocks to the Execution Journal for diagnostics, but it does not add them to canonical history.
- If the assistant envelope or a tool-call block is incomplete or truncated, the adapter discards that attempt from canonical continuation and either retries the Provider request or returns `provider-contract`. It does not manufacture a completed call from partial arguments and does not emit a ToolResult for a call that never became canonical.
- If the assistant envelope is complete, the tool call has a complete call ID, but its complete arguments contain invalid JSON or fail schema/domain validation, the runtime does not execute it and emits a matching error ToolResult with that call ID.
- If the Provider supplies no usable call ID, the runtime cannot construct a protocol-valid ToolResult and fails the request as `provider-contract`.
- If a mixed assistant response contains text and valid tool calls, their order is preserved. Text may be visible or hidden according to the Task Profile, but does not itself complete the task.
- If one call in a parallel batch is invalid, the execution policy decides whether independent valid calls may run. Terminal actions are never executed in a mixed batch.
- Orphaned tool calls introduced by cancellation receive `cancelled` or `skipped` results before checkpointing when call IDs exist.

Only an `AssistantMessage` with `completeness: "complete"` may enter canonical continuation history or cause tool execution. `ToolCallBlock.completeness` records block-level evidence, but an incomplete block makes the containing assistant envelope incomplete.

### 7.3 Reasoning and provider-opaque blocks

`ReasoningBlock` and `ProviderOpaqueBlock` are stored only when required for Provider continuation, replay, or protocol fidelity.

Rules:

- they remain local and content-bearing;
- they are excluded from the durable content-free Audit Log;
- they are never treated as evidence, project memory, or user-visible truth;
- Provider-opaque blocks may only be replayed to the same compatible adapter/model family;
- compaction may retain, replace, or drop them according to adapter requirements;
- if a Provider requires an opaque continuation token or reasoning signature, the Execution Journal preserves it until the invocation can no longer be resumed;
- cross-Provider replay begins from canonical visible messages and summaries, not incompatible opaque blocks.

### 7.4 Turn continuation and terminal semantics

A complete Provider response may contain ordered reasoning/opaque blocks, ordinary text or progress blocks, and one or more ordinary tool calls.

- reasoning and Provider-opaque blocks follow adapter retention rules and are never exposed as chain-of-thought;
- ordinary text and progress blocks enter canonical history and may inform later model turns;
- the UI does not stream those blocks token by token and uses Activity Projection for necessary progress;
- when ordinary tool calls are present, the Runtime executes valid calls, appends their results, and continues the loop;
- ordinary text and Provider `stop_reason` values cannot declare Task success;
- only successful local validation of the current Task Profile's primary terminal action completes the Invocation;
- the primary terminal has explicit turn-ending semantics and is called alone, without ordinary tools in the same terminal batch;
- if a complete response contains only intermediate text/progress and no ordinary tool or terminal action, the Runtime appends it to canonical history and prompts the model to take the next concrete action;
- repeated intermediate-only responses enter progress recovery rather than being accepted as a result.

### 7.5 Protocol invariants

- every assistant tool call with a call ID receives exactly one matching result;
- no tool executes before parse, schema, domain, and permission checks pass;
- compaction never separates a tool call from its result;
- plain assistant text cannot masquerade as a terminal action;
- a primary terminal action is the only tool call in its completing response; preceding text/progress blocks may remain canonical but do not change the terminal payload;
- Provider SDK types do not escape the adapter.

## 8. Schema ownership

Each tool, continuation, and primary terminal action has one executable schema from which JSON Schema is generated:

```ts
interface Schema<T> {
  parse(value: unknown): T;
  safeParse(value: unknown): ParseResult<T>;
  jsonSchema(): JsonObject;
  version: string;
}
```

Provider-side strict schema support is an optimization. Local validation is always authoritative. Hobbes must not maintain separate handwritten runtime and Provider schemas.

## Model Output Minimalism

Mature coding agents are reliable partly because the model emits bounded, tool-shaped actions while the program owns identity, validation, state, composition, and persistence. Hobbes follows the same rule.

Runtime V1 uses the established coding-agent interaction pattern directly:

```text
model emits native tool call
  -> Runtime parses and validates one bounded coherent action
  -> tool executes or receives a same-call-ID error result
  -> validated actions update invocation-local program state
  -> model emits the Task's bounded terminal tool call
  -> Runtime validates it and assembles RuntimeOutcome
```

There is no separate model-generated response envelope, universal artifact JSON, or Hobbes-specific meta-protocol layered on top of native tool use. The domain changes from code/files/shell to manuscript/context/candidates; the successful agent-loop protocol stays the same.

### Model responsibilities

The model may produce only:

- one bounded coherent action that expresses a complete, independently validatable and retryable intent;
- one bounded homogeneous batch whose elements share the same purpose and schema; or
- the bounded primary terminal arguments declared by the active Task Profile.

This does not require one tool call per field, sentence, observation, or relationship. Excessive fragmentation increases model turns, cost, latency, and program state without necessarily improving recovery.

For Stuck?, these are exactly:

```text
present_stuck_question({ recognition, question })
propose_marginal_note({ note })
```

These terminal actions remain extremely narrow because the product results themselves are small. They do not establish a rule that every future Task must return only one or two strings.

The model does not generate a wrapper containing `primary`, `auxiliary`, `evidence`, `usage`, `trace`, `state`, `provenance`, or other Runtime metadata.

### Program responsibilities

The Runtime and application generate or bind:

- invocation, request, call, evidence, artifact, and entity IDs;
- usage, cost, trace, diagnostics, Provider, and model provenance;
- EvidenceRecords and source binding;
- revision and generation values;
- permissions, approval, and persistence state;
- defaults and unambiguous derived fields;
- state transitions;
- ordering, deduplication, relationships, and final complex-object assembly.

`RuntimeOutcome<Result>` is assembled by the Runtime after terminal validation. It is never a model output schema.

### Complex artifacts use bounded coherent actions

A chapter-review Task must not ask the model to generate one object such as:

```ts
// Rejected design
{
  summary,
  comments: [...],
  characters: [...],
  clues: [...],
  readerState,
  evidence: [...],
  metadata
}
```

It should instead expose one or more bounded coherent actions that the Runtime or application accumulates. Appropriate shapes include:

```text
propose_observation({ kind, text })
propose_review_batch({ sectionRef, observations: [...] })
propose_relationship_batch({ relations: [...] })
propose_patch({ hunks: [...] })
finish_chapter_review({ summary })
```

The batch forms are valid when:

- the array has a declared and reasonable maximum size;
- every element has a homogeneous structure;
- the whole call expresses one consistent purpose and scope;
- the Runtime can validate the call as a whole or report element-level failures unambiguously;
- the output fits the configured Provider and task budget;
- the program still assigns IDs, validates references, removes duplicates, orders items, merges state, and builds the final artifact.

A coherent patch may contain several hunks when they represent one revision candidate. It need not be split into one call per hunk merely to appear more atomic.

Character relations and clue graphs follow the same rule. The model may propose a bounded homogeneous batch of relations from one scene or reading range; the program owns graph IDs, merging, deduplication, conflict handling, and projections.

### Choosing whether to split an action

Split a model action when:

- one call mixes unrelated objectives;
- the schema encodes several mutually exclusive workflows;
- partial failures need independent retries or permissions;
- the object is large enough to risk truncation or exceed the output budget;
- the shape requires many nullable fields, broad unions, or deep nesting;
- the model is being asked to generate system state or metadata.

Do not split merely because an action contains multiple items. Keep it together when it represents:

- a homogeneous set of observations for one chapter section;
- a bounded batch of candidate comments from one reading range;
- a set of relationship changes from one scene;
- multiple hunks in one coherent patch;
- work whose decomposition would add round trips without improving validation, permission isolation, or retry behavior.

### Schema complexity review

A model-facing schema should be split when it contains:

- deeply nested objects;
- unbounded or heterogeneous arrays;
- unions of many mutually exclusive shapes;
- many nullable fields;
- the same semantic fact in both `reason` and machine arguments;
- system IDs, revisions, authority, persistence state, or provenance fields;
- optional secondary data whose invalidity would reject the core action.

Runtime V1 does not implement a generic Artifact DSL. Extensibility comes from adding another bounded Tool, terminal action, or Task Profile. Model Output Minimalism means low ambiguity and no system-owned metadata; it does not mean the fewest possible characters or fields.

### `reason` is not an argument escape hatch

- machine-required values appear only in the bounded typed arguments;
- a short human-visible explanation may be a distinct field when the product requires it;
- explanation and control fields must not express the same required fact twice;
- the model is never asked to output internal chain-of-thought;
- the program does not recover missing arguments by interpreting `reason` or free text.

The program may validate, normalize unambiguous formats, add system-owned fields, bind context, and combine previously validated actions. It may not guess the model's intended action or silently reinterpret malformed output. Invalid action arguments receive a same-call-ID error ToolResult. For a bounded homogeneous batch, policy may reject the whole call or accept valid elements only when element-level status is explicit and deterministic. Repeated failure preserves already validated accumulated actions when safe or returns a typed failure; it never fabricates success.

## 9. Task, tool, terminal, and permission contracts

### 9.1 Minimal shared types

```ts
type AccessScope =
  | "manuscript:read"
  | "author-annotations:read"
  | "project-memory:read"
  | "runtime-content:read"
  | "application-action:request";

type ActivityKey = string & { readonly __activityKey: unique symbol };

type ContextPlan = {
  contributors: readonly string[];
  availableSources: readonly string[];
};

type TerminalActionGrant<Result> = {
  name: string;
  description: string;
  input: Schema<Result>;
};

type ValidationResult =
  | { ok: true }
  | { ok: false; code: string; message: string; retryableByModel: boolean };

type ToolContext = {
  invocationId: InvocationId;
  requestId: RequestId;
  signal: AbortSignal;
  deadline: number;
  project: ProjectContext;
};
```

These definitions are deliberately minimal. Runtime V1 should not introduce a generic policy language, arbitrary access-scope hierarchy, or distributed transaction abstraction.

### 9.2 Task Profile

```ts
interface TaskProfile<Input, Result> {
  id: string;
  version: string;
  input: Schema<Input>;
  objective: string;
  instructions: readonly PromptSection[];
  context: ContextPlan;
  tools: readonly ToolGrant[];
  primaryTerminal: TerminalActionGrant<Result>;
  providerRequirements: readonly CapabilityRequirement[];
  activityMappingKey: ActivityKey;
}
```

The Runtime understands only that the invoked Task Profile has one declared primary terminal action. It does not impose a global `complete`, `final`, or other business payload. A multi-phase product interaction uses a separate declarative Task Profile for each independently invoked phase. Stuck? therefore uses `stuckQuestionTask` and `stuckNoteTask`, with different terminal schemas.

A Task Profile contains declarations only. It selects context contributors/sources, tool grants, one terminal schema, Provider capability requirements, and an activity mapping key. It cannot provide a custom loop, recursively invoke itself, or bypass canonical protocol and Runtime guardrails.

`ContextPlan.contributors` declares context assembled before the first Provider request. `availableSources` declares additional Context Sources the Agent may access through granted tools. The plan contains no execution algorithm or infrastructure settings and no custom Agent loop.

### 9.3 Tool contract and grants

`candidate` is not an effect classification. Permission dimensions remain separate:

```ts
interface ToolDefinition<Input, Output> {
  name: string;
  version: string;
  description: string;
  input: Schema<Input>;
  output: Schema<Output>;
  access: readonly AccessScope[];
  effect: "none" | "external-transient" | "external-durable" | "local-durable";
  authority: "observe" | "suggest" | "request-application-action";
  approval: "never" | "task-grant" | "per-call" | "explicit-author-confirmation";
  parallelSafety: "parallel-safe" | "sequential";
  idempotency: "idempotent" | "idempotent-with-key" | "non-idempotent";
  repeatability: "repeatable" | "cursor-repeatable" | "single-use-by-domain";
  activity?: { key: ActivityKey; resourceType?: string };
  validate?(input: Input, context: ToolContext): Promise<ValidationResult>;
  run(input: Input, context: ToolContext): Promise<Output>;
}

type ToolGrant = {
  toolName: string;
  access: readonly AccessScope[];
  allowedEffects: readonly ToolDefinition<unknown, unknown>["effect"][];
  approvalOverride?: ToolDefinition<unknown, unknown>["approval"];
};

interface ContextContributor {
  id: string;
  version: string;
  activity?: { key: ActivityKey; resourceType?: string };
  contribute(input: unknown, project: ProjectContext): Promise<ContextContribution[]>;
}

type ContextContribution = {
  kind: string;
  content: JsonValue;
  authority: AuthorityClass;
  sourceVersion?: SourceVersion;
};

interface ContextSourceDefinition<Query, Output> {
  id: string;
  version: string;
  query: Schema<Query>;
  output: Schema<Output>;
  access: readonly AccessScope[];
  activity?: { key: ActivityKey; resourceType?: string };
  load(query: Query, context: ToolContext): Promise<Output>;
}
```

Initial Hobbes tasks receive:

- `manuscript:read`
- `author-annotations:read`
- `project-memory:read`
- transient output through the Task's primary terminal schema

They do not receive durable or external mutation tools.

The tool system follows coding-agent-grade invariants:

- each tool has one schema source for Provider JSON Schema and local parsing;
- calls use the Provider's native tool protocol;
- parse, schema, domain, access, and approval validation happen locally;
- a complete invalid call receives a same-call-ID error ToolResult;
- no tool executes before the complete assistant envelope and complete call block arrive;
- malformed or truncated calls are never guessed;
- repeatable tools remain available after successful calls;
- no-progress signals trigger recovery and strategy changes rather than mechanically disabling a tool;
- a new tool requires only its Definition, implementation, grant, and conformance fixtures, not a Loop change;
- Provider capability downgrade is explicit and testable.

### 9.4 Minimal primary terminal actions

Runtime V1 has one primary terminal schema per Task Profile and no generic auxiliary-suggestion mechanism.

For Stuck?, the complete model-generated structures are exactly:

```ts
type StuckQuestionResult = {
  recognition: string;
  question: string;
};

type StuckNoteResult = {
  note: string;
};
```

The terminal tool names are declared separately by the Task Profiles:

```text
present_stuck_question({ recognition, question })
propose_marginal_note({ note })
```

They contain no usage, trace, evidence, memory candidate, Provider data, or Runtime fields. Runtime metadata is returned through `RuntimeOutcome.diagnostics`.

Automatic project-memory extraction is not part of the Stuck? critical path in V1. A separate future Task may propose memory under explicit author control. Project memory remains available as a read-only Context Source.

## 10. Runtime-issued evidence

Evidence is entirely Runtime-managed in V1. The Context Assembler and tool executor record what the model actually saw in the current Invocation's Execution Journal:

```ts
type EvidenceRecord = {
  id: EvidenceId;
  invocationId: InvocationId;
  source: SourceRef;
  revision: RevisionRef;
  authority: AuthorityClass;
  visibility: "model-visible" | "application-only";
  contentRef: ContentRef;
  contentHash: string;
};
```

Evidence IDs and records are not included in Stuck? terminal schemas or product DTOs. The Runtime automatically records preloaded focus context, each model-visible tool result, its source revision, authority, and invocation scope. Diagnostics may expose internal EvidenceRecords to trusted application code, but the Stuck? handler normally consumes only `RuntimeOutcome.value`.

The model cannot create, modify, or select evidence in the V1 public protocol. If a future Task genuinely requires explicit source citation as part of its product result, that Task may introduce a task-specific model-selected evidence capability without changing the V1 Stuck? schemas or general Task Profile interface.

Compaction may replace evidence content in active context with summaries or references, but it cannot rewrite the EvidenceRecord.

## 11. Runtime state machine

```text
created
  -> preparing-context
  -> requesting-model
  -> validating-response
     -> executing-tools
     -> protocol-repair
     -> progress-recovery
     -> reducing-context
     -> compacting
     -> finalizing
     -> suspended
  -> terminal-candidate-ready
  -> succeeded

Any active state
  -> cancelled
  -> failed
  -> emergency-stopped
```

The state machine is event-driven. Lack of progress enters `progress-recovery`, not a normal terminal state. Fixed transition or model-turn limits exist only as extremely wide emergency fuses that normal use should never reach.

## 12. Context and reading strategy

### 12.1 Preloaded focus context

A Stuck? invocation starts with:

- selected text, or text around the current insertion point;
- a generous, adaptive window before and after the focus;
- the author's current description of the difficulty;
- chapter, project, document, anchor, and revision identity;
- relevant Author Annotations, including `author-note` and `author-intent`;
- relevant Agent-maintained Project Memory when configured;
- authority and task-boundary reminders;
- the primary terminal contract.

Reading the visible selection must not require a tool call. The nearby window should preferentially cover the current scene or paragraph group and may include many thousands of Chinese characters. Its size adapts to Provider context capacity, selection position, document structure, other required contributors, and expected output reserve. It must not default to a tiny fixed character window.

Preloading is not a substitute for exploration. The Agent may continue reading the current chapter, other chapters, annotations, or project-level context after the first request.

### 12.2 Composable Context Contributors

The Runtime assembles `ContextPlan.contributors` in a deterministic order. A contributor adds typed content and source-version metadata; it does not run an Agent loop.

Supported and planned contributors include:

- `FocusManuscriptContext`
- `GenerousNearbyManuscriptContext`
- `CurrentAuthorInputContext` for difficulty or current answer
- `AuthorAnnotationsContext` for both `author-note` and `author-intent`
- `ProjectMemoryContext` for Agent-maintained, revisable project memory
- `NovelGlobalDescriptionContext`
- `CharacterRelationshipContext`
- `PlotClueContext`
- `ReaderUnderstandingContext`
- `TimelineWorldStateContext`
- `StableProjectPersonaContext`

Adding a contributor changes composition and prompt assembly, not the Agent Loop.

Terminology is strict:

- author intent is an Author Annotation supplied by `AuthorAnnotationsContext`;
- Agent-maintained working hypotheses are Agent/Project Memory supplied by `ProjectMemoryContext`;
- Project Memory never inherits the authority of an `author-intent` annotation merely because both mention the same topic.

### 12.3 Reading is context-budgeted, not artificially page-limited

Novel-reading tools permit large chunks. Reading several thousand or tens of thousands of Chinese characters in one call is valid when the Provider, task, and budget allow it.

Runtime V1 provides coding-agent-grade, project-scoped read tools:

```text
get_manuscript_stats({})
read_full_manuscript({ targetChars? })
read_chapter({ documentId, targetChars?, cursor? })
read_manuscript_range({ documentId, startBlockId?, endBlockId?, cursor?, targetChars? })
search_manuscript({ query, documentIds?, cursor?, limit?, contextBeforeChars?, contextAfterChars? })
read_annotations({ documentId?, kinds?, cursor?, limit? })
read_project_memory({ query?, kinds?, cursor?, limit? })
```

`get_manuscript_stats` returns project/chapter word counts, character counts, chapter order, and approximate sizes so the Agent can choose a reading strategy.

It also returns project-level and per-chapter Author Annotation counts, split between `author-note` and `author-intent`.

`read_full_manuscript` requests the whole current project. If it fits the available context allocation, it returns the complete manuscript. If it does not fit, it explicitly returns ContentRefs and/or segmented continuation results with source revisions; it never silently truncates and claims completeness.

`read_chapter` may return an entire chapter or a large requested portion. `read_manuscript_range` and `search_manuscript` support targeted follow-up. Pagination and cursors exist for correctness when material is too large, not to force small reads.

The same tool may be called repeatedly with the same or different arguments. It does not disappear after a successful call. A repeated call is not automatically no-progress: revision, cursor, range, query, or newly available content may make it productive.

There is no universal page or small-character limit. Defaults are tuning values, not protocol invariants.

Future relationship, clue, reader-understanding, timeline, and world-state tools register through the same ToolDefinition/implementation/grant path without changing the Loop.

The generic Runtime still provides `search_manuscript`, but Stuck? does not receive a grant for it. Its first turn starts with preloaded focus context, annotations, and project memory and, only if necessary, may make at most one size check, one additional manuscript-content read, and one relevant-annotation read before it must respond. Its second turn has no read-tool grants.

### 12.4 Result envelope

```ts
type ContextPage<T> = {
  items: T[];
  nextCursor?: string;
  complete: boolean;
  truncated: boolean;
  contentRefs?: ContentRef[];
  sourceVersions: SourceVersion[];
  estimatedTokens: number;
};
```

`ContextPage` is the model-visible result. The Runtime separately creates internal EvidenceRecords for the page content and does not place Evidence IDs into the tool payload.

Every tool result carries the actual revision or generation of each document or data source read. Cursor identity includes source revision and normalized query. It cannot silently continue against changed manuscript content. Project-memory generation is supplied by `read_project_memory` or `ProjectMemoryContext`, not `ProjectContext`.

### 12.5 Authority-aware layers

Context is assembled in layers:

1. runtime and product invariants;
2. Task Profile instructions and `StableProjectPersonaContext`;
3. current author input;
4. focus manuscript and nearby text;
5. current manuscript evidence and Author Annotations (`author-note`, `author-intent`);
6. active, relevant Agent/Project Memory;
7. reader-understanding projections;
8. invocation-local AI hypotheses;
9. recent tool and protocol history.

Compaction cannot erase the distinctions among `author-intent` annotations, manuscript fact, current textual effect, reader knowledge, Agent/Project Memory, and AI inference.

## 13. Runtime V1 automatic context management

Crossing a nominal context threshold is not itself a failure. Runtime V1 accounts for tokens, reduces or externalizes large results, and automatically compacts context when safe:

```text
large-result externalization
  -> remove superseded previews and duplicate observations
  -> microcompact old low-value tool results
  -> summarize completed exploration segments
  -> full invocation continuation compaction
  -> fail only if a valid Provider request still cannot be made
```

Runtime V1 includes at least:

- Provider-aware token accounting with reserved output space;
- explicit externalization for oversized tool results;
- tool-result reduction that preserves source versions and ContentRefs;
- compaction only at a complete tool-round boundary;
- a basic continuation summary containing objective, validated actions, source versions, and remaining work;
- an automatic compaction trigger based on physical context pressure;
- a compaction failure circuit breaker.

Cross-restart resume and advanced multi-level memory compaction remain later work.

### 13.1 Content reference storage

Large tool results and model-visible source material may be placed in local Content Reference Storage:

```ts
type ContentRef = {
  id: string;
  invocationId: string;
  mediaType: string;
  byteLength: number;
  sha256: string;
  storageClass: "ephemeral" | "session";
};
```

The active context retains a reference, relevant excerpts, source/revision metadata, and retrieval instructions. Content references are not project memory or user artifacts.

Storage rules:

- local only in the initial implementation;
- stored as ordinary local application data under the user's filesystem permissions;
- scoped to one Invocation or Product Session;
- deleted with the associated Execution Journal or earlier under a declared retention policy;
- never referenced from the durable content-free Audit Log except by non-reversible hash and byte length.

### 13.2 Compaction boundary

Compaction occurs only after a complete tool round. A compacted continuation contains:

- the task and unresolved objective;
- accepted primary or intermediate decisions;
- internal immutable EvidenceRecords and authority classes;
- useful content references;
- rejected hypotheses and relevant errors;
- remaining work;
- usage accounting, source revisions, current document revision, and suspension state.

The Execution Journal remains the recovery source while retained. A summary is a continuation aid, not canonical evidence.

### 13.3 Failure control

Compaction has its own retry and circuit breaker. If it cannot recover enough room, the Runtime may prepare the Task's terminal result from available evidence, request narrower application/author input, or return typed context exhaustion. It never fabricates successful completion.

## 14. Runtime accounting, progress recovery, and emergency guardrails

### 14.1 Diagnostic ledger

```ts
type RuntimeLedger = {
  work: { modelTurns: number; successfulToolCalls: number; evidenceTokens: number };
  protocolRepair: { malformedCalls: number; invalidInputs: number; orphanRepairs: number };
  finalization: { attempts: number };
  provider: { requests: number; retries: number };
  context: { currentTokens: number; peakTokens: number; reducedTokens: number; compactions: number };
  resource: {
    wallMs: number;
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
  };
  progress: {
    repeatedRequestFingerprints: number;
    repeatedResultHashes: number;
    turnsWithoutNewEvidence: number;
  };
  hardFuse: { transitions: number };
};
```

The ledger records behavior for diagnostics, activity projection, evaluation, and emergency detection. Model turns, tool calls, token usage, Provider requests, elapsed time, estimated cost, and repeated fingerprints are not ordinary Task termination limits.

### 14.2 Default continuation behavior

The Agent continues until the active Task's primary terminal action validates. There is no Task-level `maxSteps`, `maxToolCalls`, `maxCost`, or similar intelligence-depth control.

Provider request deadlines remain transport controls: a timed-out request may be retried or reported according to the Runtime's uniform recovery rules. They are not a hidden short deadline for the whole creative task.

### 14.3 No-progress recovery

Repeated request fingerprints, identical result hashes, and turns without new evidence are signals, not mechanical prohibitions. The Runtime responds progressively:

1. inject a concise reflection/next-action reminder;
2. encourage a different read range, query, or source;
3. reduce duplicate tool results or compact context;
4. ask the model to prepare the declared primary terminal action from available evidence;
5. suspend for typed application/author input when genuinely required.

Repeated reads remain valid when revision, cursor, range, query, or evidence coverage changes. No-progress detection must not ban a tool or end an otherwise productive investigation.

### 14.4 Emergency guardrails

Runtime-wide emergency guardrails are deliberately broad and should not trigger in normal use:

- explicit user cancellation;
- an unrecoverable Provider contract failure;
- application or process shutdown;
- a physical Provider context window that remains impossible to satisfy after result reduction and compaction;
- an extreme runaway-loop fuse protecting the process from an implementation or model failure.

The runaway fuse is not a Task setting and is not a product promise about reasoning depth. Cost, usage, requests, latency, and repetition remain observable even when they do not stop the task.

If the Runtime ultimately cannot continue, it returns a typed failure or requests typed application/author input. It never converts intermediate text into success or fabricates a terminal result.

## 15. Provider adaptation

### 15.1 Capability matrix

```ts
type ProviderCapabilities = {
  nativeTools: boolean;
  toolChoice: Set<"auto" | "required" | "specific" | "none">;
  strictJsonSchema: "unsupported" | "best-effort" | "enforced";
  parallelToolCalls: boolean;
  mixedTextAndToolBlocks: boolean;
  streamingToolArguments: boolean;
  nativeToolError: boolean;
  systemRole: "system" | "developer" | "separate";
  reasoningBlocks: boolean;
  promptCaching: boolean;
  responseResume: boolean;
  contextWindow: number;
  maxOutputTokens: number;
  usage: {
    input: boolean;
    output: boolean;
    cacheRead: boolean;
    cacheWrite: boolean;
    cost: boolean;
  };
};
```

### 15.2 Call context

```ts
type ProviderCallContext = {
  invocationId: string;
  requestId: string;
  attempt: number;
  signal: AbortSignal;
  deadline: number;
  resolvedCapabilities: ProviderCapabilities;
  usage: UsageAccumulator;
  cost: CostAccumulator;
};

type CanonicalRequest = {
  invocationId: string;
  requestId: string;
  model: string;
  messages: readonly CanonicalMessage[];
  tools: readonly ProviderToolDefinition[];
  primaryTerminal: ProviderToolDefinition;
  toolChoice: "auto" | "required" | { specific: string };
  maxOutputTokens: number;
};

interface ProviderAdapter {
  id: string;
  capabilities(model: string): ProviderCapabilities;
  stream(
    request: CanonicalRequest,
    context: ProviderCallContext
  ): AsyncIterable<ProviderEvent>;
  countTokens(request: CanonicalRequest): Promise<TokenEstimate>;
}
```

Adapter rules:

- streaming partial arguments accumulate only in attempt-local diagnostic state and optional Execution Journal events; they do not enter canonical continuation history;
- execution waits for a complete assistant envelope and complete call block;
- a stream ending before the envelope or arguments complete causes retry, discarded partial attempt, or `provider-contract`, never a fabricated ToolResult;
- a complete envelope containing complete but invalid arguments becomes a canonical call plus same-ID error ToolResult;
- mixed text/reasoning/tool blocks retain Provider order;
- parallel calls are exposed only when both Provider and tool definitions permit them;
- adapter fallback may change request features, not silently change business semantics;
- an orphan ToolResult is repaired only when its corresponding call can be proven from the Execution Journal; otherwise it is a Provider-contract failure;
- usage and estimated cost are accumulated for every attempt, including failed and retried requests;
- cancellation and deadline apply to streaming, retry delay, and response parsing.

Initial adapters are `DeepSeekChatAdapter`, an explicitly configured `OpenAICompatibleChatAdapter`, and later `AnthropicMessagesAdapter`.

### 15.3 Canonical Provider event stream

Runtime V1 defines a Provider-neutral event stream independent of any UI protocol:

```ts
type ProviderEvent =
  | { type: "response-start"; providerResponseId?: string }
  | { type: "block-start"; index: number; block: "text" | "reasoning" | "tool-call" | "opaque" }
  | { type: "text-delta"; index: number; text: string }
  | { type: "reasoning-delta"; index: number; value: ProviderOpaqueValue }
  | { type: "tool-call-start"; index: number; callId?: string; toolName?: string }
  | { type: "tool-arguments-delta"; index: number; raw: string }
  | { type: "block-end"; index: number }
  | { type: "usage"; usage: ProviderUsage }
  | { type: "response-end"; finishReason: ProviderFinishReason }
  | { type: "transport-error"; error: ProviderTransportError };
```

The adapter assembles these events into one complete assistant envelope. Multiple interleaved tool-call blocks retain their indexes and call IDs. Tool arguments are parsed only after their block and the enclosing assistant response complete successfully.

Runtime V1 must implement DeepSeek SSE and test:

- incremental text and tool arguments;
- more than one tool call in a response;
- usage frames and finish-reason normalization;
- cancellation while reading the stream;
- invocation deadline during connection, streaming, and retry delay;
- network interruption before a complete envelope;
- tool-call and assistant-envelope truncation;
- retry or `provider-contract` without leaking a partial attempt into canonical history.

### 15.4 Electron progress delivery

SSE terminates at the Provider adapter. Hobbes does not need a local HTTP SSE server. The Runtime publishes internal typed events in the Electron main process; IPC exposes only product-approved progress such as reading context, consulting another chapter, compacting, retrying, or waiting for permission. The Renderer need not display raw token deltas, reasoning blocks, tool arguments, or a streaming chat transcript.

### 15.5 Runtime Activity Projection

Provider streaming is valuable even when model text is not streamed to the UI. It lets the Runtime discover tool calls earlier, respond to cancellation promptly, collect usage and finish reasons, detect interruption, and emit timely activity facts so the author can tell that Hobbes is still working.

The Runtime emits factual, product-neutral activity events. It does not generate Chinese UI copy:

```ts
type RuntimeActivityEvent =
  | { type: "context/preparing"; invocationId: string; activityKey?: ActivityKey }
  | { type: "provider/requested"; invocationId: string; requestId: string }
  | {
      type: "tool/requested";
      invocationId: string;
      callId: string;
      toolName: string;
      resourceScope?: string;
      activityKey?: ActivityKey;
    }
  | {
      type: "tool/completed";
      invocationId: string;
      callId: string;
      toolName: string;
      outcome: "ok" | "error" | "cancelled" | "rejected" | "skipped";
    }
  | { type: "context/reducing"; invocationId: string }
  | { type: "context/compacting"; invocationId: string }
  | { type: "protocol/repairing"; invocationId: string; category: string }
  | { type: "terminal/preparing"; invocationId: string; terminalName: string }
  | { type: "invocation/suspended"; invocationId: string; reason: string }
  | { type: "invocation/completed"; invocationId: string; status: string };
```

Tool and Context Source definitions may declare a stable `activity.key` and a coarse resource type. These are semantic identifiers such as `manuscript.current-chapter.read` or `project-memory.review`, not user-facing sentences and not raw tool arguments.

An application-layer Activity Projector maps Runtime facts using the active Task, phase, locale, and product state. A Stuck? projector may produce:

- 正在整理当前选区……
- 正在阅读本章……
- 正在查找相关段落……
- 正在查看作者批注……
- 正在回顾项目理解……
- 正在梳理你的问题……
- 正在组织一个关键问题……
- 正在整理文边标注……

The Activity Projector belongs to the application/presentation layer. The generic Runtime knows activity keys and factual state transitions, but it does not know Stuck? wording, Chinese copy, animation, layout, or whether a particular state should be shown.

The UI must not expose:

- raw reasoning or chain-of-thought;
- Provider event names or transport diagnostics;
- tool JSON arguments;
- protocol-repair details or internal validation messages;
- token-by-token model text;
- a verbose process transcript that encourages the author to watch the AI perform.

Interaction rules:

- short invocations do not flash a status; initial display is delayed approximately 300-500 ms;
- related events are merged and debounced, so repeated reads do not produce a scrolling activity feed;
- a displayed state has a minimum visible duration to avoid rapid flicker;
- a long quiet interval changes to a neutral “still working” state and keeps cancellation available;
- the author may cancel at any time;
- failure replaces activity with a short actionable product error that does not reveal internal details;
- activity is ephemeral UI state, not chat history, an author artifact, project memory, or a durable manuscript record;
- only the content-free Audit Log may retain the underlying event type and timing according to its normal policy.

## 16. Execution Journal, Content Storage, Audit Log, and Trace

These are separate facilities.

### 16.1 Execution Journal

The Execution Journal is content-bearing, local recovery state for one Runtime Invocation. It contains canonical messages, context additions, raw/parsed tool calls, tool results, EvidenceRecords, Provider continuation data where required, compaction boundaries, checkpoints, and terminal candidates.

Every append uses a minimal versioned envelope:

```ts
type ExecutionJournalEvent = {
  eventId: string;
  invocationId: string;
  sequence: number;
  version: number;
  occurredAt: string;
  type: RuntimeEventType;
  payload: JsonValue;
};
```

`eventId` supports idempotent append, `sequence` determines invocation order, and `version` supports event migration. A hash chain such as `previousHash` is not required: the goal is deterministic order, recovery, migration, and replay, not tamper-evident enterprise auditing.

Properties:

- local to the desktop application;
- written before an externally visible or non-idempotent step is considered committed;
- sufficient to reconstruct everything sent to the model while retained;
- stored as ordinary local application data under the user's filesystem permissions;
- short-lived by default, with a declared Invocation/Product Session retention policy;
- deletable independently from project content and the Audit Log;
- not used as project memory, author annotation, or permanent chat history.

### 16.2 Content Reference Storage

Large content referenced by the Execution Journal is stored separately through `ContentRef`. Journal records contain the reference and hash. Deleting a journal schedules deletion of unshared referenced content. References must not outlive their declared scope unless explicitly promoted by an application-owned artifact workflow.

### 16.3 Durable Audit Log

The Audit Log is content-free durable metadata. It contains:

- invocation, Product Session, project, task, request, and model identifiers;
- event types and status transitions;
- content hashes, byte/token lengths, and source revisions;
- prompt/schema/component versions;
- timing, usage, cost, retry, compaction, and error codes;
- tool and terminal action names, but not their content-bearing arguments or results.

It excludes manuscript text, prompts, annotations, memory statements, model text/reasoning, Provider bodies, raw tool inputs, and tool output content.

### 16.4 Write ordering and failure isolation

For a recoverable state transition:

```text
1. append content-bearing intent/input to Execution Journal
2. perform the Provider call or tool transition
3. append its content-bearing outcome and checkpoint to Execution Journal
4. append content-free metadata to Audit Log
5. publish best-effort Trace events
```

Rules:

- if a required Execution Journal write fails before a non-idempotent or resumable transition, the runtime stops or degrades to a mode that does not claim resumability;
- journal failure never prevents manuscript editing or saving outside the invocation;
- Audit Log failure is best-effort and never changes task authority or application commit results;
- Trace Sink failure is observational and never changes runtime progression;
- messages, evidence, capability resolution, and the Provider request envelope are journaled before sending the request;
- the Runtime may proceed without a durable journal only in its uniform read-only, non-resumable degraded mode; the live invocation still appends to its in-memory Execution Journal before the request;
- the initial read-only Stuck? path may return a transient result after journal degradation, but reports `resumeAvailable: false`.

Crash recovery around tool execution follows the tool's idempotency declaration:

- Runtime V1 tools are read-only and idempotent, so a crash after successful execution but before the result append may safely replay the call;
- an `idempotent-with-key` tool is retried with the exact previously journaled idempotency key;
- a future `non-idempotent` tool is never retried blindly when the outcome was not journaled; recovery returns `outcome-unknown` and delegates reconciliation or retry approval to the application;
- this is a runtime protocol rule, not a general distributed transaction framework.

### 16.5 Retention and deletion

- successful interactive Invocation journals may be deleted when their Product Session closes or after a short configured recovery window;
- suspended or interrupted Invocation journals remain until expiry, explicit discard, or successful resume;
- background-job journals may survive process restart until the job reaches a terminal state and its recovery window ends;
- Content Reference Storage follows the owning journal's lifetime;
- the content-free Audit Log follows the product's durable audit retention policy;
- explicit project deletion removes journals, content references, and project-scoped audit records according to application policy;
- opt-in diagnostic recordings are separate from normal journals, visibly enabled, locally stored, and independently deletable.

### 16.6 Event vocabulary

```text
invocation/started
context/added
evidence/issued
provider/requested
assistant/block
tool/requested
tool/rejected | tool/completed
protocol/repaired
context/reduced | context/compacted
budget/decision
invocation/suspended | invocation/resumed
terminal/proposed
invocation/completed
```

## 17. Errors and recovery

| Class | Examples | Runtime behavior |
|---|---|---|
| Protocol | invalid JSON, unknown tool, missing result, mixed terminal batch | same-call-ID error result and bounded repair |
| Tool input | schema or domain parameter error | field-level local rejection; tool is not run |
| Tool domain | stale cursor, missing chapter, invalid range | structured recoverable result |
| Provider transient | 429, timeout, network, 5xx | adapter retry with deadline and cost accounting |
| Provider contract | missing call ID, invalid block ordering, unusable response | adapter failure; never execute guessed calls |
| Context | overflow, unsafe boundary, compaction failure | reduce, compact, circuit break, then continue, request input, or return typed failure |
| Journal | unavailable or corrupt checkpoint | stop resumable effects or degrade only when explicitly safe |
| Stale source | changed document revision or data generation | candidate may be shown; application rejects stale commit |
| Policy | unauthorized data or effect | immediate rejection; not model-repairable |
| Progress stall | repeated calls and unchanged evidence | reflect, change strategy, reduce/compact, or prepare terminal; only the extreme runaway fuse stops it |

## 18. Stuck? on the new Runtime

Stuck? is one Product Session with two independent Runtime Invocations.

### 18.1 Invocation A: question

The application starts the question Task explicitly:

```ts
const handle = runtime.start(
  stuckQuestionTask,
  { difficulty, selectedText, nearbyText },
  { projectId, currentDocumentId, currentDocumentRevision }
);
```

`selectedText` and `nearbyText` enter the preloaded context directly. They are not read through tools. The Agent may use project-authorized tools to read other ranges in the current chapter, any other chapter in the project, Author Annotations, and Agent/Project Memory.

The terminal tool is exactly:

```text
present_stuck_question({ recognition, question })
```

It must contain one grounded recognition and one consequential question, without empty encouragement, forced binary framing, or manuscript mutation. The Runtime generates diagnostics and records internal evidence.

### 18.2 Application continuation

The application stores the validated question candidate and displays it. The author answer closes Invocation A's product step and becomes input to a new Invocation B. It does not resume Invocation A.

### 18.3 Invocation B: marginal note

The application starts a new invocation with the Product Session's explicit shared state:

```ts
const handle = runtime.start(
  stuckNoteTask,
  {
    difficulty,
    selectedText,
    nearbyText,
    recognition,
    question,
    authorAnswer
  },
  { projectId, currentDocumentId, currentDocumentRevision }
);
```

The terminal tool is exactly:

```text
propose_marginal_note({ note })
```

The application:

- checks the current document revision and any source revisions/generations required by the result;
- unwraps `RuntimeOutcome.value` as the product result;
- uses diagnostics only for internal trace, usage/activity projection, and debugging;
- displays a short editable marginal-note candidate;
- saves only after author confirmation;
- returns focus to the manuscript and closes the Product Session.

Automatic Project Memory extraction is not part of this invocation. Agent/Project Memory remains readable context. A later application rule or independent Task may derive memory from explicit author text without affecting the intent result.

## 19. The Lake acceptance scenario

Author Annotations and other project context for *The Lake* must make these author-confirmed intentions retrievable:

- the opening presents a seemingly endless childhood summer;
- vivid childhood scenes gradually interleave with reality more than ten years later;
- dreamlike memory and reality reverse their relative weight over time;
- Xuan's death is revealed only near the end;
- the narrator already knows while the reader does not;
- the narration does not lie, but controls disclosure;
- wells, reservoirs, pools, lakes, bicycle bells, time, muddy water, and cleanliness are important motifs.

A local Stuck? task must read enough local and project material to avoid revealing the death, contradicting the disclosure strategy, or treating a motif as isolated. The Runtime internally records which focus, manuscript, annotation, and project-memory sources were visible; the model does not output evidence IDs.

## 20. Phased clean replacement

The new Runtime is a clean implementation and does not inherit from or embed the old `AgentCore`. Construction is phased to reduce risk, not to evolve the old loop into the new design.

The application port is a permanent boundary, but there is only one production implementation after the replacement. Development happens on a feature branch with automated tests, deterministic replay, and real-model acceptance. Rollback uses Git to restore the prior code revision; Hobbes does not carry a long-lived Legacy/New switch, parallel implementations, or dual writes.

### Runtime V1: complete replacement delivery

Deliver:

- ordered canonical content blocks;
- canonical `ProviderEvent` streaming vocabulary;
- factual `RuntimeActivityEvent` vocabulary;
- native tool loop and same-ID error results;
- single-source schemas;
- Runtime-managed EvidenceRecords and Runtime-generated diagnostics;
- minimal task-specific primary terminal actions;
- Runtime-wide usage accounting, progress recovery, and emergency guardrails;
- deterministic fake Provider tests;
- DeepSeek adapter and capability resolution;
- DeepSeek SSE covering incremental arguments, multiple tool calls, usage, finish reasons, cancellation, deadlines, interruption, and truncation;
- composable Context Contributors with generous adaptive focus-context preloading;
- project-wide repeatable range, query, and cursor reads;
- V1 read tools: `get_manuscript_stats`, `read_full_manuscript`, `read_chapter`, `read_manuscript_range`, `search_manuscript`, `read_annotations`, and `read_project_memory`;
- Provider-aware token accounting and output reserve;
- large-result externalization through ContentRefs;
- tool-result reduction at complete tool-round boundaries;
- basic automatic compaction and a compaction circuit breaker;
- Stuck?-specific Activity Projector and typed Electron IPC delivery with delay, debounce, minimum display time, and cancellation;
- Stuck? Invocation A and B;
- `present_stuck_question({ recognition, question })`;
- `propose_marginal_note({ note })`;
- stable application port implemented only by the new Runtime at cutover;
- minimal Execution Journal, RuntimeOutcome diagnostics, and content references required by V1;
- content-free Audit Log.

Acceptance:

- protocol/property tests pass for malformed, truncated, missing, parallel, cancelled, and mixed calls;
- no invalid tool call executes;
- deterministic fake-Provider replay produces the same state and RuntimeOutcome;
- current Stuck? application contract remains usable;
- real DeepSeek dogfood passes *The Lake* and an unrelated passage;
- focus text is present in the first request without a read tool;
- the Agent can repeatedly read any chapter in the current project without a chapter whitelist;
- oversized reads are returned completely or through explicit ContentRefs/segments, never silently truncated;
- context pressure triggers V1 reduction/compaction at a complete tool-round boundary and the Agent continues;
- repeated compaction failure trips the circuit breaker and returns a typed failure or input request rather than looping;
- the model produces no Runtime metadata, Evidence IDs, or project-memory suggestion in Stuck? terminal calls;
- stale current-document revision cannot commit;
- editing and saving remain usable under all AI failures;
- the new Runtime replaces the old implementation and the old `AgentCore` is deleted;
- rollback procedure is a tested Git revert, not a product feature flag.

Runtime V1 implementation has internal checkpoints, not separately shippable Runtime stages:

1. canonical protocol and loop skeleton;
2. deterministic fake Provider and malformed-fixture suite;
3. DeepSeek SSE adapter;
4. Context Contributors, project tools, token accounting, basic compaction, and Activity Projection;
5. complete Stuck? integration;
6. real *The Lake* acceptance, cutover, and old-core deletion.

Completion of checkpoints 1 or 2 is not a Runtime delivery. Runtime V1 is complete only after the full list and acceptance criteria pass.

### Later: cross-restart resume and Anthropic

After Runtime V1 replacement, add:

- advanced compaction quality improvements beyond the V1 minimum;
- invocation checkpoint/resume and typed suspension;
- Anthropic Messages adapter and cross-Provider conformance;
- approved recording/replay tooling for long-running dogfood cases.

Acceptance includes long invocations crossing nominal context limits, safe continuation after compaction, crash recovery without duplicate effects, and DeepSeek/Anthropic conformance parity.

### Later: second task and broader product capabilities

Only after Runtime V1 is validated should Hobbes add one materially different task such as chapter review or reader-understanding projection. That task must use one or more bounded coherent actions or bounded homogeneous batches plus program-owned artifact assembly, without changing the loop.

Cruising, graph projections, and other broad capabilities remain later product work. They do not delay Runtime V1 or old-core deletion. The application port remains the durable boundary for tests and future Runtime evolution.

## 21. Verification matrix

### 21.1 Protocol and tools

- exactly one result for each call ID in success, rejection, cancellation, failure, and early termination;
- a complete call with invalid arguments receives a same-ID error result and never executes;
- an incomplete assistant envelope or truncated call never enters canonical continuation history and produces no fabricated ToolResult;
- mixed text/reasoning/tool order survives normalization;
- terminal actions cannot be replaced by plain text;
- intermediate text/progress without a tool or terminal triggers continuation rather than completion;
- each tool's single schema drives Provider declaration and local validation;
- adding a conforming tool requires no Loop change;
- sequential and parallel-safe tools preserve journal determinism.

### 21.2 Evidence and authority

- EvidenceRecords are issued only by the Runtime from actually model-visible context;
- Stuck? terminal payloads contain no Evidence IDs or source metadata;
- internal EvidenceRecords preserve invocation, source revision, authority, and visibility;
- EvidenceRecord metadata cannot be overwritten by terminal payloads;
- compaction preserves evidence identity and authority;
- Author Annotations, manuscript effect, Agent/Project Memory, reader state, and AI inference remain distinct.

### 21.3 Model output minimalism

- every model-facing action is bounded, coherent, independently validatable, and limited to task-owned fields;
- Stuck? schemas contain only `recognition` plus `question`, or `intent`;
- complex artifacts are built from one or more bounded coherent actions or bounded homogeneous batches plus program-owned assembly;
- batch schemas declare size limits, homogeneous element structure, and whole-call or element-level validation behavior;
- the model never generates system IDs, revisions, authority, state, usage, trace, diagnostics, or provenance;
- Runtime V1 has no auxiliary payload; failure of any later independent adjunct processing cannot invalidate an already validated primary result;
- a malformed action can receive same-call-ID repair without polluting accumulated artifact state;
- batch tests cover maximum size, truncation, one or more invalid elements, deterministic partial acceptance where supported, and whole-batch rejection where partial acceptance would be ambiguous;
- property tests and malformed fixtures cover deep nesting, unbounded or heterogeneous arrays, nullable-field growth, invalid unions, missing arguments, extra metadata, and misleading `reason` fields.

### 21.4 Context

- focus manuscript is present in the first Provider request;
- the nearby context adapts to scene/document structure and Provider capacity rather than a small fixed character count;
- each configured Context Contributor composes without a Loop change;
- `AuthorAnnotationsContext` supplies `author-note` and `author-intent`, while `ProjectMemoryContext` supplies lower-authority Agent memory;
- reads of thousands or tens of thousands of characters are accepted when policy allows;
- repeated and parameterized reads continue while productive;
- `get_manuscript_stats`, `read_full_manuscript`, `read_chapter`, range/search, annotations, and project-memory tools pass conformance tests;
- `read_full_manuscript` returns complete content or explicit ContentRefs/segments and never silently truncates;
- every source result records its actual revision or generation;
- long projects can cross a nominal context threshold, compact, and continue;
- tool pairs remain intact through reduction and compaction;
- stale cursors and revision/generation checks fail explicitly.

### 21.5 Continuation and emergency guardrails

- productive exploration is not stopped by a normal step, tool-call, cost, or elapsed-time quota;
- usage, requests, latency, cost, and repeated fingerprints remain diagnostic;
- no-progress first triggers reflection, alternate reading, reduction/compaction, or terminal preparation;
- only user cancellation, unrecoverable Provider contract failure, process shutdown, irreducible physical context overflow, or the extreme runaway fuse stops the Runtime without a validated terminal result;
- inability to continue returns typed failure or typed input request and never fabricates success.

### 21.6 Provider

- deterministic fake adapter contract tests;
- recorded DeepSeek fixtures and real native-tool dogfood;
- Anthropic native error and tool-use tests;
- OpenAI-compatible capability downgrade tests;
- streaming partial/truncated argument tests;
- mixed block, parallel-call, fallback, orphan-result, usage, cost, retry, deadline, and cancellation tests.

### 21.7 Activity projection

- Provider SSE can produce activity updates without exposing model text or reasoning;
- Runtime activity events contain factual identifiers and coarse resource scope, not product copy or raw JSON arguments;
- the Stuck? Activity Projector maps stable keys to task-specific Chinese wording;
- calls completing before the display delay do not flash progress;
- repeated reads are merged rather than appended as a feed;
- minimum display duration prevents flicker;
- a quiet long-running invocation remains cancellable and shows a neutral still-working state;
- activity is not persisted as chat history or an author artifact;
- failures become concise actionable product errors without internal details.

### 21.8 Journal and audit

- everything sent to a Provider is reconstructable from the retained Execution Journal and ContentRefs;
- Execution Journal deletion removes unshared ContentRefs;
- Audit Log contains no prompts, manuscript, raw arguments, model text, or tool-result content;
- Provider API keys never appear in the repository, Renderer, SQLite business data, prompts, journals, Audit Logs, traces, recordings, or model-visible context;
- Audit and Trace failures cannot change application authority or commit results;
- journal failure prevents false claims of resumability;
- identical journals produce identical derived runtime state.

### 21.9 Product

- current-stage tasks have no direct manuscript mutation grant;
- only explicit author confirmation commits author-owned annotations or future edits;
- AI-only inference does not become author memory or labels;
- Stuck? returns attention to the editor rather than opening another conversational turn;
- *The Lake* evaluation respects project-level disclosure and motif constraints;
- AI remains concise and grounded unless a Task Profile explicitly requests another mode;
- sharp criticism and generated prose remain opt-in.

## 22. Open questions

- What default retention window best balances recovery value and disk usage for interactive and background Invocations?
- When resume is implemented after Runtime V1, should a Stuck? Product Session survive application restart or should only individual in-flight Invocations resume initially?
- Which tokenizer and pricing source should be authoritative when a Provider omits usage or cost?
- How should stable manuscript block IDs and anchor recovery evolve before long-lived evidence records and AI comments ship?
- Which second task best tests the architecture without prematurely committing to a knowledge graph: chapter review or reader-understanding projection?
- When future manuscript editing is introduced, should its application request be a terminal action only, or may a tool produce multiple staged edit candidates inside one invocation?

## 23. Non-goals of the first implementation

The architecture leaves room for advanced capabilities, but Runtime V1 does not expose:

- shell or arbitrary filesystem access;
- sub-agents or agent teams;
- MCP;
- public or dynamically loaded plugins;
- cloud execution or sync;
- automatic manuscript edits;
- an infinite chat UI;
- a full knowledge graph;
- autonomous cruising triggers.

These are product decisions, not evidence that the Runtime should be weak. Future approved features should attach through explicit capabilities and ordinary composition before a public plugin framework is justified.
