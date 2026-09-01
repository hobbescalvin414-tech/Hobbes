# Writing Experience and Story Information Implementation Plan

> Archived implementation record. The described work has already been integrated and must not be treated as a current plan. See `../architecture.md` and `../status.md`.

## 1. Status and baseline

This completed implementation record turned the writing-experience decision record into reviewable batches. It was based on local `main@2843b71`; statements about the feature branch describe that historical point in time.

All ten batches, two independent review rounds, automated verification, and six real DeepSeek smoke cases were complete for that delivery. The canonical current-state descriptions are `../architecture.md` and `../status.md`. This file is retained for implementation history and review gates, not as the primary status document.

The first increment must not add chapter deletion, user-controlled chapter reordering, manuscript-mode conversion, cloud sync, collaboration, mobile support, a knowledge graph, MCP, sub-agents, a new AI mode, or additional visible Stuck? turns.

## 2. Architectural constraints

Every batch must preserve these boundaries:

- SQLite in Electron main remains the only durable store.
- The renderer receives no SQL, filesystem, arbitrary network, or model-secret access.
- IPC stays narrow, typed, sender-validated, and schema-validated.
- Manuscript content remains `DocumentContent` containing ProseMirror JSON.
- `Document.revision` changes only when manuscript content is saved.
- Saves remain serialized per Document.
- Annotation anchors retain their Document ID and revision semantics.
- StoryInfo is author-owned and separate from Project Memory.
- Agent Runtime may read StoryInfo but cannot mutate it.
- AI never changes manuscript text without explicit author confirmation.
- Provider and configuration failures cannot block editing or saving.
- AI work uses immutable input snapshots without locking author operations.

The implementation should extend existing layers rather than create parallel paths:

```text
Renderer
  -> typed preload API
  -> validated main IPC
  -> focused application services
  -> Store interface
     -> SqliteStore / MemoryStore
  -> Agent Runtime through RuntimeStuckService
```

## 3. Current coupling that must be removed

| Area | Current coupling | Required change |
|---|---|---|
| Project loading | `SqliteStore.openProject()` selects the oldest project | Read an explicit `projectId` |
| Runtime project reads | `createStoreProjectReader()` calls the same implicit open | Use a side-effect-free project snapshot reader |
| Renderer boot | `App.tsx` immediately opens one project and selects `documents[0]` | Add project-list, opening, writing, and switching states |
| Save queue | `track()` never refreshes an existing entry and the queue has no project lifecycle | Create one queue per opened project or add explicit disposal |
| Empty manuscript | `emptyDocumentContent()` persists instructional text | Persist an empty paragraph and render guidance as a decoration |
| Text projection | `getDocumentText()` trims text while anchor conversion uses untrimmed positions | Introduce one canonical projection and offset map |
| Word count | Runtime owns a private implementation | Share one pure implementation with Renderer |
| Agent cursors | Fingerprints depend primarily on Document ID/revision | Include project structure revision, titles, and internal order |
| Stuck? continuation | The second invocation may reread live contributors | Freeze one Product Session context snapshot |

## 4. Target domain model

### 4.1 Project

Keep the existing `Project.title` field for migration and code-churn safety, but define it as a lightweight local project label rather than the novel title.

```ts
type ManuscriptMode = "single" | "chapters";

type Project = {
  id: string;
  title: string; // local project label
  manuscriptMode: ManuscriptMode;
  structureRevision: number;
  createdAt: string;
  updatedAt: string;
};
```

Invariants:

- `single` has exactly one stable Document.
- `chapters` has at least one Document.
- The mode is selected at creation and has no mutation API.
- `structureRevision` starts at 1.
- It increments only when Document membership, Document title, or internally maintained order changes.
- Project label changes, if later exposed, use a separate operation and do not affect Agent structure versions.

### 4.2 StoryInfo

```ts
type StoryInfo = {
  projectId: string;
  title: string;       // novel title; may be empty
  description: string; // may be empty
  revision: number;
  updatedAt: string;
};
```

The title and description are one author-owned aggregate and are saved explicitly in one transaction. A successful change increments only `StoryInfo.revision`.

StoryInfo has no certainty, inferred state, supersession, Agent ownership, or automatic update path.

### 4.3 ProjectData and summaries

