# Writing Experience and Story Information

> Archived decision record. The implemented current behavior is documented in `../product.md`, `../architecture.md`, and `../status.md`; this file is retained only for rationale and history.

## Status

Implemented on the uncommitted `feat/writing-experience-design` worktree and retained as the decision record for the writing-experience and StoryInfo increment.

The canonical description of current behavior now lives in `../product.md`, `../architecture.md`, and `../status.md`. This document preserves the decisions and rationale that led to the implementation; future status changes should be made in the canonical documents rather than by expanding this record.

## Product intent

This increment should make it easier to begin a story, organize it at the level the author actually needs, and stay focused while writing.

The manuscript remains the center of the product. Project and chapter controls should support writing without turning Hobbes into a project-management interface. Story information is explicit author-owned context, not AI memory, and AI must never modify it.

## Confirmed product decisions

### Projects

Hobbes will provide a project list and a clear entry point for creating a project. It will no longer assume that the oldest project is always the project to open.

The first project list remains intentionally small:

- show existing projects;
- open a selected project;
- create a project;
- remember and restore the last opened project as a device preference;
- return to the project list through a quiet action in the writing view.

Each project row shows only a lightweight project label, the novel title when one has been saved, manuscript structure, full-manuscript word count, and last edited time. The project label is only an internal identifier for distinguishing local projects; the novel title is the author-facing title and may be empty. It does not show goals, progress scoring, or AI status.

Project deletion, archiving, folders, search, pinning, and other project-management features are deferred.

### New-project templates

Project creation offers two templates:

1. **Full manuscript** — title and body, with no chapter concept shown in the writing UI.
2. **Chapters** — an ordered chapter list whose chapter titles may be empty.

Choosing a template is the only required structural decision. The project label may use an application-generated provisional value. The novel title and StoryInfo are not required during project creation.

Both templates use the same Document-backed manuscript storage. A full-manuscript project contains exactly one stable Document, but the UI does not present that Document as a chapter.

### Empty manuscripts

New Documents contain an empty ProseMirror paragraph. Guidance such as “从这里开始写你的故事。” is an editor placeholder and is never persisted as manuscript text.

Existing persisted text is never removed automatically during migration, including an old seeded prompt that may have been edited or intentionally retained.

### Chapter operations

The first increment includes:

- creating a chapter;
- renaming a chapter;
- a clearer active-chapter state and chapter list.

Chapter order is expressed by list position only. Hobbes does not generate or display “第 1 章” style sequence labels. When a title is empty, the list uses a muted “未命名章节” display fallback without persisting that fallback as the title.

A new chapter is inserted immediately after the active chapter and becomes active after the current manuscript save has been flushed. Its manuscript and title are both empty.

User-controlled chapter reordering, including up/down controls and drag-and-drop, is deferred. The persisted order remains necessary so that a new chapter can be inserted immediately after the active chapter. Chapter deletion is also deferred because it would introduce irreversible manuscript loss, annotation cascade behavior, last-chapter rules, and recovery requirements.

### Story information

The first increment stores only:

- the novel title, which may be empty;
- one optional overall story description.

The description is free-form and may be empty or cleared. A short hint may explain that it can contain background, characters, narrative viewpoint, tone, themes, or important constraints, but none of these are separate required fields.

This avoids making project creation feel like a questionnaire and avoids prematurely creating character, setting, timeline, or knowledge-graph models.

### Writing display preferences

The writing surface provides a small set of display presets for:

- font category;
- font size;
- line height;
- manuscript width.

These are device-level preferences. They are not part of manuscript content, do not increment Document revision, are not project metadata, and are not sent to an Agent.

Preferences should use semantic presets or bounded values rather than persisting platform-specific font names or arbitrary CSS.

### Word counts

In chapter mode, the writing header shows:

> 本章 X 字 · 全文 Y 字

In full-manuscript mode, it shows only:

> 全文 Y 字

The active Document count updates from current renderer state, including unsaved edits. The full-manuscript total combines the current in-memory content of all Documents, so the number does not lag behind autosave.

The shared counting rule is:

- each Han, Hiragana, Katakana, or Hangul character counts as one;
- each consecutive non-CJK letter or number sequence counts as one word;
- whitespace and punctuation do not count.

