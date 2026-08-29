# Hobbes Roadmap

> This is the single entry point for current scope, progress, gates, and next steps.
> Product principles live in `product-brief.md`; durable decisions live in `decision-log.md`.

## North star

Hobbes helps an author continue writing in their own words. AI succeeds when it understands the work, provides a concise intervention, preserves an author-confirmed intention, and quietly returns attention to the manuscript.

## Milestone language

- **M0 — Foundation:** the executable desktop and domain skeleton.
- **V0 — First real Agent:** one useful AI task running against a real model.
- **V0 dogfood:** the author uses Hobbes while writing a real manuscript.
- **MVP:** the broader product hypothesis described in `mvp.md`; it is not the immediate implementation scope.

This distinction prevents the full MVP wish list from leaking into V0.

## Current status

Last updated: 2026-08-29

| Milestone | Status | Outcome |
|---|---|---|
| Product discovery | Completed for V0 | Author-first principles and the core interaction loop are documented. |
| Technical selection | Completed for V0 | Electron, React, Tiptap, SQLite, and a shared Agent Core were selected. |
| M0 walking skeleton | Completed | Editor, chapters, author annotations, SQLite, mock Agent Core, and the Stuck? flow run locally. |
| Pre-V0 integrity audit | In progress | Saving, flush, revision conflict, annotation ownership, and safety are being reviewed and fixed. |
| V0 real Agent | Planned next | Replace the mock with a real provider and adaptive read-only tool use. |
| V0 dogfood with *Lake* | Planned | Use real stuck moments to evaluate whether Hobbes helps the author return to writing. |

## Immediate sequence

### 1. Finish the pre-V0 integrity gate

Required before real model work:

- serialized or revision-safe document saving;
- no stale response can overwrite newer manuscript state;
- pending edits flush on relevant close, switch, and task boundaries;
- revision conflicts are visible rather than silently overwritten;
- persistent annotations belong to the author;
- lint, typecheck, tests, build, and SQLite smoke pass.

### 2. Build V0 Agent capability

V0 has one user-facing AI entry: **Stuck?**

The intended flow is:

```text
Select manuscript text
  -> open Stuck?
  -> author describes the difficulty
  -> Agent chooses read-only tools and gathers context
  -> Agent gives a concise observation or focusing question
  -> optionally align for one more visible round
  -> propose an author-intent note
  -> save only after author confirmation
  -> return focus to the manuscript
```

V0 implementation includes:

- one real model Provider;
- Agent Core model/tool loop;
- task-specific prompt, tools, budgets, and completion contract;
- read selection, nearby text, chapter, and author annotations;
- cancellation, timeout, structured errors, and usage/provenance;
- secure API-key storage;
- concise output limits;
- explicit confirmation before persistence;
- no direct manuscript mutation.

### 3. Dogfood before expanding features

Use real passages from *Lake* and record each interaction as a validation case. Do not add another Agent task until Stuck? demonstrates repeatable value or clearly exposes a missing primitive.

## V0 acceptance gate

V0 is complete when:

- a real model can decide which allowed read tools it needs;
- its response cites or clearly reflects the selected manuscript context;
- the default visible interaction remains brief;
- the author can discard the entire exchange without durable residue;
- accepted output becomes an author-owned annotation;
- the Agent never changes manuscript text directly;
- failures, cancellation, or offline state never block editing or saving;
- invocation model, prompt version, tool trace, token usage, and input revision are recorded;
- at least five real writing cases are tested, including one where the Agent is wrong;
- the author reports that at least some interactions make returning to the manuscript easier than continuing to chat.

## Explicitly outside V0

- proactive suggestions;
- AI private long-term memory;
- chapter-wide literary review;
- reader-understanding or character graphs;
- AI prose generation or rewriting;
- manual version chains and alternative drafts;
- DOCX support;
- cloud sync, collaboration, mobile, MCP, and sub-agents;
- an open-ended general chat surface.

These may belong to later milestones, but they must not block V0.

## Likely post-V0 task profiles

These are candidates, not commitments:

1. **Look here:** reader response or focused analysis of a selected passage.
2. **Review chapter:** one explicitly chosen lens such as pacing, viewpoint, or character consistency.
3. **Return brief:** help the author recover the last writing state after an interruption.
4. **Project understanding:** inspect and correct what Hobbes currently believes about the work.

Each new task should reuse Agent Core primitives and be justified by dogfood evidence.

## Main risks

| Risk | Current response |
|---|---|
| Manuscript loss or stale overwrite | Block V0 until the integrity audit passes. |
| Text anchors drift after editing | Run a dedicated ProseMirror mapping spike after save integrity. |
| Agent sounds plausible but misunderstands the text | Require evidence, preserve uncertainty, and test wrong-answer cases. |
| Agent interaction becomes the product center | Keep entry anchored to manuscript context and close after a useful artifact is proposed. |
| Context cost grows with manuscript length | Start with local scope and read-only retrieval; add memory only from measured need. |
| Architecture grows faster than validated behavior | Add abstractions through real task profiles, beginning with Stuck?. |

## Open decisions before V0 implementation

- Which Provider and initial model should V0 use?
- Should V0 require a text selection, or also allow a cursor-only/chapter-level Stuck? request?
- What invocation information is visible to the author versus retained only for debugging?
- How should the app explain which manuscript content will be sent to the Provider?
- What exact output length feels concise during real writing?

## Update rules

- Update this file whenever a milestone changes state or scope.
- Record durable product or architecture choices in `decision-log.md` or an ADR, not only here.
- Add real interaction evidence to `validated-use-cases.md`.
- Keep completed work visible; do not rewrite history to make the plan appear linear.
- If a new feature does not support the current milestone gate, place it under a later candidate section.

## Progress log

- **2026-08-29:** Product principles, first validated interaction, technical selection, Agent Core direction, and the M0 walking skeleton were established.
- **2026-08-29:** A pre-V0 integrity audit was started before connecting a real model.
