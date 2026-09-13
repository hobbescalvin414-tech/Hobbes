# Hobbes

Hobbes is an author-first desktop writing environment. It keeps the manuscript at the center, supports sustained local writing, and offers one bounded **和 Hobbes 交换一下意见** interaction without taking authorship away from the novelist.

The current candidate build includes Agent Runtime V1, project-scoped virtual Markdown Memory, the writing-experience and StoryInfo increment, recoverable wastebaskets, and DeepSeek V4 Pro Thinking support. Automated verification, real DeepSeek smoke checks, and a production-shaped long-running interaction pass. Broader author-run product acceptance, cross-platform packaging, and release preparation remain incomplete.

## Current capabilities

- Local Electron editor built with React and Tiptap.
- Multiple local projects with **full manuscript** and **chapters** templates.
- Continuous chapter writing, chapter creation and renaming, and live chapter/project word counts.
- Recoverable chapter and annotation removal through a project wastebasket.
- Device-level font, size, line-height, and manuscript-width presets.
- Serialized autosave with optimistic revisions and durable conflict-recovery snapshots.
- Author-owned novel title and overall story description, separate from Project Memory.
- One function button opens the resizable sidebar for annotations, Hobbes, Memory, export, cruising, and display settings; closing it returns all width to the manuscript.
- Anchored author notes with paragraph-end bookmark entrances.
- Explicit sharp-review interactions with titled, collapsible report history, free-form critique, and read-only Memory.
- DOCX, Markdown, and text export of active manuscript content.
- Full/chapter metadata, complete manuscript reads, and natural-paragraph range tools with shared reading guidance.
- A two-turn “卡住了？” flow whose draft and running state survive sidebar closing and tab switching.
- Task-neutral Agent Runtime with DeepSeek SSE, read-only project-source tools, scoped virtual-Memory tools, immutable task snapshots, bounded context, evidence, journaling, and content-free audit.
- Project-scoped virtual Markdown Memory that interactive Hobbes Tasks may maintain without blocking the primary writing task.

Hobbes does not currently provide permanent chapter deletion, chapter reordering, cloud sync, collaboration, mobile support, manuscript-mode conversion, a knowledge graph, or AI manuscript writes.

## Run locally

Requirements:

- Node.js 22.12 or newer
- npm 11 or newer

```bash
npm install
npm run dev
```

The database lives in Electron's application data directory. A new installation opens the project entry flow and offers the two manuscript templates.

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

Restart the application after editing the file. Hobbes stores the API key as plaintext in this user-only configuration file. Using DeepSeek sends the bounded task context described in the UI to an external provider.

## Verify

```bash
npm run lint
npm run typecheck
npm test
npm run build
```

## Current documents

- [Long-term vision](docs/vision.md): protected product direction that Hobbes should implement step by step; it is not limited to the current release scope.
- [Product](docs/product.md): product promise, principles, and interaction boundaries.
- [Architecture](docs/architecture.md): current data model, desktop boundaries, persistence, and Agent Runtime.
- [Agent Runtime](docs/agent-runtime.md): current Runtime invariants, boundaries, and extension rules.
- [Implementation status](docs/status.md): current candidate scope, verification, known limits, and pending acceptance.
- [Documentation map](docs/README.md): document authority and archive policy.

Historical designs, implementation plans, and acceptance snapshots are retained under [`docs/archive/`](docs/archive/) and are not current instructions.

The UI labels sharp review as “评稿” with “听Hobbes谈谈作品面对的问题”, quiet cruising as “唤醒 Hobbes”, and display preferences as “阅读与排版”. A page-styled switch controls waking; scope, export, and typography choices use the shared keyboard-accessible in-page menu instead of native selects.