```ts
type ProjectData = {
  project: Project;
  storyInfo: StoryInfo;
  documents: Document[];
  annotations: Annotation[];
  memory: ProjectMemorySnapshot;
};

type ProjectSummary = {
  id: string;
  projectTitle: string;
  novelTitle: string;
  manuscriptMode: ManuscriptMode;
  wordCount: number;
  updatedAt: string;
};
```

The project list displays `novelTitle` when present and falls back to `projectTitle` or a localized unnamed-project label.

### 4.4 Editor preferences

```ts
type EditorPreferences = {
  font: "serif" | "system";
  fontSize: "small" | "standard" | "large";
  lineHeight: "compact" | "comfortable" | "loose";
  width: "narrow" | "standard" | "wide";
};
```

Preferences are device-scoped. They do not appear in `ProjectData`, source versions, Agent prompts, audit content, or manuscript revisions.

### 4.5 Empty Documents

All newly created Documents use:

```json
{
  "schemaVersion": 1,
  "value": {
    "type": "doc",
    "content": [{ "type": "paragraph" }]
  }
}
```

Existing persisted instructional text must never be detected or removed by migration.

## 5. SQLite V7 migration

### 5.1 Additive schema

The migration should be one ordered V7 transaction:

```sql
ALTER TABLE projects
ADD COLUMN manuscript_mode TEXT NOT NULL DEFAULT 'chapters'
CHECK (manuscript_mode IN ('single', 'chapters'));

ALTER TABLE projects
ADD COLUMN structure_revision INTEGER NOT NULL DEFAULT 1
CHECK (structure_revision >= 1);

ALTER TABLE projects
ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';

UPDATE projects
SET updated_at = created_at
WHERE updated_at = '';

CREATE TABLE project_story_info (
  project_id TEXT PRIMARY KEY
    REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  updated_at TEXT NOT NULL
);

INSERT INTO project_story_info (
  project_id, title, description, revision, updated_at
)
SELECT id, '', '', 1, updated_at
FROM projects;

CREATE TABLE device_preferences (
  singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  last_project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  font TEXT NOT NULL CHECK (font IN ('serif', 'system')),
  font_size TEXT NOT NULL CHECK (font_size IN ('small', 'standard', 'large')),
  line_height TEXT NOT NULL CHECK (line_height IN ('compact', 'comfortable', 'loose')),
  manuscript_width TEXT NOT NULL CHECK (manuscript_width IN ('narrow', 'standard', 'wide')),
  updated_at TEXT NOT NULL
);

INSERT INTO device_preferences (
  singleton_id, last_project_id,
  font, font_size, line_height, manuscript_width, updated_at
)
VALUES (
  1, NULL,
  'serif', 'standard', 'comfortable', 'standard',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
);

WITH ranked AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY project_id
      ORDER BY order_index, id
    ) - 1 AS normalized_order
  FROM documents
)
UPDATE documents
SET order_index = (
  SELECT normalized_order
  FROM ranked
  WHERE ranked.id = documents.id
);

CREATE UNIQUE INDEX documents_project_order_unique
ON documents(project_id, order_index);

CREATE INDEX documents_by_project
ON documents(project_id, order_index, id);
```

All existing projects become `chapters`. Do not infer mode from Document count.

### 5.2 Save-conflict recovery record

A true divergent CAS conflict should not trap the author or lose text. Add a narrowly scoped recovery table either in V7 or the save-hardening batch before enabling multi-project switching:

```sql
CREATE TABLE document_recovery (
  document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
  base_revision INTEGER NOT NULL,
  content_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

This row is not manuscript truth, is never read by Agent Runtime, and is removed after the author resolves the conflict. Its only purpose is crash-safe preservation of the latest local buffer.

### 5.3 Migration safety

Before V7:

1. Create a SQLite-aware backup using `VACUUM INTO` or the supported Node SQLite backup API.
2. Run `PRAGMA quick_check` on the backup.
3. Run V7 inside `BEGIN IMMEDIATE`.
4. On success, run `PRAGMA foreign_key_check` and `PRAGMA quick_check` on the migrated database.
5. On failure, roll back V7, leave migration history unchanged, close the database, and preserve both original and backup files.

The migration must not rewrite Document content, IDs, revisions, annotation anchors, Project Memory, invocations, Runtime journals, ContentRefs, or audit events.

## 6. Store and application services

### 6.1 Store interface

Replace implicit open with explicit, focused operations:

```ts
listProjects(): ProjectSummary[];
getProject(projectId: string): ProjectData;
createProject(input: {
  template: "single" | "chapters";
  projectTitle?: string;
}): ProjectData;

