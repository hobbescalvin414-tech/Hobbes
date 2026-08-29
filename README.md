# Hobbes

Hobbes is an author-first desktop writing environment. The current code is a walking skeleton for one bounded **Stuck?** interaction.

## What works

- Electron desktop shell with a sandboxed renderer and narrow preload API.
- React and Tiptap chapter editor.
- Local SQLite storage through Node's built-in `node:sqlite` module.
- A shared Agent Core configured by a Stuck task profile.
- A deterministic mock model that performs read-only tool calls.
- Selection → focused question → author answer → intent draft → explicit save.
- Selected text has an **Add tag** context-menu action and an inline editor popover.
- Saved annotations live in a separate collapsible lane beside the manuscript.
- The collapsible Hobbes panel stays fixed while the manuscript scrolls.
- Saving an intent never changes manuscript text.
- Autosave is serialized per chapter, flushed at workflow/window boundaries, and protected by revision conflicts.
- Persistent annotations are author-owned; AI guesses are not stored as visible tags.

The first launch creates one local project and one chapter. The database is stored in Electron's application data directory.

## Development

Requirements:

- Node.js 22.12 or newer
- npm 11 or newer

Install and run:

```bash
npm install
npm run dev
```

Checks:

```bash
npm run lint
npm run typecheck
npm test
npm run build
```

## Structure

```text
src/main       Electron window, IPC, and app setup
src/preload    Narrow renderer API
src/renderer   React, Tiptap, and Stuck? UI
src/domain     Project, document, and annotation types
src/app        Small application services
src/agent      Agent Core, task profile, tools, and mock model
src/storage    Storage port and SQLite adapter
src/shared     IPC contracts and JSON types
```

The dependency direction and deferred scope are recorded in [`docs/adr/0001-walking-skeleton.md`](docs/adr/0001-walking-skeleton.md).

## Current limits

This is not a complete writing product. It does not include a real model provider, full text-anchor recovery, version history, project bundles, import/export, cloud sync, MCP, sub-agents, or a knowledge graph.
