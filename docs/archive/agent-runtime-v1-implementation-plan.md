# Agent Runtime V1 Implementation Plan

> Archived implementation record. The described sequence has already been executed and must not be treated as a current plan. See `../agent-runtime.md`, `../architecture.md`, and `../status.md`.

- Status: Implemented through C9; author-run *The Lake* acceptance deferred by explicit product decision
- Date: 2026-08-30
- Design authority: `docs/agent-runtime.md`
- Delivery shape: one complete Runtime V1 delivery with internal checkpoints

Implementation note (2026-08-31): the author explicitly deferred *The Lake* acceptance and authorized legacy deletion and local integration before that manual product check. The acceptance record remains open and Runtime V1 is not described as fully product-accepted.

## 1. Execution summary

Runtime V1 will be implemented in five vertical stages and nine meaningful Git commits. Internal checkpoints must remain runnable, testable, and reviewable, but Runtime V1 is not considered delivered until the new Runtime has passed automated verification, real DeepSeek SSE testing, the *The Lake* acceptance scenario, replacement of the production Stuck? path, and deletion of the old `AgentCore`.

Implementation should start from the current confirmed baseline, commit `a2fdcbf`, on a new `feat/runtime-v1` branch. The existing local `feat/agent-runtime-v1` branch points to an older baseline and must not be reused without first reconciling it with the current branch.

The replacement strategy is:

1. Commit the approved Runtime design as the implementation baseline.
2. Build a task-neutral canonical Runtime and deterministic Fake Provider tests beside the old implementation.
3. Add provider capability resolution and a real DeepSeek SSE adapter.
4. Complete project-wide reading, context accounting, large-result handling, compaction, journaling, audit, and activity facts.
5. Integrate both Stuck? phases through a stable application port.
6. Switch the Electron composition root once, without a long-lived feature flag or dual writes.
7. Run real acceptance, delete the old `AgentCore`, and update fact documentation.

The manuscript and existing SQLite data remain protected throughout the migration:

- Runtime V1 receives no manuscript-write capability.
- Author intent is persisted only after explicit confirmation.
- Existing document JSON and optimistic revision behavior do not change.
- Existing annotations and project-memory records retain their meaning and authority.
- SQLite migrations are additive and remain readable by the pre-Runtime application after a Git rollback.
- The two Stuck? Runtime Invocations never share model transcript, hidden reasoning, provider state, or tool history.

No design contradiction currently blocks implementation.

## 2. Implementation stages

### Stage 1: Design baseline and executable Runtime kernel

**Goal**

Establish a task-neutral canonical protocol that can execute a complete invocation with deterministic fake components.

**Main modules**

- Canonical messages and ordered content blocks.
- Provider-neutral event vocabulary.
- Single-source executable schemas and generated Provider schemas.
- Declarative `TaskProfile`, tool grants, and task-specific terminal actions.
- `AgentRuntime`, `RuntimeHandle`, `RuntimeOutcome`, diagnostics, and runtime ledger.
- Tool validation and execution.
- In-memory Execution Journal and deterministic Fake Provider.

**Key behavior**

- Only a complete assistant envelope enters canonical continuation history.
- Every canonical tool call with a call ID receives exactly one matching result.
- Invalid complete arguments receive a same-call-ID error result and do not execute.
- Truncated calls are discarded or retried and do not receive fabricated results.
- A task completes only through its declared primary terminal action.
- The terminal action is called alone; plain assistant text cannot signal success.
- Task Profiles describe task inputs, context, grants, and terminal output, but cannot implement a custom loop or infrastructure policy.
- Normal task progress is not stopped by task-specific step, tool-call, cost, or time quotas. Only uniform recovery and an extreme runtime fuse may stop a runaway invocation.

**Test gate**

- Protocol fixtures for malformed JSON, missing call IDs, truncated envelopes, mixed blocks, parallel calls, cancellation, unknown tools, and terminal mixing.
- Property tests for exactly one result per canonical call ID.
- Schema generation and local validation conformance.
- Deterministic replay from the same Fake Provider event sequence.
- Existing test, typecheck, lint, and build commands remain green.

**Exit condition**

A Fake Provider can complete a task using a read-only tool and a dedicated terminal action, with a deterministic outcome and journal.

**Risk**

