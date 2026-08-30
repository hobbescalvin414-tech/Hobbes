# Architecture

## Shape

V0 is a local desktop vertical slice:

```text
React + Tiptap renderer
  -> narrow preload API
  -> validated Electron IPC
  -> application services
  -> domain ports
     -> node:sqlite adapter
     -> bounded Agent Core
        -> OpenAI-compatible DeepSeek gateway
```

The manuscript remains the source at the center. AI produces transient structured results or narrowly typed candidates; application services decide whether durable state may change.

## Desktop boundary

The stack is Electron, React, TypeScript, Vite, and Tiptap 3/ProseMirror. Electron was chosen for implementation speed, Chromium consistency, and existing experience; Tauri remains a future alternative only if measured distribution, memory, or security constraints justify migration.

The main window uses context isolation, disabled Node integration, and Chromium sandboxing. Renderer content is local. Preload exposes only typed Hobbes commands. Main validates IPC senders and payloads, blocks navigation/new windows, owns storage, and performs model network calls.

The renderer never receives raw `ipcRenderer`, filesystem access, SQL access, arbitrary network access, or provider secrets.

## Manuscript and storage

SQLite in the Electron main process is the sole durable store. V0 uses Node's built-in `node:sqlite`, avoiding a native-addon rebuild. The schema contains:

- projects and ordered chapter documents;
- versioned editor JSON plus an optimistic document revision;
- author-owned annotations (`author-note` and `author-intent` only);
- project-memory generation and versioned memory items;
- content-free invocation audit records;
- ordered migration history.

Autosave is serialized per chapter. Workflow start, chapter/window boundaries, and close flush pending saves. Expected revisions prevent a late save from overwriting newer content.

Text anchors currently store document ID, revision, positions, and exact quote. They are safe for the V0 flow but do not yet provide transaction mapping, stable block IDs, ambiguity states, or quote-based recovery after major edits. Those capabilities must be added before long-lived annotations can be considered robust.

SQLite is the canonical source; Markdown, HTML, DOCX, project bundles, backups, snapshots, edit journals, and alternate drafts are future adapters or models, not parallel truth stores.

## Agent runtime

`AgentCore` is task-agnostic. A versioned Task Profile supplies:

- prompt and one schema-validated completion tool;
- named tool allowlist and capability grants;
- maximum exploration steps, repair attempts, tool calls, input/output size, and wall time;
- parsing and validation rules.

One Agent invocation may contain several provider calls and read-only tool calls. It maintains full model/tool message history inside the invocation, propagates cancellation and deadlines, validates the final result, and returns normalized usage and provenance. Read tools declare bounded call counts and disappear after successful use, preventing a model from spending the whole budget rereading identical context. Exploration and completion repair have separate budgets: after bounded exploration, only the completion tool remains available. A task finishes only through its completion tool; plain assistant text is not accepted as a structured result.

The Runtime does not own UI session state, confirm author decisions, or write manuscript/author data. `RuntimeStuckService` owns the two visible turns, revision checks, marginal-note draft, and explicit save. Tools receive only scoped context and cannot mutate manuscript text.

The OpenAI-compatible gateway appends `/chat/completions`, supplies strict function schemas, requires a tool call, retries only bounded retryable provider failures, and aggregates usage. DeepSeek is the V0 default, but provider SDK types do not escape the gateway.

## Stuck? data flow

```text
selection + author's difficulty
  -> flush current manuscript save
  -> Agent invocation: recognition + focused question
  -> author's answer
  -> Runtime invocation: marginal-note draft
  -> application validation
  -> explicit Save
  -> anchored author-note; manuscript and project memory remain unchanged
```

The first and second turns use different terminal tools and schemas: `present_stuck_question` accepts only recognition plus one question, while `propose_marginal_note` accepts only one note. Both invocations bind to the document revision, and a changed manuscript prevents commit. The first task can use selected project reads but does not receive `search_manuscript`; its prompt requires it to stop after at most one complete manuscript read and one relevant annotation read. The second task receives explicit application-owned session state and has no read tools.

## Project memory

Project memory is AI-owned working understanding, separate from author annotations and chat history. V0 stores short `intent`, `constraint`, and `open-question` items with certainty, source, source revision/session, confirmation time, generation, and supersession links.

Runtime authority is current author statement, then current manuscript/author annotations, then older memory, then AI inference. Memory is labeled as revisable context, not an instruction.

The Agent can read a bounded digest and call a scoped read tool. It cannot write the database. A candidate is eligible only when its statement is a normalized, sufficiently long verbatim excerpt from the author's current reply; the application forces `confirmed` certainty and performs the durable transaction. AI-only inference remains transient.

Corrections create a new item and supersede the old one. Forget/clear advance the generation so late candidates fail. Undo restores the prior state where possible. Clearing memory never touches manuscript or annotations.

V0 deliberately has no automatic extraction, idle consolidation, rebuild scan, embeddings, or knowledge graph.

## Audit and privacy

Every invocation attempts to record:

- invocation/project/task identifiers and task, prompt, and schema versions;
- provider and model;
- model-loop count, provider-request count, and tool names;
- input, output, and total token usage;
- input revision, status, normalized error kind/message, and timestamps;
- a content-free per-step trace recording exploration/completion mode, finish reason, tool name, and outcome.

Audit persistence is best-effort and cannot block writing or change task authority. Records exclude prompts, manuscript text, annotations, memory statements, model responses, API keys, and provider response bodies.

Editing and SQLite persistence are local. AI is optional, but a DeepSeek invocation sends the task's bounded manuscript and memory context to an external service. V0 does not claim zero retention or local-only AI.

The API key lives only in Electron's user-data `config.json`; the loader validates fields and requires owner-only permissions on macOS/Linux. This is a known V0 compromise. OS keychain/credential integration and per-provider privacy manifests are deferred.

## Failure rules

- Provider/configuration failure never blocks editing or saving.
- Cancellation and deadlines abort provider work and create no durable task result.
- Only timeout, rate-limit, and transient provider failures are retried, within the configured maximum.
- Invalid tool arguments, disallowed tools, and completion-schema failures are returned to the model as structured error tool results with the original call ID. Repair is bounded; repeated failure ends the invocation.
- Late results fail document-revision or memory-generation checks.
- AI never writes manuscript text and never creates author-owned annotations without explicit save.

## Deferred architecture

Cruising requires an application-level trigger policy and job scheduler; it must not be implemented as a self-scheduling Agent loop. AI comments require a separate evidence- and freshness-aware artifact domain; they must not be inserted into author annotations. Relationship, clue, and reader-understanding views should be projections over shared evidence-backed claims, not independent truth stores.

None of those subsystems exists in V0. No MCP, sub-agent runtime, cloud sync, mobile layer, vector database, generic workflow DSL, or plugin framework should be added without an explicit scope change.
