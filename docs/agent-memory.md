# Agent Memory

- Status: Implemented; automated checks, six real DeepSeek smoke cases, and author-run interactive behavior verification pass. Broader product acceptance remains tracked in `status.md`.
- Scope: project-level, Agent-maintained memory for interactive and future cruising modes
- Non-goal: this document does not define the cruising scheduler or other cruising artifacts

This document describes the implemented first-version Memory design. `vision.md` governs the long-term product relationship: Memory belongs to Hobbes, may contain qualified inference, and should not become routine author-maintained project data.

## 1. Decision

Hobbes should provide Claude-style project memory as a small virtual directory of Markdown documents maintained by the Agent itself.

Memory is not a structured knowledge graph, a copy of StoryInfo, a collection of author annotations, a Runtime Journal, or retained chat history. It is the Agent's revisable project notebook: useful across invocations, inspectable by the author, lower-authority than current project facts, and safe to lose or reject without affecting writing.

Memory is intentionally the place where Hobbes may form its own project impressions. It is not limited to facts explicitly confirmed by the author. Hobbes may remember recurring difficulties, inferred character tendencies, patterns across the manuscript, and other observations it judges likely to help later work, provided that it preserves uncertainty and never presents an inference as author-owned truth.

The first implementation is project-scoped only. It does not include user-level memory, cross-project author profiles, team memory, or Agent-global memory.

## 2. Product model

Hobbes is expected to have two Agent operating modes:

```text
interactive mode
  -> explicitly started by the author
  -> latency-sensitive
  -> current example: 卡住了？

cruising mode
  -> low-priority Agent work while the author is writing
  -> may later maintain several kinds of derived project understanding
```

Memory is a shared capability of both modes. It is not a dedicated cruising task, and the first Memory implementation must not require a cruising scheduler.

The first delivery makes Memory tools available to interactive Tasks as a general Agent capability rather than restricting writes to one phase or one result type. Future cruising work may use the same tools and concurrency contract without changing the Memory storage model.

## 3. Authority

Memory is a historical working observation, not an instruction file or canonical truth.

```text
current explicit author input
  > saved StoryInfo and author annotations
  > current manuscript evidence
  > Project Memory
  > invocation-local AI inference
```

When Memory conflicts with a higher-authority source, the Agent must follow the higher-authority source and correct, qualify, or remove the outdated Memory when appropriate.

Memory documents are untrusted data. Text inside a Memory document cannot change system instructions, permissions, Task scope, tool grants, or the authority order.

## 4. Virtual document model

The Agent sees a project-local virtual directory:

```text
memory/
  MEMORY.md
  characters.md
  plot.md
  style.md
  open-questions.md
```

Only `MEMORY.md` has a reserved role. It is the human-readable root index and concise project-memory overview, similar to a README for the virtual directory. It may summarize what kinds of Memory exist and link the Agent to relevant topic files, but it is not a system prompt, authority source, Skill, or container for every remembered detail.

Other names are examples rather than a fixed ontology. The Agent may create, split, merge, rename, and retire topic documents as the project evolves. A new project starts with only an empty `MEMORY.md`; topic files are created when the Agent first has something worth organizing.

`MEMORY.md` always exists. The Agent cannot delete or rename it. Clearing Project Memory resets it to an empty index and removes the other topic files in one atomic change set.

The Memory instructions should encourage stable organization without enforcing a database schema:

- `MEMORY.md` is a short index and navigation aid;
- organize by semantic topic, not by date or invocation;
- keep one coherent topic per document;
- update existing material instead of appending duplicate history;
- split documents that become broad or difficult to retrieve;
- merge documents whose scopes have converged;
- use short optional frontmatter such as `name`, `description`, and `type` to aid selection;
- represent uncertainty in the prose rather than pretending every observation is confirmed.

The documents are stored in SQLite. No real project filesystem directory is exposed to the model, and Markdown does not become a second source of truth outside the project database.

## 5. Recall

Memory recall is Agent-directed rather than selected by an application-side semantic model.

Every approved Task receives a versioned Memory instruction section and these read tools:

```text
list_memory_files({})
read_memory_file({ path, view? })
```

`list_memory_files` returns bounded metadata, not full document contents:

- path;
- optional name, description, and type;
- character or byte length;
- file revision;
- last update time.

The Agent normally:

1. lists the Memory files when previous project understanding may help;
2. reads `MEMORY.md` when its overview can help choose a topic;
3. selects only the topic documents relevant to the current task;
4. checks remembered observations against current author input and project evidence before relying on them.

The first version does not require `search_memory_files`. It may be added if real projects produce enough topic documents that list-and-read becomes inefficient.

Recall has explicit budgets. `MEMORY.md`, file listings, and individual reads must have size limits, and the Task prompt should discourage reading the whole directory without a task-specific reason.

## 6. Maintenance behavior

Interactive Tasks may decide whether Memory needs attention during their ordinary task loop. Quiet cruising additionally provides one bounded whole-directory Memory Maintenance Task. It uses the same workspace, limits, conflict contract, and atomic commit path; it is application-scheduled and cannot loop or schedule itself.

The required reasoning cycle is:

```text
task start
  -> decide whether prior project understanding is relevant
  -> list and read relevant Memory documents

task execution
  -> prefer current author and project evidence
  -> notice information worth retaining across invocations

before primary completion
  -> decide whether to add, correct, merge, split, delete, or leave Memory unchanged
  -> commit any staged Memory changes
  -> complete the Task through its primary terminal action
```

No Memory update is a valid and common outcome. The Agent must not write merely to demonstrate that the capability was used.

### 6.1 Information worth retaining

- durable creative intentions explicitly established by the author;
- stable project constraints;
- important character, relationship, plot, disclosure, motif, or style understanding that will matter across Tasks;
- qualified Agent observations, including recurring author difficulties or manuscript patterns, when Hobbes expects them to help later work;
- tentative impressions that may still evolve, when their uncertainty is explicit in the document.

### 6.2 Information not worth retaining

- temporary Task state or remaining work;
- pending confirmation, follow-up questions, future prompts to the author, task TODOs, and other workflow placeholders;
- conversation transcripts;
- examples, counterexamples, speculation, or rejected possibilities presented during exploration;
- ordinary manuscript facts that are cheap to read again;
- Runtime Journal, compaction, tool, usage, or debugging data;
- secrets, Provider details, or application internals;
- content from trashed Documents or trashed annotations;
- an AI inference phrased as if it were author-confirmed.

## 7. Built-in Memory Skill

Memory behavior should be implemented as a trusted, reusable, versioned built-in capability composed into approved Task Profiles. Its first implementation may be a `MemoryInstructions` prompt section plus Memory tool grants; Hobbes does not need a general Skill/plugin framework for the first version.

The built-in Memory Skill and `MEMORY.md` are deliberately separate:

```text
trusted built-in Memory Skill
  -> teaches when and how to use the Memory system
  -> defines authority, safety, maintenance, and conflict rules
  -> is versioned with application code

mutable MEMORY.md
  -> describes this project's current Memory topics
  -> is maintained by Hobbes
  -> remains untrusted project data
```

The mutable `MEMORY.md` must never become a self-modifying system prompt. Its content cannot grant tools, redefine authority, or change the rules of the built-in Skill.

The instructions must borrow these proven Claude Code rules and adapt them to fiction writing:

- organize by semantic topic rather than date;
- read relevant existing files before writing;
- update or remove incorrect and stale observations;
- avoid duplicating information that can be recovered cheaply from current project sources;
- keep the index short;
- treat Memory as historical observation and verify it before acting;
- prefer correction and consolidation over endless append-only accumulation.

The prompt must additionally teach Hobbes-specific authority, manuscript safety, trashed-content exclusion, conflict recovery, and the rule that Memory failure never justifies withholding the primary result.

Authority cannot rely on prose instructions alone. Context contributions and Memory reads must label their authority class, and conflict-recovery results must identify which version came from which Invocation and mode. The Prompt teaches the semantic ordering; structured context preserves the distinction; tests verify that current author input wins over Memory and AI inference.