saveDocument(
  documentId: string,
  content: DocumentContent,
  expectedRevision: number
): Document;

createDocument(input: {
  projectId: string;
  afterDocumentId: string;
  expectedStructureRevision: number;
}): ProjectStructureResult;

renameDocument(input: {
  projectId: string;
  documentId: string;
  title: string;
  expectedStructureRevision: number;
}): ProjectStructureResult;

updateStoryInfo(input: {
  projectId: string;
  title: string;
  description: string;
  expectedRevision: number;
}): StoryInfo;

getEditorPreferences(): EditorPreferences;
updateEditorPreferences(value: EditorPreferences): EditorPreferences;
getLastOpenedProjectId(): string | null;
setLastOpenedProjectId(projectId: string): void;
```

`getProject()` is side-effect-free. Recording the last opened project belongs to `ProjectService.open()`, not Runtime readers.

### 6.2 Project creation

Creation is one transaction:

- insert Project with fixed mode and `structureRevision = 1`;
- insert empty StoryInfo;
- insert exactly one empty Document;
- for `single`, retain the Document title as an internal empty value;
- for `chapters`, allow the initial chapter title to remain empty;
- initialize Project Memory state;
- return canonical `ProjectData`.

No Store, service, IPC, or Renderer operation may change manuscript mode.

### 6.3 Chapter creation

Chapter creation must:

1. begin an immediate transaction;
2. load and validate the project and expected structure revision;
3. reject `single` mode;
4. verify `afterDocumentId` belongs to the project;
5. move affected order values through a temporary negative range to satisfy the unique index;
6. insert one empty Document after the active Document;
7. normalize order to `0..n-1`;
8. increment `structureRevision` and `Project.updatedAt` once;
9. return the canonical project and ordered Documents.

No public reorder operation is part of this increment.

### 6.4 Chapter rename

Rename runs in one transaction, accepts an empty title, validates project ownership and expected `structureRevision`, increments structure revision only when the stored title changes, and never changes Document revision or annotation anchors.

### 6.5 StoryInfo

StoryInfo update performs a revision CAS and atomically writes novel title, description, revision, and timestamps. Clearing either field means explicitly saving an empty string.

### 6.6 Save conflict recovery

The normal path remains a serialized optimistic save. On CAS failure:

1. fetch the current Document;
2. if current content equals the submitted content, accept the current revision as saved;
3. if current content equals the queue's base content, update the expected revision and retry exactly once;
4. otherwise persist the local content to `document_recovery` and return a typed divergent-conflict result.

The renderer keeps the local buffer visible. Because it is durably recovered, navigation and closing need not be blocked. Resolving the conflict requires an explicit author choice before either version is overwritten.

## 7. IPC and preload

Suggested channels:

```text
project:list
project:open
project:create
document:save
document:create
document:rename
story-info:update
preferences:get-editor
preferences:update-editor
document-recovery:get
document-recovery:resolve
```

Requirements:

- every object schema uses `.strict()`;
- revisions are positive integers;
- project, novel, and chapter titles have explicit maximum lengths;
- StoryInfo description has a bounded maximum;
- IDs are validated as non-empty bounded strings;
- main validates the sender before parsing and dispatch;
- mutation results return canonical state;
- errors are typed sufficiently to distinguish not-found, stale revision, invalid mode, validation, and persistence failure;
- preload exposes only concrete Hobbes operations.

## 8. Renderer state and flows

### 8.1 Root state

```text
booting
  -> project-list
  -> opening-project
  -> writing
  -> switching-project
  -> closing
```

Do not use one nullable `ProjectData` value to represent all of these states.

### 8.2 Startup

1. Load project summaries and device preferences.
2. Open the remembered project only if it still exists.
3. Otherwise show the project list.
4. If the list is empty, show template creation; do not seed a project in the Store constructor.

### 8.3 Project switching

1. Ask about an unsaved StoryInfo draft.
2. Flush all current-project manuscript saves.
3. If ordinary persistence fails, keep the current project mounted and offer retry.
4. Cancel or detach the current Stuck? UI session.
5. Open the target project explicitly.
6. create a fresh project-scoped SaveQueue;
7. track every returned Document;
8. atomically publish ProjectData and active Document.

Use an opening token so an older response cannot replace a newer project selection.

### 8.4 SaveQueue lifecycle

Prefer constructing a new queue for each opened project. A queue must support disposal that cancels timers and prevents late callbacks from mutating new-project state.

`track()` must never silently retain an old revision for a newly loaded canonical Document.

### 8.5 Chapter operations

- Switching chapters flushes the current Document first.
- Creating a chapter flushes, calls the service, applies the canonical returned structure, tracks the new Document, and only then activates it.
- Renaming is pessimistic: keep the draft locally until the canonical result returns.
- Neither operation is disabled merely because an AI task is running.
- There is no chapter reorder UI.
- Changing the active Document clears selection and detaches the visible Document-bound Stuck? session.

### 8.6 StoryInfo

```text
saved -> editing -> saving -> saved
                  -> error, draft retained
