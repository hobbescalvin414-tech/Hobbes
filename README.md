# Hobbes

Hobbes is an author-first desktop writing environment. It keeps the manuscript at the center, supports sustained local writing, and offers one bounded **和 Hobbes 交换一下意见** interaction without taking authorship away from the novelist.

The current candidate build includes Agent Runtime V1 and the first complete writing-experience increment. Automated verification and real DeepSeek smoke checks pass. Author-run product acceptance, cross-platform packaging, and release preparation remain incomplete.

## Current capabilities

- Local Electron editor built with React and Tiptap.
- Multiple local projects with **full manuscript** and **chapters** templates.
- Continuous chapter writing, chapter creation and renaming, and live chapter/project word counts.
- Recoverable chapter and annotation removal through a project wastebasket.
- Device-level font, size, line-height, and manuscript-width presets.
- Serialized autosave with optimistic revisions and durable conflict-recovery snapshots.
- Author-owned novel title and overall story description, separate from Project Memory.
- One resizable right sidebar for annotations, Hobbes, and Project Memory; closing it returns all width to the manuscript.
- Anchored author notes with paragraph-end bookmark entrances.
- A two-turn “卡住了？” flow whose draft and running state survive sidebar closing and tab switching.
- Task-neutral Agent Runtime with DeepSeek SSE, read-only project tools, immutable task snapshots, bounded context, evidence, journaling, and content-free audit.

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

## Canonical documents

- [Product](docs/product.md): product promise, principles, and interaction boundaries.
- [Architecture](docs/architecture.md): current data model, desktop boundaries, persistence, and Agent Runtime.
- [Implementation status](docs/v0.md): candidate scope, verification, known limits, and pending acceptance.

## Historical records

- [Runtime V1 acceptance](docs/runtime-v1-acceptance.md): historical Runtime verification record.
- [Writing experience decision record](docs/writing-experience-and-story-info.md): decisions behind the current writing model.
- [Writing experience implementation record](docs/writing-experience-and-story-info-implementation-plan.md): completed delivery plan and review gates.