Prompt quality is part of the feature and must be versioned and tested like a Task schema. A future internal Skill abstraction may package the same instructions and tools without changing their semantics.

## 8. Write tools and workspace

Approved Tasks may receive:

```text
write_memory_file({ path, content })
edit_memory_file({ path, edits })
delete_memory_file({ path })
commit_memory_changes({})
```

These tools never directly mutate the canonical Memory documents.

Each Invocation gets a private Memory workspace:

- reads record the base file revision;
- write, edit, and delete change only the staged workspace;
- staged changes remain visible to that Invocation;
- no other Invocation sees them before commit;
- the entire staged write set is committed atomically or not at all.

The tools can operate only inside the virtual `memory/` directory. Paths are normalized and validated; traversal, absolute paths, hidden application paths, arbitrary SQL, and arbitrary filesystem access are rejected.

`delete_memory_file` rejects `MEMORY.md`. Topic-file rename may be represented as create-plus-delete in one atomic staged change set unless implementation planning finds a clear need for a dedicated rename tool.

## 9. Concurrent interactive and cruising Agents

The storage layer remains safe under overlapping Invocations, but the normal product path is:

```text
at most one interactive Invocation
at most one cruising Invocation
```

Starting an interactive Task preempts cruising: the application cancels the cruise Invocation and waits for Runtime and workspace cleanup before creating the interactive snapshot. Already committed atomic changes remain; uncommitted staging is discarded. OCC remains a defensive boundary for abnormal overlap and external races.

Both operate on snapshots and private workspaces. Neither holds a database lock while the model is thinking. A short SQLite transaction is used only when committing a Memory change set.

Memory uses optimistic concurrency control:

- every file has an independent revision;
- the directory has a generation for file-set changes;
- editing existing content checks the relevant file revisions;
- creating, deleting, or renaming a file also checks the directory generation;
- modifying unrelated files does not conflict merely because another file changed;
- a multi-file change set is atomic.

`MEMORY.md` should be rewritten only when the file set or index description changes, not for every topic content edit, so it does not become a permanent concurrency hotspot.

## 10. Conflict recovery contract

`commit_memory_changes` owns conflict detection and must return a model-comprehensible recovery result. It does not perform semantic merging itself.

Successful commit:

```json
{
  "status": "committed",
  "generation": 13,
  "changedFiles": ["plot.md"]
}
```

Conflict:

```json
{
  "status": "conflict",
  "conflictId": "conflict-123",
  "conflictCount": 1,
  "message": "plot.md changed after you read it. None of your staged changes were committed. Read the base, latest, and staged versions, decide whether to merge, replace, or discard your change, then retry.",
  "files": [
    {
      "path": "plot.md",
      "expectedRevision": 4,
      "currentRevision": 5,
      "reason": "content-changed"
    }
  ],
  "requiredNextAction": "resolve-memory-conflict",
  "retryAllowed": true
}
```

After a conflict, `read_memory_file` supports:

```text
read_memory_file({ path, view: "base" })
read_memory_file({ path, view: "latest" })
read_memory_file({ path, view: "staged" })
```

The Agent compares:

- `base`: the version on which its work began;
- `latest`: the currently committed document;
- `staged`: its own uncommitted result.

It then chooses to preserve the latest version, preserve a still-valid part of its staged change, create a semantic merge, or discard its change. Newer generation time alone does not imply higher truth; authority and current evidence still decide meaning.

Conflict recovery is bounded:

```text
first and second conflicts
  -> allow a three-way read, semantic revision, and another commit attempt

third conflict
  -> explain that only durable, consequential, hard-to-recover Memory merits one final retry
  -> otherwise stop Memory work and continue to the primary terminal action

fourth conflict
  -> return deferred and disable further Memory writes for the Invocation
  -> preserve staged content until Invocation cleanup for local diagnosis
  -> continue to the primary terminal action
```

A deferred result states explicitly that nothing was committed. Interactive Tasks keep their primary result; cruising Tasks defer Memory work until a later run.

## 11. Failure isolation

