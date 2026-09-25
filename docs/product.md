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

The visible exchange is deliberately bounded. Hobbes speaks as a practical writing partner, uses concrete and direct language, and avoids abstract literary jargon. The first turn starts from an immutable snapshot containing the selection, bounded nearby manuscript, StoryInfo, annotations, and a base version of Project Memory available through scoped tools; it may freely use relevant manuscript and annotation reads to understand the work, without a one-read restriction. Manuscript search is not available to this flow. The second turn reuses the same product snapshot, performs no additional manuscript exploration, and receives its own Memory workspace over the same base Memory snapshot.

A single writing-header button opens a resizable function sidebar containing annotations, Hobbes interactions, Memory, export, StoryInfo, wastebasket, cruising, and display settings. Its “保存并退出” action flushes manuscript and chapter titles, retries generated reports awaiting persistence, stops active AI work, and quits the application. Save failure keeps the window open; dirty StoryInfo retains its explicit save/discard choice. Closing the sidebar or switching its views does not cancel active model work or discard an unfinished draft. Paragraph-end bookmarks reopen the annotation view at the relevant note. Each nonempty natural paragraph displays a small paper-yellow number at its upper-left edge, numbered independently per chapter and consistent with the Agent reading tools. These numbers are editor decorations and never become manuscript text or exported content.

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

### Hobbes’s visible state

The upper-left portrait uses four author-supplied drawings: reading, thinking, writing/organizing, and sleeping. Its image and caption reflect real interactive or cruising activity; no animation loop or additional AI persona is introduced. Interactive work takes priority, including when cruising is disabled.

### Quiet cruising

Each project defaults to cruising off. After the author explicitly enables quiet cruising and acknowledges its Provider, privacy, retention, and additional-cost boundary, the application may schedule bounded background Memory maintenance after a successful manuscript save and a stable pause. Quiet cruising reads only saved active manuscript content, StoryInfo, active author annotations, and relevant Project Memory. It never opens a panel, posts a notification, creates AI comments or reports, or changes author-owned content.

Starting Stuck preempts current cruising work and waits for its private workspace to be cleaned before the interactive snapshot is created. A fully committed Memory change set remains; an uncommitted workspace is discarded. Continuing to write and save does not cancel an already running cruise Invocation.

Long-running Invocations may compress older completed tool rounds when their model context approaches the configured Provider limit. This maintenance is invisible to the author, preserves the current author input, complete newly read content, and source identities, and treats the generated summary only as low-authority working continuity. When exact or current source detail matters, Hobbes must reread the author-owned source rather than treat the summary as manuscript fact.

### Sharp review

Sharp review is an explicit interaction with the same Hobbes, reached through the function sidebar. The author chooses the full manuscript, current chapter, or selected chapters, and may add a focus. Hobbes freely reads the immutable saved project snapshot and returns a coherent critique centered on the most consequential issue. The prompt offers an example structure, not required sections. There are no scores, defect rankings, automatic manuscript edits, or programmatic reading-coverage gates.

The review can read relevant Memory but cannot write it. Hobbes provides a short title and a freely structured critique. Successful reports are saved automatically in project history and displayed as collapsible titled entries. Ending the interaction only collapses the current result; it does not delete a report. Reports remain available after project switches and restart, and show their source time and subsequent source changes. After a report, the author can enter feedback and choose “按意见修订报告”. Hobbes receives the full previous report and new author feedback, keeps the original review scope, and may reread the latest saved manuscript before returning a complete revised title and report. It can revise parts or rewrite freely. The revised report becomes the current result and is saved as another history entry while the old report remains available. Historical reports can also be selected for revision. Failure or cancellation retains the previous report and feedback. Ending the interaction returns to the independent new-review form. A report is AI-owned understanding, below current author input, StoryInfo, author annotations, and manuscript evidence; it never becomes an author annotation automatically. Save failures retain the generated result with an explicit retry action while writing remains available. Starting review preempts cruising; completion, failure, or cancellation releases interactive admission. Cruising never starts review automatically.

### Manuscript export

The function sidebar exports DOCX, Markdown, or UTF-8 text for all active manuscript content, the current chapter, or selected chapters in manuscript order. Default output includes manuscript and chapter titles; the novel title, saved story description, and active annotations as an appendix are explicit options. Wastebasket, Recovery, Memory, and review interactions are excluded. Saving buffers and chapter titles flush before capture; unresolved source Recovery prevents export. Export reads canonical content, writes a separate user-selected file, and never mutates the project. PDF, export history, user backup and restore remain deferred.

### Later modes

Return briefs, durable expert reports, optional generated prose, reader-understanding views, AI comments, and companion cruising remain product directions, not current capabilities. Sharp criticism is an explicit report lens. One project has one stable companion persona; reader, editor, teacher, and critic are lenses rather than separate personalities.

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

### 2026-09-13 界面名称与选择控件

功能入口使用“评稿”，说明为“听Hobbes谈谈作品面对的问题”；安静巡航的界面开关称为“唤醒 Hobbes”，显示选项称为“阅读与排版”。这些是界面命名调整，评稿与后台阅读的权限、任务和持久化行为不变。唤醒使用页内开关；评稿范围、导出格式/范围与排版选项使用统一的页内选择控件，支持键盘选择、Esc 和点击外部关闭，不调用系统原生下拉列表。

### Long reads and current Memory

Full manuscript and chapter reads can be large and remain complete when delivered to Hobbes. It may choose chapter or natural-paragraph batches; the Runtime compresses old reading history when needed and never substitutes a prefix for newly requested prose. A result that cannot fit the model window fails explicitly. Memory produced by cruising becomes visible without reopening the project; opening its panel also refreshes it without disturbing unsaved writing.

### Device model settings (2026-09-24)

“模型与隐私” opens an independent panel from either the project entry page or function sidebar. One model configuration serves the device, with official Provider/model selection, a write-only saved key, optional official regional address, model discovery, synthetic capability testing and explicit save. A successful test is applied only by saving the same configuration. Changing configuration does not interrupt running model work or manuscript editing; future calls use the new configuration. Unknown/unverified models do not receive project content. Cruising requires a fresh disclosure confirmation after model activation. Key deletion stops new model tasks while existing invocations retain their frozen configuration, as stated in the panel. Dirty panel close and application exit require an explicit save/discard choice. See `model-settings.md`.

### Relay configuration (2026-09-25)

The author approved custom HTTPS relay Base URLs. The configuration page shows Base URL directly and asks the author to trust a new destination before sending credentials or model requests. The selected Provider determines the API dialect; the relay must pass the same capability check. Changing destinations requires a new key and verification, and the actual endpoint appears in cruise disclosure. Existing official endpoints and manuscript operations retain their behavior.

### Model activation clarity (2026-09-25)

The configuration page offers “检测并保存” as one explicit action. It sends the disclosed synthetic probe, then saves and enables only the exact draft that passed. The independent “保存配置” action remains available for unverified drafts and clearly labels that they cannot cruise yet. Failed or cancelled detection and subsequently edited drafts do not auto-save. Re-saving the same ready configuration does not revoke prior cruise consent.
