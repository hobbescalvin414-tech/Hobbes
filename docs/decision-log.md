# Decision Log

## Confirmed

- Project name: **Hobbes**.
- Initial mode: novel writing; diary mode is deferred.
- Initial audience: serious amateur authors who value personal authorship.
- Platform: desktop first.
- The manuscript remains the primary interface.
- Continuous AI memory does not imply continuous chat.
- Author annotations and inspiration cards are required primitives.
- AI may comment on selected text through a document-comment interaction.
- The **Stuck?** entry opens a short, bounded exchange.
- AI defaults to concise observation and questions, not specific plot or prose suggestions.
- Proactive advice may be signaled but must not interrupt flow.
- Sharp criticism is opt-in.
- One project uses one stable companion persona.
- Completing an imperfect manuscript counts as success.
- AI prose generation may exist but is off by default and requires provenance-aware versioning.
- Recognition before advice is valuable when it precisely identifies what the text already accomplishes.
- The core loop ends by saving author intent and returning attention to the manuscript.
- Chat transcripts are not the primary durable artifact; clarified intentions are.
- Hobbes uses a shared Agent Core. Individual tasks configure its prompt, tool allowlist, budgets, completion contract, and persistence policy.
- Short user-visible interaction does not imply a single model call: one Agent invocation may perform multiple model calls and read-only tool calls inside a bounded loop before returning one validated result.
- Direct manuscript writes remain outside the Agent's default authority; proposed annotations or text changes require user confirmation.
- Interactive and background AI tasks share the Agent Core, tools, evidence, privacy, budget, and provenance contracts, while using different trigger, scheduling, persistence, and presentation policies.
- Application Trigger Policies and a Job/Scheduler decide when background work may run; an Agent's internal model/tool loop does not schedule application work.
- Author annotations and AI-owned artifacts are separate domains. AI comments may become stale, hidden, or deleted; promotion creates a new author-owned annotation after explicit confirmation.
- Plot-clue, character-relationship, and reader-understanding views are projections of shared evidence-backed understanding rather than independent truth stores.
- Cruising modes are off, quiet, or companion. Background work is event-driven, delayed, coalesced, budgeted, and never allowed to interrupt writing or saving.
- V0 includes a minimal, project-scoped AI working memory because Stuck? needs project-level author intent. Memory remains a revisable hypothesis, not a fixed instruction file or author-maintained specification.
- Stuck? may automatically save memory derived from the author's explicit answer, with a low-attention notice and immediate undo. AI-only inference does not persist in V0.
- Project memory is separate from author annotations. The Agent may read memory and propose updates, while application services own durable commits.

## Deferred

- Diary mode.
- Cross-project user profile and personalized prompting style.
- Voice input.
- Mobile capture.
- A separate author-truth relationship graph.
- The exact implementation stack.
- Pricing and business model.
- Exact cruising idle thresholds, surfacing thresholds, retention rules, and monthly budget defaults.
- Automated memory extraction, consolidation, rebuild, embeddings, and cross-project memory.
