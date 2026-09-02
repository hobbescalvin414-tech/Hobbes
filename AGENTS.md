# AGENTS.md

These instructions apply to the whole repository.

## Branches

- Use `fix/<short-name>` for bug fixes.
- Use `feat/<short-name>` for new features.
- Keep branch names short, clear, and written in kebab-case.
- Do not commit directly to `main` and do not merge into `main` automatically.

## Naming

- Prefer simple, direct words for files, types, functions, and folders.
- Avoid abstract suffixes such as `Manager`, `Coordinator`, or `Orchestrator` unless they describe a real domain concept.

## Project boundaries

- Read the product and technical documents in `docs/` before changing architecture or product behavior. Always read `docs/vision.md`; it records the durable product direction rather than current implementation scope.
- `docs/vision.md` is a protected product document. Do not delete it, replace it through documentation consolidation, or silently narrow its long-term commitments. Change it only after an explicit product decision from the user, and preserve superseded decisions as an explicit amendment when historical context matters.
- Keep the manuscript at the center of the product.
- AI tasks may propose annotations or text changes, but must not change manuscript text without explicit user confirmation.
- Keep the first implementation small. Do not add MCP, sub-agents, cloud sync, mobile support, or a full knowledge graph unless the scope is explicitly changed.

## Documentation authority

- Treat `docs/vision.md` as the protected long-term product direction.
- Treat `docs/product.md`, `docs/architecture.md`, `docs/agent-runtime.md`, and `docs/status.md` as the current product and implementation documents.
- Use `docs/README.md` to understand each document's role and precedence.
- Files under `docs/archive/` are historical records. They may explain earlier decisions, but they are not current requirements or implementation instructions unless the user explicitly asks to revisit them.
- When current code and a current document disagree, report the drift instead of silently choosing the historical behavior.
