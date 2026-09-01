# Documentation Map

This directory separates current project rules from historical records so that contributors and Agents do not mistake an old implementation plan for present behavior.

## Current documents

Read these before changing product behavior or architecture:

1. `../AGENTS.md` — repository-wide working rules.
2. `product.md` — product intent, authority order, and author-facing boundaries.
3. `architecture.md` — current implemented system and data boundaries.
4. `agent-runtime.md` — current Runtime invariants and extension rules.
5. `status.md` — current verification state, known limits, and pending acceptance.

`README.md` at the repository root is an entry-point summary. It does not override the documents above.

## Approved designs pending implementation

- `agent-memory.md` — approved project-level Agent Memory design. It is not current implemented fact until implementation, verification, and canonical-document updates are complete.

## How to resolve conflicts

- A current explicit user decision overrides repository documents.
- `AGENTS.md` governs repository work.
- `product.md` governs product intent and authority.
- `architecture.md` and `agent-runtime.md` govern current technical boundaries.
- `status.md` reports what is implemented and verified; it does not define new architecture.
- If code and a current document disagree, report the drift and resolve it explicitly.

## Archive

Files under `archive/` are immutable historical context: design explorations, completed implementation plans, and dated acceptance records. They can explain why a decision was made, but they must not be treated as current requirements, current status, or instructions for new work unless the user explicitly reopens them.