Renderer and Agent manuscript statistics must use the same shared implementation. Counting may be throttled for long manuscripts and must not disrupt typing or IME composition.

## Manuscript organization model

### Decision

“Full manuscript without chapters” is a Project presentation and organization mode, not a separate body-storage model.

```text
Project.manuscriptMode = "single" | "chapters"

single
  -> exactly one Document
  -> chapter navigation and chapter title are hidden
  -> the Document is described as the manuscript/body

chapters
  -> one or more ordered Documents
  -> chapter navigation and chapter titles are visible
```

The mode must be explicit. It must not be inferred from `documents.length === 1`, because a chapter-based project may legitimately contain only one chapter.

### Rationale

Keeping one Document model:

- preserves Document IDs when presentation mode changes;
- preserves optimistic revisions and autosave behavior;
- preserves annotation anchors;
- lets Agent full-manuscript and range readers reuse the existing path;
- avoids two canonical manuscript stores;
- keeps a future transition from one body to chapters possible without migrating the original text.

A separate project-level body table would require parallel save, revision, annotation, IPC, and Agent-reading implementations. Moving content between that table and Documents would also invalidate or complicate anchors.

### Template immutability

The selected manuscript mode cannot be changed after project creation in the first increment. The product does not expose conversion controls.

This avoids introducing implicit split, merge, rename, and annotation-anchor semantics before a real conversion workflow has been designed. Mode conversion may be added later as an explicit, previewable operation that never silently combines or deletes content.

### Deeper hierarchy

Volume–chapter hierarchy is deferred. The first implementation should not add a generic tree, parent IDs, or empty container Documents. If author use demonstrates a need for volumes, they can later be introduced as lightweight groups over ordered chapter Documents.

## Writing-surface experience

### Layout and focus

The writing surface should:

- keep the manuscript visually dominant;
- provide a generous clickable editing area even when the manuscript is short;
- focus the editor when the author clicks unused space within the manuscript area;
- distinguish the lightweight project label, novel title, chapter title, and body without heavy chrome;
- hide chapter-only labels in full-manuscript mode;
- preserve useful vertical space above and below the active paragraph;
- avoid visible layout jumps when save state or side panels change.

The chapter list should be clearer but remain quiet. It should show titles, order, active state, and a simple new-chapter action rather than dashboards or dense metadata.

### Button styling

All buttons in Hobbes use a borderless visual style. This applies to primary actions, secondary actions, chapter controls, panel toggles, selection actions, and icon buttons.

Removing borders must not remove interaction clarity. Buttons distinguish their states through restrained background, text color, opacity, spacing, and shape. Keyboard focus remains clearly visible through an accessible focus ring or outline that appears only during focus interaction; this focus indicator is not treated as a persistent button border.

Hover, active, disabled, destructive, busy, and selected states must remain distinguishable without relying on borders. Controls that visually resemble plain text must still have an adequate click target and accessible name.

### Editing behavior

The first increment should preserve native, predictable editing:

- undo and redo continue to work through ProseMirror;
- common platform editing shortcuts remain available;
- Chinese IME composition must not cause lost text, incorrect selection updates, or disruptive save cycles;
- pasting long plain or rich text must remain usable;
- a failed save leaves the latest editor content visible and retryable;
- switching projects or Documents first flushes pending manuscript saves;
- a failed flush keeps the author on the current manuscript.

This increment does not add a complex formatting toolbar, page-layout simulation, Markdown editing mode, writing goals, or productivity scoring.

### Selection actions

Selection-based actions should remain close to the selected text and consume little attention. “添加批注” and “Stuck?” may share a lightweight selection affordance, while the existing context-menu route may remain available.

Changing Documents must clear the selection and discard or cancel any Document-bound Stuck? session, as the current implementation already does through the `documentId` lifecycle.

### Save status

Save status remains quiet but unambiguous:

- 保存中;
- 已保存;
- 保存失败, with a retry path;
- 保存冲突, without replacing the local editor content.

Word counts and save state may share the writing header, but neither should compete visually with the manuscript.

## Domain model

### Project

Extend Project with structure and recency information:

```ts
type ManuscriptMode = "single" | "chapters";

type Project = {
  id: string;
  title: string;
  manuscriptMode: ManuscriptMode;
  structureRevision: number;
  createdAt: string;
  updatedAt: string;
};
```

`title` remains the lightweight local project label for compatibility; it is not the novel title. `structureRevision` increments when Document membership, Document title, or the internally maintained Document order changes. The manuscript mode is fixed at creation in this increment. The revision prevents stale structural operations and gives Agent reads a version for chapter order and naming.

### Document

Document remains the canonical unit of manuscript content and keeps its existing content revision.

The persisted `kind="chapter"` constraint may remain during this increment for migration simplicity, but application and Agent code should avoid assuming every Document is presented as a chapter. The mode determines user-visible terminology.

New Document content is an empty ProseMirror document:

```json
{
  "schemaVersion": 1,
  "value": {
    "type": "doc",
    "content": [{ "type": "paragraph" }]
  }
}
```

### Story information

Use a separate author-owned aggregate:

```ts
type StoryInfo = {
  projectId: string;
  title: string;
  description: string;
  revision: number;
  updatedAt: string;
};
```

The novel title and description are saved together as one author-owned aggregate. Updating them checks and increments only `StoryInfo.revision`; it does not change `structureRevision`.

StoryInfo is not Project Memory. It has no certainty, inference, supersession, or AI ownership fields because its entire content is an explicit current author statement.

### Editor preferences

```ts
type EditorPreferences = {
  font: "serif" | "system";
  fontSize: "small" | "standard" | "large";
  lineHeight: "compact" | "comfortable" | "loose";
  width: "narrow" | "standard" | "wide";
};
```

Exact rendered values remain UI implementation details. Defaults should remain close to the current comfortable reading layout.

## SQLite changes

Add a migration after the current V6 schema.

### Projects

Add:

```text
manuscript_mode TEXT NOT NULL DEFAULT 'chapters'
structure_revision INTEGER NOT NULL DEFAULT 1
updated_at TEXT
```

Existing projects migrate to `chapters` and retain all existing Documents and visible behavior. `updated_at` is initially copied from `created_at` where missing.

### Story information

Add:

```text
project_story_info
- project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE
- title TEXT NOT NULL DEFAULT ''
- description TEXT NOT NULL DEFAULT ''
- revision INTEGER NOT NULL DEFAULT 1
- updated_at TEXT NOT NULL
```

Create one empty row for each existing project. Updates use `expectedRevision` and increment the revision atomically.

### Editor preferences

Add a singleton device-level preferences table or equivalent main-process-owned local preference store. It must not be linked to Project or included in project context.

### Document ordering

Chapter creation runs in a transaction and maintains contiguous order values while inserting the new Document after the active Document. No public reorder operation is added in this increment.

If a unique `(project_id, order_index)` index is introduced, legacy rows must first be normalized deterministically by their existing order and ID.

### Migration safety

Migration must not rewrite `content_json`, Document IDs, Document revisions, annotations, or anchors. Tests should cover an upgrade from a real V6-shaped fixture.

The existing transaction protects against a partially applied schema migration, but it does not replace backup and recovery. Before shipping the migration, Hobbes should create or document a recoverable pre-migration database copy using a SQLite-safe backup mechanism rather than copying only the main file while WAL pages may still be pending.

## Store and application services

The Store boundary should gain focused operations rather than a general update method:

```text
listProjects()
openProject(projectId)
createProject(template, optionalProjectTitle)
updateStoryInfo(projectId, title, description, expectedStoryRevision)
createDocument(projectId, afterDocumentId?, expectedStructureRevision)
renameDocument(documentId, title, expectedStructureRevision)
getEditorPreferences()
updateEditorPreferences(preferences)
```

Application services enforce these invariants:

- a `single` project has exactly one Document and cannot create additional Documents;
- a `chapters` project has at least one Document;
- Document titles may be empty, including in chapter mode;
- project-name defaults are generated by the application, not trusted from the renderer;
- structure mutations are atomic and revision-checked;
- StoryInfo mutations are author-initiated and revision-checked;
- display preferences cannot mutate Project or Document data.

The in-memory Store used by tests must implement the same behavior.

## IPC and preload API

Replace implicit oldest-project opening with explicit project selection. Suggested narrow channels are:

```text
project:list
project:create
project:open
story-info:update
document:create
document:rename
preferences:get-editor
preferences:update-editor
```

All inputs remain strict Zod schemas. Important bounds include project-name, novel-title, chapter-title, and description length, exact creation-template values, and positive expected revisions.

Structural mutations should return the canonical updated Project/Documents state so the renderer does not have to guess server-generated ordering or revisions.

## Renderer flow

### Startup and project list

On startup:

1. load the project list;
2. open the remembered project if it still exists, otherwise show the list;
3. when no projects exist, show the lightweight new-project entry state;
4. create a project only after the author chooses a template.

The creation surface contains a template choice and an optional project label. The novel title and overall description are edited later and never block creation.

### Project opening

Opening or switching projects must flush pending saves first. On failure, the current editor remains mounted and the project switch does not proceed.

The save queue must begin tracking all Documents returned by the newly opened project. State from the prior project—selection, annotations in view, Stuck? session, and active Document—must be cleared safely.

### Chapter navigation

In `single` mode, omit the chapter navigation and chapter heading. Do not expose a mode-conversion action.

In `chapters` mode, show the chapter list, create action, and rename action. Do not add user-controlled chapter reordering in this increment, and do not display generated chapter sequence numbers. An empty title is shown as a muted “未命名章节” UI fallback. Creating a chapter flushes the current Document, inserts a new empty Document immediately after it, tracks the new Document, and then activates it.

### Story information UI

Open story information from the novel title or a nearby low-emphasis action. Use a temporary drawer, popover, or modal rather than another permanently visible column.

The author can:

- inspect the saved title and description;
- edit and explicitly save them;
- clear the description;
- retry after a failure without losing the draft.

Saving is explicit because StoryInfo is high-authority author input. If the author tries to close the surface with unsaved changes, Hobbes asks whether to discard them or continue editing.

Under the description input, show non-binding guidance such as:

> 可以写故事背景、人物、叙事视角、基调、重要约束，或任何希望 Hobbes 理解的内容。

## Agent project context

### Authority

StoryInfo is author-owned durable context. Add an authority class and source version such as:

```text
authority: author-story-info
source: story-info
id: projectId
revision: storyInfo.revision
```

The practical authority order is:

```text
current explicit author statement in the active task
  > saved StoryInfo and author annotations
  > current manuscript evidence
  > older active Project Memory
  > AI inference
```

StoryInfo expresses author intent and declared facts, while the manuscript shows what is currently on the page. If they diverge, the Agent should describe the difference rather than silently rewriting one source with the other.

### Default context

For Stuck?, preload the saved novel title and overall description when present, plus manuscript context centered on the active chapter. The internal project label is not Agent context.

In chapter mode, manuscript preload includes:

- the active chapter;
- the trailing portion of the immediately previous chapter, when one exists;
- the leading portion of the immediately next chapter, when one exists;
- the number of chapters that exist before and after the active chapter, including chapters not loaded into context.

The total preloaded manuscript-text budget is 50,000 Unicode code points. The active chapter has priority, while context from both adjacent chapters should be retained when they exist. Reserve up to 5,000 characters for each existing adjacent chapter, allocate the remaining budget to the active chapter up to 40,000, and then redistribute any budget unused by a short active chapter across the adjacent chapters. An adjacent chapter may therefore exceed 5,000 characters, but the total never exceeds 50,000.

In full-manuscript mode, preload up to 50,000 characters from the single Document, centered around the current selection when the manuscript exceeds the limit.

Every included Document is accompanied by explicit scope metadata:

```text
documentId
title
order
revision
totalCharacters
includedStart
includedEnd
complete
```

The Agent must also be told the active chapter's position and the number of earlier and later chapters. If any Document is only partially included, the context must state which chapter was truncated and which character range was provided. It must never present a partial chapter as complete.

The overall story description is a separate, bounded author-owned contribution and carries its StoryInfo revision. Its configured input limit and any truncation must likewise be explicit to the Agent.

### On-demand context

Add a read-only `read_story_info` tool for Tasks that are granted access. It may return the complete bounded/paged description and its source revision.

The Runtime receives no StoryInfo mutation tool. An AI response can discuss or suggest changes, but only a renderer action explicitly confirmed by the author may persist them.

