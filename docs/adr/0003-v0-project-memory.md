# ADR-0003: Minimal evolving project memory in V0

- Status: Accepted
- Date: 2026-08-29
- Scope: the smallest cross-session project memory required by the real-model Stuck? milestone

## Context

Hobbes must understand more than the selected passage. A useful response may depend on the author's current intention for the whole work, including planned disclosure, emotional movement, structural direction, and constraints that are not yet visible in the manuscript.

The author should not have to maintain a fixed project specification. Creative intentions change, contradict earlier plans, and may remain deliberately uncertain. Hobbes therefore needs memory, but that memory must not become an instruction file that freezes an earlier conversation.

Claude Code's memory implementation demonstrates useful separation between stable instructions, cross-session working memory, and single-session compaction. Hobbes adopts the separation, narrow permissions, bounded recall, freshness warnings, and user control. It does not adopt Markdown as the source of truth or allow the model to write durable memory directly.

ADR-0002 deferred full AI private memory until after V0. This ADR narrows that deferral: a minimal project-memory slice enters V0 because the first real Stuck? task needs project-level context. Background extraction, cruising, consolidation, graph understanding, and cross-project memory remain deferred.

## Decision

### 1. Treat memory as a working hypothesis

Project memory is:

> Hobbes's current, revisable understanding of the work and the author's intentions.

It is not canonical truth, an instruction file, a replacement for the manuscript, or an author-maintained specification.

Runtime authority is:

```text
the author's current explicit statement
  > current manuscript and author annotations
  > older active project memory
  > new AI inference
```

Manuscript and author annotations may express different things: what the text currently communicates and what the author intends. When they conflict, Hobbes reports or asks about the difference instead of silently choosing one.

### 2. Keep V0 memory small and local

V0 stores project-scoped memory items in SQLite, separate from author annotations:

```text
ProjectMemoryItem
  id
  projectId
  topicKey
  kind
  statement
  certainty
  source
  sourceRevision
  status
  supersededBy
  lastConfirmedAt
  createdAt
  updatedAt
```

Initial kinds are limited to:

- `intent`
- `constraint`
- `open-question`

Items remain short natural-language statements. V0 does not model arbitrary subject-predicate-object claims, relationship graphs, block-level validity intervals, or embeddings.

`status` begins with `active | superseded`. Updating the same topic creates a new item and supersedes the old item instead of overwriting history. Character, plot, and style kinds, along with a distinct `needs-review` lifecycle state, are deferred until real usage demonstrates that they are necessary.

### 3. Give the Agent read and propose capabilities only

V0 introduces two conceptual capabilities:

- `read_project_memory`: returns a bounded set of active memory items and source summaries.
- `propose_project_memory_update`: creates an invocation-local candidate only.

The Agent cannot write SQLite project memory directly. An application commit policy validates schema, length, source, input revision, memory generation, and authority before persistence.

The same rule applies to all future tasks: models produce candidates; application services own durable state transitions.

### 4. Update automatically only from explicit author statements

During Stuck?, an author response may contain information that is useful across sessions. When the validated task result identifies such information:

1. the application may save it automatically as AI-owned project memory;
2. the UI shows a low-attention notice such as “Hobbes updated its understanding”;
3. the author can immediately undo the update;
4. the update records the Stuck session and input revision as its source.

V0 does not automatically persist conclusions inferred only by the model. An inference may affect the current response or produce an `open-question`, but it does not become durable memory without an explicit author statement.

Saving AI project memory does not create an author annotation. Promoting information into the author-owned domain remains a separate explicit action.

### 5. Keep recall bounded

Every task receives:

1. its fixed product and output rules;
2. the author's current input;
3. the selected or current manuscript scope and relevant author annotations;
4. a small deterministic project-memory digest;
5. the option to call `read_project_memory` for additional relevant items.

Project memory is always labeled as revisable historical understanding. Current author input and current manuscript evidence take priority.

Initial limits are implementation defaults to validate, not permanent product rules. The implementation must bound item length, active item count, digest item count, and injected tokens.

### 6. Provide minimal user control

V0 provides a normally collapsed project-understanding surface where the author can:

- inspect active memory;
- see its source, certainty, and last confirmation;
- edit or correct an item;
- forget one item;
- clear all AI-owned project memory.

Direct author correction creates a new confirmed item and supersedes the prior item. Clearing memory never changes the manuscript, author annotations, inspiration cards, or other author-owned data.

A full rebuild workflow is deferred. V0 may offer a simple empty-state explanation after clearing, but it does not automatically scan the manuscript to reconstruct memory.

### 7. Preserve uncertainty and detect change

Memory stores `confirmed | likely | tentative` certainty. Only explicit author confirmation updates `lastConfirmedAt`.

V0 rejects late candidates when their source manuscript revision or memory generation has changed. A future version may add a `needs-review` state for already-persisted items affected by later manuscript changes. Author-stated intent is not silently invalidated, but Hobbes may ask whether it still applies.

Late candidates whose input revision or memory generation no longer matches cannot commit.

## V0 scope

Included:

- one project-memory SQLite migration and narrow repository/service;
- source, certainty, status, supersession, and memory-generation checks;
- bounded digest and `read_project_memory`;
- invocation-local memory-update candidates;
- Stuck? integration for explicit author statements;
- low-attention update notice and immediate undo;
- collapsed inspect, correct, forget, and clear interface;
- tests for authority, conflicts, stale candidates, supersession, clearing, and prompt budget.

Deferred:

- automatic turn-end extraction;
- project-creation alignment beyond a minimal later entry point;
- model-driven rebuild and diff review;
- idle consolidation or auto-dream behavior;
- background jobs and cruising;
- transcript search;
- embeddings or semantic reranking;
- full claims, knowledge graphs, relationship views, and reader-mind views;
- cross-project author profile or memory.

## Acceptance scenarios

1. The author says during Stuck? that a death should be revealed only in the final section. A memory item is saved with a source and undo notice, and a later Stuck? can retrieve it.
2. The author later explicitly changes the plan. The new statement applies immediately, supersedes the old item, and preserves history.
3. The manuscript appears to contradict an active intention. Hobbes identifies the possible gap and asks; it does not rewrite either source.
4. An AI-only guess does not persist as project memory.
5. Clearing project memory leaves manuscript and author annotations unchanged, and old memory no longer enters prompts.
6. A delayed candidate cannot commit after its source revision or memory generation changes.

## Consequences

- The real-model Stuck? task gains project-level continuity without requiring a full memory platform.
- Authors are not required to maintain a formal project brief.
- Hobbes may evolve its understanding while preserving uncertainty and author control.
- V0 grows beyond a stateless local-text task, but background intelligence and graph features remain outside the milestone.
- The additional migration, service, UI, and tests increase V0 scope and should be implemented as a thin vertical slice before adding another task profile.

## Open questions

- What wording and placement make the automatic-update notice visible without interrupting writing?
- Should a directly edited item remain AI-owned memory or optionally create an author annotation? The default is memory only.
- Which memory kinds prove useful in real writing, and which should be removed rather than expanded?
- How many active items and digest tokens are sufficient for the first complete short story?
