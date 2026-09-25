# Documentation Map

This directory separates current project rules from historical records so that contributors and Agents do not mistake an old implementation plan for present behavior.

## Current documents

Read these before changing product behavior or architecture:

1. `../AGENTS.md` — repository-wide working rules.
2. `vision.md` — protected long-term product direction; it must survive scope cuts and documentation consolidation.
3. `product.md` — current product intent, authority order, and author-facing boundaries.
4. `architecture.md` — current implemented system and data boundaries.
5. `agent-runtime.md` — current Runtime invariants and extension rules.
6. `status.md` — current verification state, known limits, and pending acceptance.
7. `agent-memory.md` — implemented Agent Memory design and first-version constraints.

`README.md` at the repository root is an entry-point summary. It does not override the documents above.

## Implemented design records

- `architecture-audit.md` — 2026-09-25 audit findings, repair evidence and residual risks; verification record, not new product scope.

- `model-settings.md` — device model configuration, native adapters, safeStorage migration, validation and remaining acceptance.

- `agent-memory.md` — implemented project-level Agent Memory design and verification contract. Current behavior is summarized in `architecture.md`, `agent-runtime.md`, and `status.md`.
- `deepseek-v4-runtime-fix-plan.md` — implemented design record for DeepSeek V4 Thinking streaming liveness, Stuck tool progression, Memory guidance, and content-free activity. Current behavior is summarized in the canonical documents.

## Approved future design

- `review-and-cruising-design.md` — approved product and technical design. Its cruising foundation and quiet Memory-maintenance increment are implemented. Sections 18–20 record the lightweight sharp-review interaction and the later author-requested persistent, titled report history and author-directed revisions. Derived-view cruise tasks remain future work. Current capability remains defined by `status.md`.

## Research references

- `provider-compatibility.md` — evidence and design guidance for future reasoning-model and tool-calling Provider adapters. It does not claim that unimplemented Provider integrations are current capabilities.

## How to resolve conflicts

- A current explicit user decision overrides repository documents.
- `AGENTS.md` governs repository work.
- `vision.md` preserves long-term product commitments and the distinction between permanent principles, current scope, deferred directions, and abandoned ideas.
- `product.md` governs product intent and authority.
- `architecture.md` and `agent-runtime.md` govern current technical boundaries.
- `status.md` reports what is implemented and verified; it does not define new architecture.
- If code and a current document disagree, report the drift and resolve it explicitly.

## Archive

Files under `archive/` are immutable historical context: design explorations, completed implementation plans, and dated acceptance records. They can explain why a decision was made, but they must not be treated as current requirements, current status, or instructions for new work unless the user explicitly reopens them.
