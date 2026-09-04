# Product

This document defines current product behavior and near-term boundaries. The protected long-term direction lives in `vision.md`; deferred vision must not be mistaken for current implementation scope or deleted during consolidation.

## Definition

Hobbes is a novel-writing environment with continuous understanding of the work and restrained access to the author's attention. It helps serious amateur writers keep writing and finish stories in their own words.

The manuscript and cursor remain the center of the product. AI is a companion to the writing process, not a chat destination and not a substitute author.

## User and promise

The first user reads widely, has personal literary taste, and wants to complete fiction but may lack experience connecting scenes, controlling disclosure and pacing, or returning to a long work after interruption. The founder is the first target user; the size of the broader audience remains a discovery question.

Hobbes does not promise a good novel. It promises to make sustained, personally authored creation more achievable. Finishing an imperfect novel counts as success.

Useful outcome signals include sustained manuscript edits, return after interruption, chapter completion, and a healthy ratio of writing time to AI interaction. Raw word count is not a north-star metric because it rewards verbosity and generated prose.

## Principles

1. The manuscript is the visual and semantic center.
2. AI memory may be continuous; AI interaction is episodic and permissioned.
3. AI first demonstrates specific understanding, then isolates one consequential choice.
4. Assistance becomes more specific only when requested: observation, gap, question, directions, then optional example prose.
5. The author owns decisions and words. AI may propose annotations or changes but never silently edits the manuscript.
6. Durable author intent matters more than a retained chat transcript.
7. AI understanding is revisable, source-aware, and subordinate to current author input and manuscript evidence. Maintaining Hobbes's internal Memory must not become routine work for the author.
8. Failure, offline state, or provider errors must not block writing or saving.
9. A successful interaction returns attention to the manuscript instead of prolonging conversation.

## Interaction model

### Writing

The manuscript dominates. Authors may keep a story as one continuous body or as ordered chapters; both forms use the same durable manuscript model. Project navigation, structure controls, word counts, display settings, annotations, and AI activity remain visually subordinate to writing.

In chapter projects, removing a chapter means moving it to a recoverable wastebasket. The chapter keeps its identity, manuscript, revision, title, and annotations, but leaves the active writing flow, full-manuscript statistics, and Agent context. A chapter project always retains at least one active chapter. The single full-manuscript body cannot be removed. Individual author annotations use the same recoverable removal language; permanent deletion is not exposed.

StoryInfo lets the author explicitly state the novel title and a free-form overall description. It is author-owned context, not AI memory, and may be left empty. Display preferences are device-level and never become manuscript or Agent context.

Hobbes does not run an open-ended visible conversation. Future proactive behavior, if validated, must remain low-attention and must never interrupt typing or saving.

### 和 Hobbes 交换一下意见

The author selects a passage and opens **卡住了？**:

1. The author describes the difficulty.
2. Hobbes names something specific the passage already accomplishes and asks one focusing question.
3. The author answers.
4. Hobbes produces a concise marginal-note draft that responds to the author's need and answer.
5. The author saves or discards it; saving creates an anchored `author-note` and never changes manuscript text.

The visible exchange is deliberately bounded. Hobbes speaks as a practical writing partner, uses concrete and direct language, and avoids abstract literary jargon. The first turn starts from an immutable snapshot containing the selection, bounded nearby manuscript, StoryInfo, annotations, and a base version of Project Memory available through scoped tools; if more manuscript context is necessary, it may make at most one size check, one additional manuscript-content read, and one relevant-annotation read before it must respond. Manuscript search is not available to this flow. The second turn reuses the same product snapshot, performs no additional manuscript exploration, and receives its own Memory workspace over the same base Memory snapshot.

Annotations, Hobbes, and Memory share one resizable right sidebar. Closing or switching its tabs does not cancel active model work or discard an unfinished draft. Paragraph-end bookmarks reopen the annotation tab at the relevant note.

### Project understanding

Interactive Hobbes Tasks may autonomously read and maintain project memory while pursuing their primary result. Memory is a readable working hypothesis, not an instruction file or canonical truth. The author can inspect or clear it; correction and forgetting happen through later Hobbes interactions rather than direct document editing controls.