```

StoryInfo is explicitly saved. Closing its surface, switching projects, returning to the project list, or closing the window with a dirty draft offers only continue editing or discard.

AI work does not lock StoryInfo editing. A running task retains its frozen snapshot; later tasks see the saved update.

### 8.7 Editor behavior

- Use a Tiptap placeholder extension or decoration; never add placeholder text nodes.
- Clicking unused manuscript space focuses the editor at the end unless the click targets another control.
- Avoid focus or selection updates during IME composition.
- Keep native ProseMirror undo/redo.
- Keep the author's latest buffer visible during all save failures.
- Preferences map to bounded semantic CSS classes or variables.

## 9. Canonical manuscript text and word counts

Create one shared module that projects ProseMirror JSON into canonical text without trimming leading or trailing content.

The projection contract must define:

- separators emitted between paragraphs, headings, quotes, and list items;
- mapping from ProseMirror positions to UTF-16 offsets;
- mapping from UTF-16 offsets to Unicode code-point offsets;
- stable half-open ranges `[start, end)`;
- behavior for empty blocks and hard breaks.

Prompt formatting may clean a display copy, but all ranges, search results, truncation metadata, anchor matching, and word counts use the untrimmed canonical projection.

The shared word-count scanner counts:

- each Han, Hiragana, Katakana, or Hangul code point as one;
- each consecutive non-CJK letter/number run as one word;
- no whitespace or punctuation.

Renderer counts the active unsaved Document from in-memory ProseMirror JSON. It caches other Document counts and computes the project total from the latest in-memory value for every Document.

## 10. Agent snapshot and context

### 10.1 Product Session snapshot

At Stuck? start, after the current Document flush succeeds, create an immutable session snapshot containing:

```ts
type StuckContextSnapshot = {
  projectId: string;
  activeDocumentId: string;
  structureRevision: number;
  documents: readonly SnapshotDocument[];
  storyInfo: StoryInfoSnapshot;
  annotations: AnnotationSnapshot;
  memory: ProjectMemorySnapshot;
};
```

Invocation A and Invocation B use the same snapshot. Invocation B adds only the application-owned first result and author's answer. It has no read tools.

This is snapshot isolation, not a project lock. The author may continue writing, create chapters, rename chapters, and edit StoryInfo while AI work runs. A future cruising job creates a fresh short-lived snapshot at each run; it must not hold a long-lived mutation lock.

### 10.2 50,000-code-point allocation

`50_000` is a hard maximum for manuscript text, not a target and not a token guarantee. Provider admission may reduce it further.

For chapter mode:

```ts
function allocate(B, active, previous, next, selection) {
  B = min(B, 50_000)

  const sides = countExisting(previous, next)
  const initialAdjacent = sides === 2 ? 5_000 : sides === 1 ? 5_000 : 0
  const activeCap = B - sides * initialAdjacent
  const activeQuota = min(active.length, activeCap)

  let remaining = B - activeQuota
  let previousQuota = previous ? min(previous.length, initialAdjacent) : 0
  let nextQuota = next ? min(next.length, initialAdjacent) : 0
  remaining -= previousQuota + nextQuota

  // Expand adjacent context beyond 5,000 when the active chapter is short.
  // Split equally, then transfer unused capacity to the other existing side.
  distributeBalanced(remaining, previous, next, previousQuota, nextQuota)

  return [
    previousTail(previousQuota),
    activeSelectionCentered(activeQuota, selection),
    nextHead(nextQuota)
  ].filter(nonEmpty)
}
```

Consequences:

- with a long active chapter and two neighbors: approximately `40k + 5k + 5k`;
- with a 10k active chapter and two long neighbors: `10k + 20k + 20k`;
- with one neighbor, that neighbor may consume all budget unused by the active chapter;
- with no neighbor or in `single` mode, the active Document may consume the full budget.

Every fragment contains:

```ts
{
  documentId,
  title,
  order,
  revision,
  totalCharacters,
  includedStart,
  includedEnd,
  complete,
  text
}
```

Ranges use Unicode code-point offsets into the canonical projection. The Agent also receives the active chapter's 1-based position and counts of chapters before and after it. Any truncation is stated in prose as well as metadata.

### 10.3 Provider admission

Before the first Provider request:

1. assemble system instructions, terminal schema, tool schemas, author difficulty, bounded StoryInfo, annotations, and memory;
2. reserve configured maximum output tokens and a safety margin;
3. use the Provider tokenizer when available;
4. binary-search the manuscript character budget from `0..50_000` for the largest admitted request;
5. fail the AI task cleanly if even the non-manuscript request cannot fit.

Recovery and compaction cannot repair an oversized first request because there is no complete tool round to compact yet.

## 11. Source versions, authority, and cursors

Use separate source versions:

```ts
{ source: "manuscript", id: documentId, revision: document.revision }
{ source: "project-structure", id: projectId, revision: project.structureRevision }
{ source: "story-info", id: projectId, revision: storyInfo.revision }
{ source: "author-annotations", id: projectId, revision: annotationSnapshotRevision }
{ source: "project-memory", id: projectId, revision: memory.generation }
```

Authority becomes:

```text
current-author
  > author-story-info == author-annotation
  > manuscript
  > project-memory
  > ai-inference
