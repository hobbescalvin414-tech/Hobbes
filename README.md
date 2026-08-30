# Hobbes

Hobbes is an author-first desktop writing environment. Its current implementation helps a novelist move through one bounded **Stuck?** interaction without surrendering authorship of the manuscript.

Agent Runtime V1 is implemented and production-wired. Automated and synthetic real-DeepSeek acceptance pass; author-run acceptance on *The Lake* is intentionally deferred while separate editor and frontend defects are addressed.

## What the current implementation does

- Opens a local Electron project with a chapter editor built on React and Tiptap.
- Saves manuscript content and author annotations to local SQLite storage.
- Lets the author select text, describe why they are stuck, answer one focused question, and explicitly save a marginal note beside the passage.
- Keeps saved annotations beside the manuscript; AI never edits manuscript text directly.
- Uses a task-neutral Agent Runtime with native tool calls, local schema validation, cancellation, deadlines, retries, usage, evidence, journaling, ContentRefs, and automatic context recovery.
- Uses native DeepSeek SSE when a local model configuration is present; other OpenAI-compatible endpoints require explicit capability declarations.
- Keeps project memory readable and independently editable; Stuck? does not create or modify memory.
- Records a short-lived content-bearing execution journal and a separate durable content-free audit log.

Cruising/background analysis, a knowledge graph or relationship view, and proactive AI comments are not implemented.

## Run locally

Requirements:

- Node.js 22.12 or newer
- npm 11 or newer

```bash
npm install
npm run dev
```

The first launch creates one local project and one chapter. The database lives in Electron's application data directory.

## Configure DeepSeek

Hobbes reads `config.json` only from Electron's local `userData` directory. It does not read a model key from the repository, project database, renderer, or environment variables.

Typical paths:

- macOS: `~/Library/Application Support/Hobbes/config.json`
- Windows: `%APPDATA%\Hobbes\config.json`
- Linux: `~/.config/Hobbes/config.json`

Copy [docs/model-config.example.json](docs/model-config.example.json), replace the placeholder key, and restrict the file to the current user. On macOS/Linux:

```bash
mkdir -p "$HOME/Library/Application Support/Hobbes"
install -m 600 docs/model-config.example.json "$HOME/Library/Application Support/Hobbes/config.json"
```

Restart `npm run dev` after editing the file. `baseURL` is the API root; Hobbes appends `/chat/completions`. The default is `deepseek-chat` at `https://api.deepseek.com`.

Hobbes stores the API key as plaintext in this user-only configuration file. A missing file, invalid field, or group/world-readable permission on macOS/Linux disables AI with a clear error while editing and saving remain available. OS credential storage and a settings UI are later work.

Using DeepSeek sends the bounded context required by Stuck? to an external provider. Do not use a manuscript whose disclosure policy you have not accepted.

## Verify

```bash
npm run lint
npm run typecheck
npm test
npm run build
```

## Documents

- [Product](docs/product.md): audience, principles, interaction model, and the validated real case.
- [Implementation status](docs/v0.md): implemented scope, acceptance status, dogfood checklist, and deferred work.
- [Architecture](docs/architecture.md): desktop boundaries, Agent runtime, memory, storage, and security.