Over-generalizing the first implementation. Keep one explicit composition root and do not add plugins, MCP, registries without an immediate selection requirement, sub-agents, or a workflow DSL.

### Stage 2: Provider capability resolution and DeepSeek SSE

**Goal**

Run the canonical Runtime against DeepSeek native tool calls over SSE without allowing partial transport state into canonical history.

**Main modules**

- `DeepSeekChatAdapter`.
- Explicitly configured OpenAI-compatible adapter.
- Provider capability resolution.
- SSE event assembly and finish-reason normalization.
- Token estimation, usage accumulation, cost accounting, retry, cancellation, and deadlines.

**Key behavior**

- Incremental tool arguments remain attempt-local until the block and response are complete.
- Interleaved tool calls retain Provider order, index, name, and call ID.
- An interrupted or truncated attempt is discarded or retried; it never becomes canonical continuation.
- Usage from failed and retried Provider requests is included in diagnostics.
- Cancellation and deadlines apply while connecting, streaming, parsing, and waiting to retry.
- API keys are redacted and never enter the Renderer, prompt, Journal, Audit Log, trace, SQLite business data, or error details.

**Test gate**

- Recorded SSE fixtures for incremental text and arguments, multiple calls, usage frames, finish reasons, interruption, truncation, 429, 5xx, cancellation, and deadline expiry.
- Capability downgrade tests for explicitly configured OpenAI-compatible endpoints.
- A real DeepSeek SSE smoke test with synthetic, non-manuscript input before the Stuck? cutover.

**Exit condition**

DeepSeek can complete a real streamed invocation with a read-only tool and task terminal action through the new Runtime.

**Risk**

Treating DeepSeek and all OpenAI-compatible endpoints as behaviorally identical. Business behavior must depend on resolved capabilities rather than assumptions based on endpoint shape.

### Stage 3: Project context and context-pressure recovery

**Goal**

Deliver a complete long-manuscript path: preloaded focus context, repeatable project reads, large-result externalization, reduction, compaction, continuation, journaling, and content-free audit.

**Main modules**

- Context Assembler and deterministic Context Contributors.
- Focus manuscript, generous nearby text, current author input, Author Annotations, and Project Memory contributors.
- Project-scoped manuscript and metadata readers.
- `ContentRef` storage.
- durable Execution Journal, content-free Audit Log, and best-effort Trace Sink.
- Provider-aware token accounting and output reserve.
- Tool-result reduction, basic compaction, and compaction circuit breaker.

**V1 read tools**

- `get_manuscript_stats`
- `read_full_manuscript`
- `read_chapter`
- `read_manuscript_range`
- `search_manuscript`
- `read_annotations`
- `read_project_memory`

**Key behavior**

- Selected text and generous nearby context are included in the first Provider request.
- `ProjectContext` identifies the project and current document; it is not a chapter allowlist.
- A granted read tool may read any chapter in the current project, but never another project.
- Reads are repeatable and may use ranges, queries, or revision-bound cursors.
- A full manuscript or large read is returned completely or through explicit segments and ContentRefs; it is never silently truncated.
- Compaction occurs only at a complete tool-round boundary and preserves tool pairs, authority distinctions, source versions, evidence identity, objective, and remaining work.
- Journal intent is appended before Provider requests and tool transitions.
- Audit and Trace failures cannot alter task authority or application commit results.
- ContentRefs follow Journal retention and never become project memory or manuscript artifacts.

**Test gate**

- Thousands and tens of thousands of Chinese characters in chapter and full-project reads.
- Repeated reads with changing ranges, queries, and cursors.
- Cross-project document rejection and stale cursor/revision/generation errors.
- Context pressure that externalizes a result, reduces old results, compacts at a safe boundary, and then completes the task.
- Repeated compaction failure reaches a typed circuit-breaker outcome instead of looping.
- Journal replay reconstructs every Provider-visible request while retained.
- Audit records contain no prompt, manuscript text, annotation text, memory statements, raw arguments, Provider body, model text, or API key.
- Migration tests from schema versions 1, 3, and the current version 5.

**Exit condition**

A long Fake Provider scenario can cross a nominal context threshold, perform project-wide reads, compact safely, and still reach the declared terminal action.

**Risk**

