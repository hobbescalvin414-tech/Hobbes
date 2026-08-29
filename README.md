# Hobbes

Hobbes is an author-first desktop writing environment. The current code is a walking skeleton for one bounded **Stuck?** interaction.

## What works

- Electron desktop shell with a sandboxed renderer and narrow preload API.
- React and Tiptap chapter editor.
- Local SQLite storage through Node's built-in `node:sqlite` module.
- A provider-neutral Agent Core with complete model/tool message history and JSON Schemas.
- An OpenAI-compatible gateway configured for DeepSeek by default.
- Bounded retries, cancellation, deadlines, structured results, usage, and provenance.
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

### Local model configuration

Hobbes reads `config.json` only from Electron's local `userData` directory. It does not read a model key from the repository, project database, renderer, or environment variables.

Typical paths are:

- macOS: `~/Library/Application Support/Hobbes/config.json`
- Windows: `%APPDATA%\Hobbes\config.json`
- Linux: `~/.config/Hobbes/config.json`

Copy [`docs/model-config.example.json`](docs/model-config.example.json) to that location, replace the placeholder key, and restrict the file to the current user. On macOS/Linux, for example:

```bash
mkdir -p "$HOME/Library/Application Support/Hobbes"
install -m 600 docs/model-config.example.json "$HOME/Library/Application Support/Hobbes/config.json"
```

Then edit the copied file and restart `npm run dev`. `baseURL` is the API root; Hobbes appends `/chat/completions`. The V0 default is DeepSeek's OpenAI-compatible API with model `deepseek-chat`.

V0 permits the API key to remain plaintext in this user-only local file. `FileModelConfigSource` is the boundary intended to move to the operating-system keychain later; no settings UI is included now. A missing file, invalid JSON/fields, or group/world-readable permissions on macOS/Linux produces a clear Stuck? error while leaving editing and saving available.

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

This is not a complete writing product. It does not include full text-anchor recovery, version history, project bundles, import/export, cloud sync, MCP, sub-agents, project memory, or a knowledge graph.
