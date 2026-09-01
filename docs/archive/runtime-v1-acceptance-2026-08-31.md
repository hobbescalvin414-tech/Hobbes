# Runtime V1 Acceptance Record

> Archived dated acceptance record. It describes evidence available on 2026-08-31, not the complete current product state. See `../status.md` for current verification and pending acceptance.

- Date: 2026-08-31
- Branch: `feat/runtime-v1`
- Status: automated and synthetic acceptance passed; author-run *The Lake* acceptance deferred
- Content policy: this record contains no manuscript text, prompts, request/response bodies, Journal payloads, or API keys

## Automated verification

- Canonical protocol, context readers, recovery, persistence, Stuck integration, Activity, IPC, and migration suites pass.
- SQLite upgrade coverage includes schema versions 1, 3, and 5 through the additive Runtime V6 migration.
- Production build, TypeScript checking, lint, and diff checks pass.

## Real DeepSeek synthetic verification

The local user-only model configuration was used without copying its key into the repository, Renderer, Journal, Audit, test output, or this record.

- Native streamed tool call followed by the task-specific terminal action: pass.
- Production-shaped two-invocation Stuck flow on synthetic literary text: pass.
- Explicit tool error returned with the original call ID, followed by model recovery and terminal completion: pass.
- Intermediate streamed text remained non-terminal and the Runtime continued to the terminal action: pass.
- Cancellation interrupted the streamed invocation without a terminal result: pass.
- Deliberate output truncation retried and ended as a typed Provider failure without canonicalizing the partial attempt: pass.
- The revised synthetic marginal-note flow saved an anchored `author-note`, created no Project Memory update, and did not alter manuscript content: pass.

## Local data and privacy checks

- First Provider request includes focus and nearby context through declared contributors.
- Execution Journal reconstructs Provider-visible requests while retained.
- Large results use local ContentRefs with hashes and explicit retrieval guidance.
- Audit remains content-free; evidence records contain Runtime-issued IDs, hashes, source versions, authority, and local ContentRefs.
- Activity IPC exposes only projected product status and never raw arguments, model text, reasoning, or Provider events.
- Reverting C7 in a disposable worktree restored the legacy `AgentCore`/`StuckService` production composition; targeted tests, typecheck, and production build passed.
- A detached pre-Runtime `a2fdcbf` worktree opened a temporary database after the additive V6 migration and preserved the existing project/document records.

## Pending author acceptance

The author must run the complete two-phase Stuck flow on *The Lake* and confirm:

- delayed disclosure of Xuan's death is preserved;
- water, bicycle-bell, time, muddy-water, and cleanliness motifs are treated as connected project context;
- the first phase gives one grounded recognition and one consequential question;
- the second phase reflects the author's answer and returns one concise marginal note;
- saving creates only an anchored `author-note` and leaves manuscript content and project memory unchanged;
- another chapter can be read repeatedly when useful;
- the low-attention activity presentation feels appropriate.

The author explicitly deferred this product acceptance and authorized legacy `AgentCore` deletion and local integration before that acceptance. The later writing-experience increment addressed the separate editor and frontend work that originally blocked the test, but this checklist itself remained open at the time. Current status is tracked in `../status.md`.