Building only a summarizer without a complete large-result and recovery path. ContentRefs, reduction, compaction, circuit breaking, and Journal reconstruction must land as one usable capability.

### Stage 4: Stuck? migration, Activity, and one-time cutover

**Goal**

Move the complete Stuck? interaction to Runtime V1 and switch the production composition root exactly once.

**Main modules**

- `stuckQuestionTask` and `stuckNoteTask`.
- Stable application-facing Runtime port.
- Stuck Product Session state.
- Runtime activity events and Stuck?-specific Activity Projector.
- Typed main/preload/Renderer IPC.
- Renderer status and cancellation behavior.

**Key behavior**

- Invocation A terminates through `present_stuck_question({ recognition, question })`.
- Invocation B terminates through `propose_marginal_note({ note })`.
- Invocation B receives only application-owned shared state: difficulty, selected and nearby text, recognition, question, author answer, identity, revision, and required generation facts.
- Invocation B does not receive Invocation A's messages, tool results, hidden reasoning, or Provider-opaque continuation data.
- Stuck? no longer produces a model-generated project-memory candidate. Existing project memory remains readable and independently editable.
- Saving the marginal note as an anchored `author-note` requires explicit author confirmation and a current document revision.
- Activity IPC exposes only factual, narrow state. It does not expose reasoning, raw JSON arguments, Provider protocol details, or streamed model text.
- Activity display includes a short delay, merging/debounce, minimum visible duration, a neutral quiet state, and cancellation.
- The new Stuck implementation is first tested through the application port without production wiring. The following commit performs the only composition-root switch. No runtime feature flag or dual writes are introduced.

**Test gate**

- Separate Invocation IDs and transcripts for both phases and for different Product Sessions.
- Correct explicit state transfer from phase A to phase B.
- Save, discard, stale revision, concurrent operation, cancellation, timeout, and window-close behavior.
- Existing serialized autosave and workflow-boundary flush remain intact.
- AI configuration, Provider, Journal, Audit, and compaction failures leave editing and saving usable.
- IPC sender validation, payload validation, subscription cleanup, and cancellation propagation.
- Activity delay, merge, minimum-duration, neutral-state, error, and no-internal-data tests.

**Exit condition**

The Electron application uses only Runtime V1 for Stuck?, all automated gates pass, and the old `AgentCore` remains only as unreferenced rollback code.

**Risk**

Creating a partially switched application. The Stuck integration and the production wiring are separate commits but must be reviewed and landed consecutively.

### Stage 5: Real acceptance, legacy deletion, and documentation sync

**Goal**

Prove the complete product path with real DeepSeek and real manuscript context, then remove the legacy implementation and publish the architecture as implemented fact.

**Acceptance order**

1. Run a real DeepSeek SSE check on the production-wired Runtime.
2. Run the complete two-phase Stuck? flow on *The Lake*.
3. Run the same flow on an unrelated passage.
4. Inspect the actual outbound scope, Journal, Audit, ContentRefs, activity, and SQLite effects.
5. Rehearse the Git rollback in a disposable branch or worktree.
6. Commit a redacted acceptance record.
7. Delete the old `AgentCore` and superseded gateway/profile/tool code and tests.
8. Run the complete automated suite, typecheck, lint, build, and Electron smoke again.
9. Update the then-current architecture, status, README, and Runtime design documents.

**The Lake acceptance**

- Project-level context makes the confirmed disclosure strategy and motifs retrievable.
- The response does not reveal Xuan's death early or contradict the delayed-disclosure decision.
- It does not treat the water, bicycle-bell, time, muddy-water, or cleanliness motifs as isolated details.
- The first phase returns one grounded recognition and one consequential question.
- The second phase reflects the author's answer and returns one concise marginal note without opening another chat turn.
- Saving creates an anchored `author-note` and does not alter manuscript content or project memory.
- The actual first request includes the focus context without requiring a read tool.
- The Agent can repeatedly read another project chapter.
- The acceptance record contains results and conclusions only—not manuscript text, API keys, request bodies, Journal content, or Provider response bodies.

**Exit condition**

The old `AgentCore` is deleted, fact documentation describes the new Runtime, all automated and manual gates pass, and Git rollback has been demonstrated. Only then is Runtime V1 delivered.

**Risk**

