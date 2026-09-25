# Model settings and native providers

Implemented candidate, 2026-09-24. The user approved adding OpenAI, Qwen, Doubao and Anthropic while retaining DeepSeek. This record does not change `vision.md` or grant new Agent tools.

## Author experience

“模型与隐私” is available from the project entry page and the function sidebar. One device-wide model configuration serves all projects. The panel remains mounted when navigating the sidebar or changing projects, and does not replace or lock the manuscript editor. Closing a dirty panel or quitting asks to save, discard, or continue editing.

Choose a provider/model and enter an API key. A blank key preserves the key for the same provider and endpoint; switching the provider never forwards the old key. Saving persists a configuration but does not claim it works. Explicitly confirm the cost/data disclosure and click “检测并保存”; the UI runs the synthetic connection/tool test, and the main process persists that exact draft and its proof before returning a ready state. The explicit combined operation is one IPC request; a separate test-only request still returns only temporary proof. Model-list discovery is independent of testing and activation. The “检测并保存” button sits directly below the configuration fields, before the extended privacy explanation; it reports model response/tool checks and safe failure reasons, with cancellation available while running. The separate header “保存配置” action saves unverified drafts without claiming model readiness.

Unknown model IDs can be saved but cannot run project tasks. Model capabilities are maintained in code, not asserted by a user-entered JSON object. The Base URL field accepts official endpoints and explicitly trusted HTTPS relay services (public or corporate-network), including custom path prefixes and ports. The relay must implement the chosen adapter's native API: OpenAI Responses, Anthropic Messages, or the relevant Chat Completions dialect. Loopback/metadata services and `ep-…` deployment IDs with unknown backing models remain unsupported. Qwen and Doubao currently use the maintained list rather than an unverified discovery API. Discovery failure for other providers retains that list.

## Native adapters and model profiles

| Provider | Candidate model | API and continuation |
| --- | --- | --- |
| DeepSeek | `deepseek-v4-pro`, `deepseek-flash`; legacy aliases retained | Chat Completions; complete `reasoning_content` replay; Thinking uses auto with Runtime enforcement |
| OpenAI | `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-6-astra` | Responses, `store:false`, encrypted reasoning and complete ordered output items |
| Anthropic | `claude-sonnet-5` | Messages, adaptive thinking, ordered blocks and unmodified signatures |
| Qwen | `qwen3.7-plus` | Chat, thinking and `preserve_thinking`, complete reasoning replay |
| Doubao | `doubao-seed-2-1-pro-260915`, `doubao-seed-2-1-lite-260915` | Chat, thinking enabled, reasoning summary and encrypted continuation kept separately |

The provider catalog's `supported` flag means an adapter and maintained profile exist; it is not evidence of a successful real-account probe. Profiles have a version, context capacity, reasoning mode, output ceiling/source and default output allowance. Qwen's 8,192 output ceiling is an application budget, not a claim about its published maximum. The four new providers request 8,192 output tokens by default; existing DeepSeek V4 requests retain 64,000. All synthetic-probe stages are capped at 8,192 output tokens per request, with two ordinary tool turns, bounded terminal repair, and an overall five-minute deadline distinguished from user cancellation. A capability failure never truncates manuscript content to pretend it fits.

HTTP/SSE helpers may be shared, but the adapters own their native messages, errors, usage and continuation policies. Responses has native forced tool selection; the other new adapters conservatively expose `auto` plus declared Runtime fallback. Specific fallback narrows the tool set to the target. Complete invalid string arguments are passed to Runtime for same-call-ID validation errors; incomplete streams, invalid identities and malformed native protocol objects fail atomically. Chat tool order preserves the provider's indices. HTTP and SSE billing codes are normalized without logging raw bodies. No automatic cross-provider fallback exists.

## Persistence, keys and migration

The main process owns `userData/model-settings/settings.json`. It contains nonsecret configuration metadata, a safeStorage-encrypted key, revision, activation time and a content-free verification record. The directory is owner-only and the file is mode 0600 on POSIX; bounded reads reject symlinks/hardlinks and unexpected permissions. Writes serialize in the process, compare revisions, encrypt before publishing and use synced temporary files plus rename. A post-rename directory-sync failure is reported as uncertain durability rather than falsely claiming the visible write did not happen.

Electron's asynchronous safeStorage APIs use the OS key provider. Linux basic-text/unknown backends are refused. There is no plaintext fallback. Encryption initialization does not block the writing window. Windows protection is user-scoped DPAPI, not protection from every program running as that user. Actual OS key-store behavior still needs platform acceptance; automated tests inject a synthetic encryptor.

The renderer only receives configured state, a masked suffix, selected provider/model and safe statuses. A newly typed key temporarily passes through Renderer and IPC, but saved keys cannot be retrieved. Keys never enter localStorage, project SQLite, Journal, Audit or exports. The settings file and its ciphertext are outside project backups/exports; device transfer requires entering the key again.

