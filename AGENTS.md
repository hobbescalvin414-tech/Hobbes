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

- Read the product and technical documents in `docs/` before changing architecture or product behavior.
- Keep the manuscript at the center of the product.
- AI tasks may propose annotations or text changes, but must not change manuscript text without explicit user confirmation.
- Keep the first implementation small. Do not add MCP, sub-agents, cloud sync, mobile support, or a full knowledge graph unless the scope is explicitly changed.