Deleting the fallback implementation before real product validation. Legacy deletion is forbidden until the switched application passes both real-manuscript scenarios.

## 3. Suggested Git commit sequence

| # | Commit message | Review and landing rule |
|---|---|---|
| 1 | `docs: define agent runtime v1` | Independent review. Commit the approved design while it remains marked as proposed. |
| 2 | `feat: add canonical agent runtime` | Independent review. Include the runtime loop, schemas, terminal handling, Fake Provider, and protocol tests. |
| 3 | `feat: add deepseek streaming adapter` | Depends on 2. Independent review plus real synthetic SSE smoke test. |
| 4 | `feat: add project context readers` | Depends on 2–3. Include focus preloading and project-scoped repeatable reads. |
| 5 | `feat: add runtime context recovery` | Review closely with 4. Include Journal, ContentRefs, Audit, accounting, reduction, compaction, and circuit breaker. |
| 6 | `feat: migrate stuck tasks to runtime` | Depends on 5. New application-port integration is runnable in tests but is not wired into production yet. |
| 7 | `feat: expose runtime activity and switch stuck` | Must follow 6. Add typed IPC/UI activity and perform the single production cutover. |
| 8 | `test: record runtime v1 acceptance` | Requires real DeepSeek, *The Lake*, unrelated-passage, privacy, migration, and rollback checks. Commit only redacted evidence. |
| 9 | `refactor: remove legacy agent core` | Requires 7–8. Delete the old implementation and synchronize architecture, V0, README, and design status. |

Commits 1, 2, 3, 4, 6, and 8 can be reviewed as focused units. Commits 4–5, 6–7, and 7–9 must also be reviewed as dependency chains. No commit before 9 should be described as the Runtime V1 delivery.

## 4. Dependency and cutover order

```text
current baseline a2fdcbf
  -> C1 approved design baseline
  -> C2 canonical Runtime and Fake Provider
  -> C3 DeepSeek SSE and capabilities
  -> C4 project context and repeatable reads
  -> C5 Journal, ContentRefs, reduction, and compaction
  -> C6 new Stuck tasks and application integration
  -> C7 Activity IPC/UI and one-time production switch
  -> real DeepSeek, The Lake, and unrelated-passage acceptance
  -> C8 redacted acceptance record
  -> C9 legacy deletion and fact-document synchronization
```

The old and new implementations may temporarily coexist in the feature branch for tests, but the production composition root must always select exactly one implementation. There is no long-lived Legacy/New switch and no dual writing.

## 5. Verification matrix

| Area | Automated gate | Real or manual gate |
|---|---|---|
| Canonical protocol | Call/result pairing, malformed and truncated calls, mixed blocks, parallel behavior, terminal-only completion, repair | None |
| Provider | SSE fixtures, retry, usage, deadline, cancellation, interruption | Synthetic real DeepSeek SSE before cutover |
| Context reads | Project isolation, repeated reads, ranges, search, cursors, source versions | Confirm useful cross-chapter reading in real Stuck? |
| Context pressure | ContentRef externalization, reduction, complete-round compaction, continuation, circuit breaker | Observe a long real invocation without silent truncation |
| Journal and Audit | Replay, ordering, retention, cleanup, fault isolation, content-free audit | Inspect retained local records and outbound scope |
| SQLite | Upgrade from V1, V3, and V5; reopen; exact preservation of existing records | Test on a copy of an existing project database |
| Stuck? | A/B isolation, explicit transfer, stale revision, save/discard, concurrency, cancellation | *The Lake* and unrelated passage |
| Electron activity | IPC validation, delay, merge, minimum duration, cleanup, cancellation | Verify quiet, non-chat presentation without internal details |
| Manuscript safety | AI failure cannot block editing/saving; saved document hash/revision changes only through editor save | Compare manuscript before and after saving intent |
| Final delivery | Tests, typecheck, lint, build, Electron smoke | Real acceptance and Git rollback rehearsal |

## 6. Compatibility protections

### Manuscript and author data

- Do not change `DocumentContent.schemaVersion` as part of Runtime V1.
- Preserve optimistic `expectedRevision` checks for autosave and Stuck? commits.
- Runtime tools return copied/read-only values and cannot call manuscript persistence methods.
- Preserve the separation between `author-note`, `author-intent`, and Project Memory.
- Do not infer or persist Project Memory from the Stuck? terminal payload.
- A stale Runtime result may be displayed as stale diagnostic state but cannot be committed.