The current inspection and clear controls are first-version diagnostic affordances, not a requirement that authors manage Memory item by item. Long term, Hobbes owns its Memory and should revise or remove lower-authority misunderstandings when author input, StoryInfo, annotations, or manuscript evidence contradict them.

Authority is:

```text
current explicit author statement
  > saved StoryInfo and author annotations
  > current manuscript evidence
  > older active project memory
  > AI inference
```

When an older Memory conflicts with a higher-authority source, Hobbes should correct or remove its own Memory. It should ask only when the author-owned workspace is itself ambiguous; it must not decide the author's truth or rewrite the manuscript.

### Quiet cruising

Each project defaults to cruising off. After the author explicitly enables quiet cruising and acknowledges its Provider, privacy, retention, and additional-cost boundary, the application may schedule bounded background Memory maintenance after a successful manuscript save and a stable pause. Quiet cruising reads only saved active manuscript content, StoryInfo, active author annotations, and relevant Project Memory. It never opens a panel, posts a notification, creates AI comments or reports, or changes author-owned content.

Starting Stuck preempts current cruising work and waits for its private workspace to be cleaned before the interactive snapshot is created. A fully committed Memory change set remains; an uncommitted workspace is discarded. Continuing to write and save does not cancel an already running cruise Invocation.

Long-running Invocations may compress older completed tool rounds when their model context approaches the configured Provider limit. This maintenance is invisible to the author, preserves the current author input and source identities, and treats the generated summary only as low-authority working continuity. When exact or current source detail matters, Hobbes must reread the author-owned source rather than treat the summary as manuscript fact.

### Later modes

Return briefs, focused review, optional generated prose, reader-understanding views, AI comments, and companion cruising remain product directions, not current capabilities. Sharp criticism is an explicit report lens. One project has one stable companion persona; reader, editor, teacher, and critic are lenses rather than separate personalities.

## Durable objects

- **Manuscript:** author-owned work.
- **StoryInfo:** author-owned novel title and overall description; explicit project context for the author and Agent.
- **Author annotation:** explicit passage-level intent or note anchored to the manuscript.
- **Project memory:** AI-owned, project-scoped, revisable working understanding.
- **Hobbes project understanding:** future AI-owned relationship, clue, reader-mind, and report artifacts organized from the author workspace; they are not author facts.
- **AI observation/comment:** a possible future AI-owned artifact whose lifecycle remains intentionally undecided; it is not an author annotation.

Labels classify artifacts but do not replace their content. AI-generated prose, if introduced, must be optional, attributable, versioned, disableable, and accepted explicitly.

Inspiration cards are not a required product primitive. Reopen that direction only through an explicit later product decision.

## Validated case: hidden ending

The author supplied a childhood-memory opening that introduced a companion, a rural setting, and nostalgia. The companion's death was intended to remain hidden until the final section.

The useful interaction did not rewrite the passage. It:

1. recognized the companion's courage, the narrator's attachment, and the sensory setting;
2. identified disclosure timing as the unresolved structural decision;
3. asked whether the opening should read as an elegy immediately or be reinterpreted at the ending;
4. captured the author's choice to delay the revelation in a candidate marginal note.

The resulting intent was:

> Reveal the companion's fate only in the final section. Until then, let departure and growing up serve as the visible explanation for the narrator's nostalgia, with death remaining the hidden cause. Do not lie to the reader; control only when information is disclosed.

This case established the core product loop:

```text
understand the manuscript
  -> recognize what works
  -> isolate one consequential choice
  -> align with the author
  -> save a useful author note
  -> quietly withdraw
```

Recognition must be precise and grounded, not a mandatory praise template. One good question can be more useful than several plot suggestions, and the best outcome is the author's return to writing.

## Open discovery questions

- Does the target user profile extend beyond the founder?
- Does a two-round exchange feel relieving or restrictive in real writing?
- What makes a question genuinely useful rather than merely plausible?
- How should data-sending scope and provider retention be communicated without adding friction?
- What evidence shows that Hobbes caused a return to writing?