Legacy migration reads only the explicit old `userData/config.json`, validates it, writes and rereads the encrypted replacement, establishes directory durability, then removes the old plaintext `apiKey`. It preserves other old fields without trusting `runtimeCapabilities`. A pending marker supports crash recovery and prevents an old key from reviving after deletion. It never creates a plaintext backup. Migrated models begin unverified; the author uses the new page to test and save them. Unrecognized or malformed legacy configuration is reported safely and does not affect project storage. Tests and implementation verification never run this migration against the author's real configuration.

## Invocation and cruising boundaries

`ModelRuntime.start` synchronously captures a provider before the Runtime microtask. The resulting Runtime stays bound to that provider through tool rounds, repair and compaction. Saving or deleting a key blocks or changes future invocations, while existing invocations retain their original binding; this is stated beside deletion. Stuck's second phase and report revisions are independent invocations and therefore use the new configuration. Project snapshots, grants and Memory workspaces retain their existing isolation.

Cruise admission checks current model readiness and disclosure confirmation after the saved configuration's activation time, not the probe's start time. Confirmation carries the exact displayed configuration revision and runs in the same serialized queue as configuration saving, so old-target consent cannot be accepted during encryption or publication. A settings change clears queued scheduling without cancelling an already running invocation. Reconfirming updates only the existing content-free confirmation timestamp, with no SQLite schema migration or model settings in project tables. Authentication/configuration failure cannot make the scheduler loop without its existing bounds.

Opaque continuation is private, ordered JSON attached only to live assistant history and validated by its owning adapter. Journal projection removes reasoning/opaque blocks; semantic compaction likewise excludes those blocks from ordinary summarization input while preserving full author/tool content and complete tool rounds. The existing opt-in-by-development-build DeepSeek diagnostic log remains separate; new providers and probes do not attach a reasoning log. Packaged builds never expose that diagnostic path.

## Probe and verification evidence

The probe has no project store, Memory service, project context contributor, persistent Journal, Audit or diagnostic sink. It verifies text streaming and usage, reads a random synthetic value, passes it into a second pure tool, and requires an independent terminal action returning the second tool's value. Cancellation before file publication and failure cannot create a durable verification. If publication wins a cancellation race, the application reports the committed ready state instead of falsely claiming it was not saved. Temporary proofs expire after ten minutes; saved verification expires after thirty days or a profile/configuration change. No paid revalidation runs automatically.

Automated validation covers all five adapter families through the real canonical Runtime with synthetic HTTP/SSE fixtures; continuation and signature replay, malformed arguments, call ordering, billing errors, cancellation, encrypted storage/migration, revision races, private-state exclusion and editor-side draft races are covered. An isolated Electron smoke used its own userData/database, disabled network, opened the settings page, created a synthetic project and saved/read its manuscript while no model was configured.

This is not real Provider acceptance. No account credentials or real manuscript were read, and no paid probes were run. Each chosen model must pass the in-app probe before project use. Actual account/region behavior, OS safeStorage access, real-model compaction, and Windows/Linux UI remain manual acceptance items. A successful short probe does not establish full-window quality, zero provider retention or universal model compatibility.

## Official references