```

Add `story-info:read`. No StoryInfo write tool or grant is permitted.

Project-reading cursor fingerprints use canonical serialized input containing:

```ts
{
  projectId,
  structureRevision,
  documents: [{ id, revision, title, order }],
  normalizedQuery,
  range
}
```

Chapter creation or rename makes old structure-dependent cursors stale. The already-running Product Session continues using its frozen snapshot; it is not interrupted by live changes.

Privacy copy must distinguish:

- default outbound context: selected text, bounded current/adjacent manuscript, difficulty, saved StoryInfo, preloaded annotations, and Project Memory;
- possible task-granted reads: other project manuscript, StoryInfo, annotations, or Memory;
- never sent: device preferences, secrets, other projects, recovery drafts;
- partial chapters are not represented as complete.

## 12. Implementation batches

### Batch 1: domain and shared text primitives

**Files**

- `src/domain/project.ts`
- `src/domain/document.ts`
- new `src/domain/storyInfo.ts`
- new `src/domain/preferences.ts`
- new shared manuscript projection and word-count modules

**Work**

- add mode, structure revision, StoryInfo, summaries, and preferences;
- change only newly created Document content to an empty paragraph;
- implement canonical untrimmed projection and offset maps;
- implement shared word count.

**Gate**

- unit fixtures for empty blocks, paragraph separators, leading/trailing whitespace, CJK, Latin, emoji, and PM/code-point offset conversion;
- old seeded text remains unchanged.

### Batch 2: V7 migration and explicit project reads

**Files**

- `src/storage/migrations/index.ts`
- `src/storage/Store.ts`
- `src/storage/SqliteStore.ts`
- `src/storage/MemoryStore.ts`
- `tests/sqlite.test.ts`

**Work**

- add V7 schema and backup/integrity workflow;
- add `listProjects()` and `getProject(projectId)`;
- remove production constructor seeding;
- make MemoryStore genuinely multi-project.

**Gate**

- upgrade V6 fixture with byte-equivalent Document JSON and unchanged IDs/revisions/anchors;
- empty database stays empty;
- two projects remain isolated;
- migration rollback and reopen pass.

### Batch 3: project creation and preferences

**Files**

- Store implementations
- `src/app/projectService.ts`
- new preference service
- service tests

**Work**

- atomically create both templates;
- maintain last-opened preference in the application service;
- add device editor preferences.

**Gate**

- `single` creates exactly one empty stable Document;
- `chapters` creates exactly one empty, untitled Document;
- no mode mutation operation exists;
- preferences survive restart and alter no project or Document revision.

### Batch 4: chapter and StoryInfo services

**Files**

- `src/app/documentService.ts`
- new StoryInfo service
- Store implementations and tests

**Work**

- transactional create-after-active and rename;
- explicit StoryInfo save/clear;
- update Project recency without mixing revisions.

**Gate**

- stale structure and StoryInfo revisions fail atomically;
- single mode rejects chapter creation;
- empty chapter and novel titles remain valid;
- structure operations do not change Document revision or annotation anchors;
- no reorder method exists.

### Batch 5: IPC and preload

**Files**

- `src/shared/channels.ts`
- `src/shared/ipc.ts`
- `src/main/ipc.ts`
- `src/preload/index.ts`
- `tests/ipc.test.ts`

**Gate**

- reject unknown fields, invalid modes, oversized text, non-positive revisions, and cross-project IDs;
- verify sender validation for every handler;
- verify renderer receives no raw Electron or storage capability.

### Batch 6: project entry and SaveQueue lifecycle

**Files**

- `src/renderer/src/App.tsx`
- `src/renderer/src/saveQueue.ts`
- project-list and creation components
- renderer/save-queue tests

**Gate**

- valid, missing, and absent last-project flows;
- rapid A/B opening cannot apply a late A response;
- failed flush does not switch projects;
- disposed queue callbacks cannot mutate the new project;
- reopening a Document uses its canonical revision.

### Batch 7: chapter and writing surface

**Files**

- `App.tsx`
- `editor/Editor.tsx`
- chapter UI
- `styles.css`

**Gate**

- new chapter is inserted, tracked, then activated;
- chapter create/rename remains available while AI runs;
- single mode exposes no chapter concept;
- no reorder control exists;
- placeholder never enters JSON;
- IME, undo/redo, long paste, selection, and empty-area focus remain stable;
- live counts include unsaved content.

### Batch 8: StoryInfo UI and save recovery

**Files**

- StoryInfo UI
- SaveQueue and recovery IPC/service
- close/switch boundary handling

**Gate**

- explicit save, clear, failure retry, restart, and dirty-close behavior;
- safe CAS mismatches recover automatically;
- true divergence writes a recovery snapshot before navigation is permitted;
- no recovery content reaches Agent context or audit;
- overwrite requires explicit author choice.

### Batch 9: Agent snapshot, StoryInfo, and structural freshness

**Files**

- `src/runtime/types.ts`
- `src/runtime/projectContext.ts`
- `src/runtime/recovery.ts`
- `src/runtime/runtime.ts`
- `src/app/runtimeStuck.ts`
- `src/runtime/stuckTasks.ts`

**Gate**

- Invocation A and B use the same immutable snapshot;
- live chapter creation/rename does not mutate the running snapshot;
- a later task observes the new structure;
- StoryInfo is read-only, bounded, versioned, and retains authority through compaction;
- structure changes invalidate new live cursors without aborting the frozen session;
- preferences, recovery drafts, secrets, and other projects never appear outbound.

### Batch 10: 50k context and acceptance

**Work**

- add deterministic fragment allocation and Provider admission;
- update privacy copy;
- run real-provider inspection and both template flows.

**Gate**

- `40k/5k/5k` for a long active chapter;
- `10k/20k/20k` when the active chapter is short and both neighbors are long;
- one-sided redistribution;
- selection near start/end;
- emoji and non-BMP code points;
- exact fragment ranges and `complete` flags;
- smaller Provider windows reduce the manuscript budget before sending;
- Provider/configuration failure does not affect writing or saving.

## 13. Review rules

Each batch should be independently reviewable and leave the application in a valid state. Do not land schema, Store, IPC, or Renderer assumptions ahead of the layer that enforces them.

Reviewers should reject:

- a second manuscript storage model;
- mode inference from Document count;
- Renderer-generated IDs, revisions, or authoritative ordering;
- public generic Store update methods;
- a chapter reorder API or hidden conversion endpoint;
- StoryInfo stored in Project Memory;
- Agent mutation access to StoryInfo or manuscript content;
- live contributor rereads during the second Stuck? turn;
- UTF-16 offsets labeled as Unicode character offsets;
- recovery data exposed as canonical manuscript or Agent context;
- model failures coupled to manuscript persistence.

## 14. Documentation and release completion

After all gates pass:

1. run `npm test`, `npm run typecheck`, `npm run lint`, and `npm run build`;
2. test a copied V6 database and retain only redacted verification results;
3. inspect a real Provider request for exact outbound scope;
4. dogfood both templates, Chinese IME, long manuscripts, project switching, and conflict recovery;
5. update the then-current architecture and status documents from proposal language to implemented fact;
6. keep this plan as the implementation record and update the design status.

The increment is complete only when the manuscript remains writable and recoverable through every project, storage, and AI failure path.