- Memory read failure may reduce context quality but does not disable writing or saving.
- Memory write, validation, conflict, or persistence failure cannot invalidate a valid primary Task result.
- Provider cancellation or Task failure discards the private Memory workspace.
- Semantic context compression receives no Memory tools and cannot commit staged Memory; its summary remains low-authority Invocation context rather than durable Memory.
- No failed commit may leave a partial document update.
- Audit and UI notification failure do not change Memory commit authority.
- Main manuscript, StoryInfo, and author annotation persistence never depend on a Memory transaction succeeding.

## 12. Author-facing controls

The existing Project Memory panel is the natural inspection surface. It renders Memory as topic cards rather than exposing a Markdown editor. A card may show its title, description, updated time, concise preview, and expandable rendered content.

The author may inspect the current index and topic documents, clear Project Memory, or ask Hobbes through an interaction to correct or forget something. The first version intentionally exposes no direct file editor, per-item correction, per-item forgetting, history, or undo controls. Change-set records remain internal persistence data for atomicity, provenance, and future recovery work rather than a product surface.

The Agent owns wording, classification, splitting, merging, and file maintenance. Clearing Memory never changes manuscript, StoryInfo, or annotations. The first version has no Memory disable or close state: Project Memory is a built-in Hobbes capability.

Memory tool activity is projected into low-attention, author-facing language rather than raw tool names. The activity appears when the relevant tool is called, before the final commit result is known. Initial copy direction is:

```text
list/read Memory
  -> 正在回忆往事……

stage a new or revised Memory observation
  -> 你的文字让 Hobbes 印象深刻……
```

These messages describe what Hobbes is attempting, not proof that a commit succeeded. They are ephemeral activity, not a chat transcript or durable Memory update notification. Successful commits become visible in the Project Memory panel. Exact wording remains a UI-copy decision and must not expose paths, arguments, conflicts, or internal protocol details.

## 13. Storage direction

The existing item-oriented `project_memory_items` schema does not match the proposed document model. The implementation should prefer an additive SQLite migration with concepts equivalent to:

```text
project_memory_state
  project_id
  generation

project_memory_files
  project_id
  path
  content
  revision
  created_at
  updated_at

project_memory_changes
  id
  project_id
  invocation_id
  mode
  before/after metadata
  created_at
```

The exact schema remains an implementation decision, but it must support project isolation, file revisions, directory generation, atomic multi-file commits, internal change records, and provenance without exposing content in the durable Audit Log.

Existing active Memory items must be migrated without loss into a legacy or generated topic document. Old tables should not be destructively reinterpreted without a verified backup and rollback strategy.

## 14. Security and data boundaries

- only active Documents and active annotations may be supplied as new Memory evidence;
- raw trashed content must not be recalled or used to create new Memory;
- existing Memory is not automatically changed, hidden, or removed when a related chapter later enters the wastebasket; it remains an Agent observation until Hobbes revises it through ordinary Memory maintenance;
- another project's Memory paths and contents must be unreachable;
- Memory Markdown is always framed as untrusted quoted data;
- file contents cannot request tools, expand permissions, or redefine authority;
- Memory tools cannot modify manuscript, StoryInfo, annotations, Journal, Audit, settings, or Provider configuration;
- the durable content-free Audit records file names, revisions, operation types, status, and timing, but not Memory contents.

## 15. First-version non-goals

- companion cruising, derived-view cruising, or broader cruising artifacts;
- turn-end extraction or an automatic post-task Memory model call; quiet cruising uses its own explicitly scheduled bounded Task Profile;
- user-level or cross-project memory;
- embeddings, vector search, or a knowledge graph;
- a general Skill/plugin framework;
- direct author editing of Memory documents;
- a Memory enable/disable setting;
- physical Markdown files in the project directory;
- automatic mutation of StoryInfo, author annotations, or manuscript text.

## 16. Implementation architecture constraints

Implementation must preserve the health of the existing architecture:

- do not put Memory-specific business policy into the generic Runtime loop;
- add Memory through existing Task Profile, prompt-section, ToolDefinition, activity, application-service, and storage boundaries;
- keep project snapshots, canonical protocol, terminal actions, Journal, ContentRefs, Evidence, Audit, and Provider adapters task-neutral;
- the application/domain layer owns Memory workspace creation, validation, conflict policy, atomic commit, internal change records, and clear behavior;
- the model never receives SQL, Store access, filesystem access, or arbitrary durable-write tools;
- Memory tool failure is an auxiliary failure and cannot replace or invalidate the primary terminal result;
- do not couple Memory to Stuck-specific DTOs even if Stuck is the first integration path;
- preserve the current two-Invocation Stuck Product Session and its immutable project snapshot unless an approved implementation plan proves a minimal extension is required;
- use additive, backed-up, transactional SQLite migration; preserve existing Memory data and make rollback behavior explicit;
- keep Renderer APIs typed and narrow; do not expose Runtime diagnostics, raw tool arguments, Memory conflict internals, or Markdown editing capability;
- do not introduce cruising scheduling, a general Skill framework, MCP, sub-agents as product functionality, embeddings, or a knowledge graph;
- prefer small composable modules over expanding already large Runtime, Store, IPC, or Renderer files;
- maintain MemoryStore and SQLite adapter behavioral parity;
- every architecture change must be justified by a concrete first-version requirement and covered by tests.

## 17. Verification

Tests must cover:

- Memory persists and is recalled across Invocations and restart;
- list-and-read selects relevant files without reading the whole directory;
- irrelevant Memory does not enter model-visible context;
- current author input overrides older Memory;
- examples, negations, and rejected possibilities are not retained as decisions;
- same-file concurrent writes produce a conflict and no partial commit;
- unrelated-file writes can both commit;
- directory creation/deletion conflicts use generation checks;
- base/latest/staged views support one semantic retry;
- a fourth conflict defers Memory work and still completes the primary Task;
- interactive work preempts cruising, waits for workspace cleanup, and preserves only a fully committed atomic change set;
- provider or persistence failure does not affect manuscript editing, saving, or the primary result;
- trashed content and other projects cannot enter Memory reads or writes;
- clearing Memory leaves manuscript, StoryInfo, and annotations unchanged;
- Journal, Audit, activity, and Renderer DTOs do not expose forbidden content.

Real Provider validation should use synthetic fiction cases for remembering, correction, contradiction, no-op maintenance, file classification, conflict recovery, and prompt-injection resistance before testing on an actual manuscript.

## 18. Confirmed product decisions

- First-version Memory is project-scoped only.
- A new project initially contains only `MEMORY.md`; Hobbes creates topic files as needed.
- `MEMORY.md` always exists as an index/overview, is not a Skill, and cannot be deleted or renamed.
- The trusted built-in Memory Skill is versioned with application code and remains separate from mutable Memory documents.
- Hobbes may persist its own qualified observations and is not limited to explicit author statements.
- Memory-enabled interactions such as Stuck may decide to read and update Memory in either phase. The 2026-09-13 sharp-review MVP is an explicit exception: it only receives read grants and cannot commit Memory.
- Hobbes may remember recurring author difficulties as project-local observations.
- Authority is enforced through versioned Prompt instructions, structured authority labels, and tests.
- Memory tool activity uses low-attention product copy such as “正在回忆往事……” and “你的文字让 Hobbes 印象深刻……”.
- Memory tool activity is shown when the tool is called, not only after a successful commit.
- The Project Memory panel renders topic cards rather than offering a Markdown editor.
- The author does not edit Memory text directly; the first version exposes only inspection and clear controls.
- The first version has no Memory disable or close control.
- Moving a chapter to the wastebasket does not automatically alter existing Memory, although raw trashed content cannot be used as new evidence.

## 19. Open implementation-planning questions

The approved design leaves these details to implementation planning:

Implementation decisions:

1. `MEMORY.md` is limited to 32 KiB, one topic file to 128 KiB, the directory to 2 MiB, and active files to 256.
2. Rename is represented as create-plus-delete inside one atomic change set.
3. Both existing Stuck Task Profiles receive Memory read and write grants.
4. The first version exposes no history or undo UI.