- [DeepSeek models](https://api-docs.deepseek.com/quick_start/pricing), [Thinking](https://api-docs.deepseek.com/guides/thinking_mode), [Chat](https://api-docs.deepseek.com/api/create-chat-completion)
- [OpenAI function calling](https://developers.openai.com/api/docs/guides/function-calling), [data controls](https://developers.openai.com/api/docs/guides/your-data), [errors](https://developers.openai.com/api/docs/guides/error-codes)
- [Claude Sonnet 5](https://platform.claude.com/docs/en/models/sonnet-5/overview), [tools](https://platform.claude.com/docs/en/agents-and-tools/tool-use/implement-tool-use), [retention](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention)
- [Qwen Chat](https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions), [thinking](https://www.alibabacloud.com/help/en/model-studio/deep-thinking)
- [Doubao models](https://www.volcengine.com/docs/ark/model-list), [thinking and continuation](https://www.volcengine.com/docs/82379/1449737), [official streaming field definitions](https://raw.githubusercontent.com/volcengine/volcengine-python-sdk/master/volcenginesdkarkruntime/types/chat/chat_completion_chunk.py)
- [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)

## Relay Base URLs (2026-09-25)

The author explicitly requested relay support. Base URL is now a visible field alongside provider/model/key, with a trust confirmation identifying the relay as the recipient of credentials and request content. Provider selection chooses the wire protocol; it does not assert that the chosen relay implements that protocol. OpenAI relays that offer only Chat Completions do not pass the Responses probe. No silent protocol/provider fallback is introduced.

New relay targets require an explicit authentication mode and fresh capability test. Key-based targets require their own supplied key; credential-free custom gateways can explicitly use “无需 API key”. Saved trust applies only to that exact provider/normalized endpoint, survives reopening, and is not inherited by a changed endpoint. Migrated custom endpoints require confirmation. Model discovery, probes and project calls all use the same selected transport. Cruise disclosure shows the actual Base URL.

Relay transport validates HTTPS, rejects URL credentials/query/fragment and loopback/link-local/metadata IP targets, and resolves DNS at socket creation. The validated addresses are passed directly to the connection to avoid a second DNS resolution; answers containing blocked destinations are rejected. Private IPv4 and unique-local IPv6 are allowed for explicitly trusted corporate relays, matching the user’s local Codex configuration pattern. TLS verification stays enabled, sockets are not reused, redirects do not forward credentials, and cancellation propagates to the HTTPS request and response stream. Tests use synthetic DNS/HTTP fixtures, never a real relay credential.

The configuration UI now calls the provider selector “模型接口”, separating wire protocol from the destination Base URL, analogous to Codex `wire_api` and `base_url`. It does not import Codex credentials, arbitrary headers, shell credential helpers or configuration files. `gpt-6-astra` is a maintained Responses candidate based on its [official model page](https://developers.openai.com/api/docs/models/gpt-6-astra): 1,050,000 total context, 922,000 maximum input, 128,000 maximum output. Runtime conservatively reserves output within the separate input ceiling. The actual relay/model combination still requires the same user-triggered synthetic probe.

### Sol detection repair (2026-09-25)

`gpt-5.6-sol` is now a maintained Responses candidate, verified against its official model page (https://developers.openai.com/api/docs/models/gpt-5.6-sol): 1,050,000 context, 922,000 max input and 128,000 max output. Unknown model IDs are labelled “尚未适配” rather than “待验证”. Detection preflight failures now return explicit application-authored safe results for missing credentials, untrusted targets, stale configuration and unsupported model IDs, without exposing raw exceptions. The UI explains the separate synthetic-request consent beside the detection button.

### Credential-free Responses gateways (2026-09-25)

Local ModelHub gateway source and a credential-free request with no thread ID established a concrete compatibility requirement: it rejects missing `thread-id` with HTTP 400 before inference. Responses requests now supply the Invocation's generated identity as `thread-id`, stable through tool continuations. Semantic-compaction requests use a separate generated identity so they cannot overwrite the active transcript lane. No project text, title or filesystem path is used in these identifiers.

Custom endpoints can explicitly select API-key or no-key authentication. No-key mode omits Authorization/x-api-key entirely and does not require OS key-store access; it never silently follows a 401 fallback and is rejected for official endpoints. Authentication mode participates in verification identity and is persisted with device settings; switching modes requires revalidation. UI shows the mode and clears typed credentials when changing it. No real paid inference or user credentials were used to establish the missing-header failure.

### Visible save action (2026-09-25)

“保存配置” now stays in the sticky panel header beside “关闭”, including on narrow windows. Scrolling the long settings form never moves the save action out of view. Its existing validation and detection/activation semantics are unchanged.

### Cruise error feedback (2026-09-25)

Cruise configuration failures use their own transient notice, automatically dismissed after eight seconds and cleared when model configuration updates or the author retries. Successful configuration refresh and project lifecycle checks prevent late obsolete requests from restoring a dismissed warning. The notice has an explicit close control and maps known application errors to plain Chinese instead of showing Electron IPC wrappers. Manuscript/save errors remain persistent until manually dismissed.

### One-action model activation (2026-09-25)

The author reported that a saved configuration still could not cruise. Nonsecret metadata confirmed that the configuration was persisted but contained no verification proof. “检测并保存” now explicitly combines the existing test and save operations: only the same successful, uncancelled draft is saved, and failed/cancelled/edited drafts never auto-activate. The backend still requires real probe proof; no verification records are manufactured. “已保存，尚未验证，暂不能用于巡航” distinguishes a saved draft from a ready model. Saving an unchanged already-ready configuration preserves its activation time and existing cruise consent; changing model, endpoint, credentials or auth still invalidates readiness/consent.

## Consolidated activation acceptance (2026-09-25)

Three independent subagents reviewed the UI lifecycle, settings-to-cruise integration and Provider probe contract. Reproductions and fixes include:

- The visible combined action now uses one main-process test-and-publish operation. It returns `settings.status: ready` only after encrypted persistence. A bare probe success cannot produce a UI success for this action.
- Late cancellation affects only its own request/proof. The UI keeps a cancellation-in-progress state until the original operation settles, blocks overlapping saves/tests, reflects publication that already won the race, and preserves subsequently edited drafts.
- Unchanged ready saves retain activation time and reschedule eligible cruise timers rather than leaving cruise silently idle. Changed configurations still require fresh consent.
- Cruise scheduling checks cheap admission gates before storage and uses a content-free recovery existence query instead of deserializing full manuscripts on every save. Actual cruise snapshots are still captured when execution begins.
- The probe checks valid usage in every response and actually narrows its final request to the terminal-only tool surface after the two dependent tool rounds. The five-minute total deadline is reported as timeout rather than user cancellation.
- Chat adapters tolerate legal nullable tool-call fields while rejecting malformed non-null values; known input ceilings remain enforced.

Validation: 568 automated tests passed, 6 manual Provider tests skipped. TypeScript, lint, production build and diff checks passed. New integrated tests run the actual Renderer controller, preload, sender-validated IPC, main service and temporary encrypted file through activation, close/reopen and restart; separate integration tests check cruise admission/timers, cancellations, CAS conflicts and persistence failure. These are synthetic Provider tests, not new paid real-account acceptance. No existing project data or saved credentials were modified to manufacture readiness.
