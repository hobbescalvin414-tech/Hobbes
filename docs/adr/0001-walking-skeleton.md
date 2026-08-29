# ADR-0001: Walking skeleton

- Status: Accepted
- Date: 2026-08-29

## Context

Hobbes needs a small desktop application that proves one complete path without committing the project to a large framework. The first path is selecting manuscript text, opening **Stuck?**, receiving one focused question, and saving a confirmed author intent without changing the manuscript.

## Decision

### Runtime

Use Electron, React, TypeScript, Vite, and Tiptap 3. `electron-vite` builds the main, preload, and renderer entries. Use Node's built-in SQLite module for the first adapter so the skeleton has a real local database without adding an Electron ABI rebuild step. Keep the storage port small so `better-sqlite3` can be tested later if its backup or performance features are needed.

### Dependency direction

```text
renderer -> preload API -> main IPC -> app -> domain ports
                                      -> agent ports

storage -> domain ports
Tiptap  -> renderer editor adapter
Electron -> main and preload only
```

The domain does not import Electron, React, Tiptap, SQLite, or model SDK types. The renderer has no Node, file, SQL, secret, or unrestricted network access.

### Desktop boundary

The main window uses context isolation, no Node integration, and the Chromium sandbox. The preload exposes a narrow `window.hobbes` API. Main validates the sender and every request. Navigation and new windows are denied.

### Content and storage

`DocumentContent` contains versioned editor JSON. Tiptap JSON is the first value stored, but the domain type remains editor-neutral. SQLite stores projects, documents, annotations, and migration history. Document saves use an expected revision and fail on conflict. Renderer saves are serialized per document and flushed before switching chapters, starting Stuck?, and closing the window. The first run creates one project and one chapter. Project bundles, backups, import, export, and version chains are deferred.

### Agent

`AgentCore` runs a bounded loop configured by a `TaskProfile`. It uses a `ToolRegistry` and a `ModelGateway`. The first model is deterministic and local, but it must use the same tool loop and structured result contract as a future provider.

The Stuck task can read the selected text, nearby text, the document, and author notes. It cannot write the manuscript. Its only durable output is an `IntentDraft` explicitly confirmed by the author and then saved as an `author-intent` annotation. Persistent annotations are author-owned (`author-intent` or `author-note`); AI observations and guesses remain non-persistent candidates. The short exchange itself is not long-term memory.

### Annotation lane and assistant panel

Annotations do not render as manuscript blocks. A separate, collapsible annotation lane sits between the manuscript and the Hobbes panel. Selecting manuscript text and choosing **Add tag** from its context menu opens an input beside the selected text. After saving, the annotation appears in the lane at the same anchored height and scrolls with the manuscript.

The Hobbes panel is a separate, collapsible surface for bounded AI interaction. It stays fixed to the viewport and does not scroll with the manuscript.

### Scope

The skeleton does not include a full knowledge graph, AI memory, a real model provider, text generation, version branches, DOCX, cloud sync, MCP, sub-agents, mobile support, or visual polish.

## Consequences

- The first implementation is locally runnable and testable through one real vertical path.
- A future model or storage adapter can be added without changing the renderer flow or domain types.
- Text anchors initially contain a revision, positions, and quote. Mapping and recovery across major edits remain a separate spike.
- Node SQLite must be verified in the selected Electron runtime. Packaging and backup behavior remain follow-up work.