The second Stuck? turn continues to receive assembled product-session context and no read tools. A Stuck? Product Session freezes the manuscript, StoryInfo, annotation, Project Memory, and structure snapshots used by its first turn; the second turn reuses that snapshot plus the author's answer rather than rereading live project data. This is snapshot isolation, not a user-visible write lock: writing, StoryInfo editing, chapter creation, and chapter renaming remain available while AI work is running. Later invocations, including future cruising jobs, read a new snapshot.

### Structural source versions

Current manuscript cursors are fingerprinted primarily by Document ID and content revision. Chapter creation or rename would not invalidate those cursors. Project-reading fingerprints and results should therefore include `structureRevision`, Document title, and internal order where relevant.

This allows Agent evidence to distinguish:

- manuscript content version;
- project structure and ordering version;
- StoryInfo version;
- annotation snapshot version;
- Project Memory generation.

### Privacy copy

The Stuck? disclosure should state that the selected text, nearby manuscript, author description, annotations, and Project Memory may be sent within the defined Task scope. It must distinguish default context from information the model may request on demand.

## Delivery phases

### Phase 1: domain and migration

- add Project mode, structure revision, and update time;
- add StoryInfo and editor preferences;
- change new-document content to an empty paragraph;
- add shared word-count logic;
- add migration and Store tests.

### Phase 2: project and structure services

- add project listing and creation;
- open projects by ID;
- add chapter create and rename;
- add application-service and IPC validation tests.

### Phase 3: project entry and writing UI

- add the project list and two-template creation flow;
- add conditional chapter navigation;
- add chapter actions;
- apply the borderless button system across existing and new controls;
- add writing-surface focus, placeholder, layout, and save-state improvements;
- add live chapter/full-manuscript word counts;
- add device-level display controls.

### Phase 4: story information

- add title and overall-description editing;
- add explicit save and clear behavior;
- retain drafts on failure;
- verify restart persistence and revision conflicts.

### Phase 5: Agent context

- add StoryInfo contributor, authority, access scope, and read tool;
- update structure-aware fingerprints and source versions;
- update Task prompts and privacy copy;
- test exact default and on-demand outbound scope.

### Phase 6: hardening and product acceptance

- test migration from V6 data;
- test long Chinese manuscripts and IME composition;
- test project/Document switching with pending and failed saves;
- test restart behavior and missing preferences;
- inspect real-provider requests for bounded StoryInfo scope;
- dogfood both project templates without expanding Stuck?.

## Acceptance criteria

The increment is acceptable when:

- existing V6 projects open with all content, revisions, annotations, and memory intact;
- a new full-manuscript project shows no chapter concept but stores its body in one stable Document;
- a new chapter project starts with one empty chapter and supports create and rename;
- no new manuscript contains persisted placeholder text;
- the selected creation template remains fixed and no conversion control is exposed;
- title and overall description can be viewed, edited, saved, and cleared;
- StoryInfo remains distinct from Project Memory and cannot be modified by Agent tools;
- chapter and full-manuscript counts update from current unsaved renderer state and share one counting rule with Agent statistics;
- display preferences survive restart without changing manuscript content or revision;
- all buttons are borderless while retaining clear hover, active, disabled, selected, busy, and keyboard-focus states;
- Chinese IME, undo/redo, long paste, autosave, and selection remain stable;
- save or structural failures leave the author's latest visible text recoverable;
- project switching does not proceed after a failed manuscript flush;
- model failure or unavailable configuration never blocks project navigation, editing, or saving;
- outbound Agent context contains only the documented bounded StoryInfo scope.

## Explicitly deferred

- chapter deletion and recovery;
- project deletion, archive, folders, and search;
- user-controlled chapter ordering, including up/down controls and drag-and-drop;
- conversion between full-manuscript and chapter modes;
- merging chapters into one manuscript or automatically splitting a manuscript;
- volume–chapter hierarchy;
- structured character, location, timeline, theme, or relationship models;
- AI-generated or AI-maintained StoryInfo;
- writing goals, streaks, productivity scoring, and dashboards;
- complex rich-text formatting and page-layout simulation;
- cloud sync, collaboration, mobile support, knowledge graphs, MCP, and sub-agents.