### SQLite

- Add new Runtime tables or backward-compatible columns through ordered transactions.
- Do not drop, rebuild, or reinterpret `projects`, `documents`, `annotations`, or `project_memory_*` during Runtime V1.
- Prefer new Runtime audit tables over expanding old constrained columns in a way that an older binary cannot read.
- Verify that the pre-Runtime code can open a database after the additive migration and ignore new Runtime tables.
- Migration failure rolls back the entire migration transaction.
- All migration and rollback tests use temporary copies, never the only user database.

### Secrets and content

- API keys are used only in Provider authentication headers.
- Execution Journal is content-bearing and short-lived; Audit Log is durable and content-free.
- ContentRef data is local and removed with its owning Journal according to the selected retention policy.
- Real acceptance artifacts contain hashes, sizes, versions, statuses, and conclusions, not manuscript or Provider content.

## 7. Risks and Git rollback points

| Point | State | Use |
|---|---|---|
| R0: `a2fdcbf` | Current pre-Runtime code | Abandon the implementation while retaining no Runtime code. |
| R1: after C3 | Canonical Runtime and real Provider work, no product integration | Return here if context architecture requires redesign. |
| R2: after C5 | Complete Runtime substrate, old product path still active | Safest integration rollback point. |
| R3: after C6 | New Stuck integration tested, old production wiring intact | Preferred point immediately before cutover. |
| R4: after C7 | New Runtime owns production Stuck? | Revert C7 to restore old wiring while investigating. |
| R5: after C8 | Real acceptance recorded | Authorizes legacy deletion. |
| R6: after C9 | Final Runtime V1 | Release candidate and complete delivery point. |

If a failure is found after C9, first revert C9 to restore the legacy files, then revert C7 to restore the old production composition root. Because Runtime migrations are additive, this rollback must not require a database downgrade. The exact revert sequence must be rehearsed before final delivery.

Primary risks are:

- partial Provider attempts entering canonical history;
- compaction separating a call from its result or erasing authority distinctions;
- accidental cross-project reads;
- activity IPC leaking model text, arguments, or reasoning;
- replacing the Stuck service before cancellation and revision checks are equivalent;
- treating an internal checkpoint as delivered Runtime V1;
- deleting the old Core before real manuscript validation;
- recording manuscript or secret content in Audit or acceptance artifacts.

## 8. Review-driven revisions

The initial plan was revised after parallel protocol, context/journal, Stuck/Electron, and independent plan reviews:

- The sequence was expanded from eight to nine commits so real acceptance is recorded before legacy deletion and fact-document synchronization.
- New Stuck integration and production wiring were separated. This preserves a tested pre-cutover checkpoint without adding a feature flag.
- ContentRefs, tool-result reduction, compaction, continuation, and circuit breaking were grouped into one complete recovery capability rather than deferred as isolated patches.
- Real DeepSeek validation was split into a synthetic SSE smoke test before cutover and complete manuscript acceptance after cutover.
- SQLite verification now explicitly covers upgrades from historical versions 1 and 3 and the current version 5.
- `propose_marginal_note` is explicitly limited to `note`; automatic Project Memory suggestion is removed from the Stuck? critical path.
- The implementation branch is based on `a2fdcbf` because the existing local `feat/agent-runtime-v1` branch predates the latest protocol fixes.
- Commits 7–9 are treated as one ordered review chain: switch, accept, then delete.

## 9. Implementation preflight

Before writing Runtime code:

1. Confirm the working tree contains only the intended design and plan documents.
2. Create `feat/runtime-v1` from `a2fdcbf`.
3. Commit `docs/agent-runtime.md` and this plan as the design baseline, either together in C1 or as two adjacent documentation commits while keeping the total sequence within ten commits.
4. Preserve a copy of a current V5 SQLite database for migration and rollback verification.
5. Define the V1 Journal retention constant and the runtime-wide emergency fuse as implementation constants, not Task Profile options.

Implementation must stop if a newly discovered contradiction would require changing a locked design decision. Such a conflict should be recorded as an implementation blocker and returned for product decision rather than silently resolved in code.
