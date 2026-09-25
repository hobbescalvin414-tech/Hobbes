# Provider and Reasoning Compatibility

- Status: Research history plus current onboarding guidance. Native candidate adapters are now implemented as recorded in `model-settings.md`; real-account acceptance remains separate.
- Last reviewed: 2026-09-24 (implementation amendment below)
- Scope: future Provider adapters for capable reasoning models with native tool calling

## Purpose

Hobbes should select models for reasoning quality and reliable tool use rather than limiting itself to traditional chat-only APIs.

The Runtime owns one canonical application protocol: every successful Task ends through its declared primary terminal action, plain text cannot complete a Task, tool calls are validated locally, and repair is bounded. Provider adapters translate that protocol onto each Provider's strongest suitable API without exposing private reasoning or weakening application authority.

Provider APIs differ along more dimensions than an OpenAI-compatible request shape suggests. In particular, a model may support tools while reasoning is enabled but reject forced tool selection, or it may require opaque reasoning state, signed thinking blocks, or thought signatures to be returned during later tool rounds. Treating every model as `Chat Completions + tool_choice` would either disable model capability or produce unreliable continuations.

## Current DeepSeek finding

DeepSeek V4 Pro enables Thinking by default.

Observed against the real API with synthetic content:

| `tool_choice` | Result in Thinking mode |
| --- | --- |
| omitted | 200; model may call a tool |
| `auto` | 200; model may call a tool |
| `none` | 200; no tool call |
| `required` | 400 |
| specific function | 400 |

The returned error for the last two cases states that Thinking mode does not support that `tool_choice`. The general Chat Completions reference still documents `required` and specific functions, so the model-specific behavior is stricter than the generic API documentation.

DeepSeek's Thinking documentation also says that when a later request carries `tools`, `reasoning_content` from previous turns should be passed back. Hobbes therefore retains reasoning only as private canonical continuation state and returns it through the DeepSeek adapter. It must not enter Renderer results, activity, durable Audit, or user-visible output.

The implemented compatibility profile keeps Thinking enabled, maps canonical `required` to Provider `auto`, and maps canonical specific selection to `auto` while exposing only the selected tool. Runtime prompt guidance, protocol repair, terminal-only preparation, and bounded attempts continue to enforce Hobbes semantics.

## Cross-provider findings

### OpenAI reasoning models

OpenAI's current function-calling API supports:

- `auto`;
- `required`;
- a forced specific function;
- restricted allowed-tool sets on supported APIs/models.

For reasoning models using the Responses API, OpenAI recommends returning reasoning items together with function calls and function-call outputs. Consecutive function calls should preserve all relevant output items since the last user message. Continuation may use `previous_response_id` or explicit prior output items. These reasoning items are opaque continuation objects rather than user-visible chain-of-thought.

Implication: a future OpenAI adapter should prefer the Responses API for capable reasoning models and represent Provider-managed or opaque reasoning items without flattening them into text.

### Anthropic Claude

Anthropic distinguishes manual extended thinking from newer adaptive thinking behavior.

- Manual extended thinking has tool-choice restrictions comparable to DeepSeek: forced `any`/specific-tool selection is not generally available in the same way as ordinary tool use, so `auto`/`none` compatibility must be evaluated per model and thinking mode.
- Adaptive thinking supports a different tool-use contract and should have a separate capability profile rather than inheriting legacy extended-thinking assumptions.
- Thinking blocks and their signatures must be returned unmodified in tool continuations. Applications must preserve block order and signatures rather than extracting or rewriting their text.

Implication: Claude should use a native Messages adapter with signed opaque blocks. It should not be routed through a generic OpenAI-compatible message converter.

### Google Gemini

Gemini function calling supports modes including automatic selection and forced function calling (`ANY`), with allowed function names available to constrain the callable set.

Thinking-capable Gemini models attach thought signatures to model parts. In manual function-calling flows these signatures must be preserved and returned in the correct part and order. SDK-managed chat may handle this automatically, but a canonical Runtime adapter cannot assume SDK session state.

Implication: a Gemini adapter needs ordered, opaque part preservation. A plain assistant-text/tool-call representation is insufficient unless it can retain the associated thought signature.

### Alibaba Cloud Qwen

Qwen's official Function Calling documentation explicitly states that deep-thinking mode supports only `auto` and `none`. Setting `required` or a specific-function object while thinking is enabled causes the request to fail. This is the same compatibility class observed for DeepSeek V4 Pro.

Qwen also exposes thinking-continuation behavior that varies by model/API and may include a `preserve_thinking` capability. It should be treated as an explicit continuation policy, not assumed from an OpenAI-compatible envelope.

Implication: Qwen thinking models can reuse the canonical `required/specific -> auto + Runtime enforcement` strategy, but only after model-specific tool and continuation probes.

### Volcano Engine / Doubao

The investigation did not find sufficiently stable public documentation to make a reliable statement about every Doubao reasoning model's interaction between thinking, forced tool choice, and multi-round continuation.

Implication: mark these capabilities unknown until verified against the exact model and API surface. Do not infer behavior merely because an endpoint accepts an OpenAI-compatible schema.

## Compatibility classes

The current evidence suggests at least four useful classes:

| Class | Examples | Forced tool choice while reasoning | Continuation state |
| --- | --- | --- | --- |
| Native forced tools | OpenAI reasoning models on supported APIs | Native `required` and specific/allowed tools | Responses reasoning items or Provider-managed response state |
| Auto-only reasoning tools | DeepSeek V4 Pro, Qwen thinking models | `auto`/`none`; canonical force requires Runtime enforcement | Provider reasoning field or model-specific continuation data |
| Signed reasoning blocks | Anthropic Claude thinking | Depends on manual/adaptive mode | Ordered thinking blocks with signatures |
| Signed model parts | Gemini thinking models | `ANY` and allowed function names on supported models | Ordered parts carrying thought signatures |

This classification is more durable than branching on Provider or model names inside the Runtime.

## Capability model needed for future adapters

Future capability negotiation should be able to express:

```text
API surface
  chat-completions | responses | messages | generate-content

reasoning mode
  disabled | manual | adaptive | provider-default

tool choice by reasoning mode
  none | auto | required | specific | allowed-set

must-call enforcement
  provider-native | runtime-repair | unsupported

continuation state
  none
  assistant reasoning_content
  opaque response items
  signed thinking blocks
  signed model parts
  provider-managed response/session identifier

continuation policy
  optional | recommended | required

streaming details
  partial arguments | parallel calls | usage timing | resumability
```

Other existing capabilities remain relevant: strict schema enforcement, mixed text/tool blocks, native tool-error representation, context window, output limits, prompt caching, and usage reporting.

Capabilities should describe the exact combination of model, reasoning mode, and API surface. A Provider-wide claim such as “supports required tool choice” is insufficient when enabling thinking changes that answer.

## Canonical Runtime rules

Provider differences must not weaken these rules:

1. Plain assistant text cannot complete a Task.
2. The primary terminal action is the only success path and must be called alone.
3. Terminal preparation exposes only the primary terminal action.
4. If the Provider cannot force a call, the adapter declares the fallback and the Runtime performs bounded repair.
5. A call advertised as specific through an `auto` fallback must expose only that specific tool.
6. Every complete tool call receives exactly one result with the same call ID.
7. Reasoning continuation is private protocol state, never product content.
8. Compaction must remove or preserve a Provider continuation unit atomically; it must not leave a signed or opaque fragment detached from its tool round.

## Adapter guidance

- Prefer a Provider's strongest stable reasoning API rather than forcing all models through Chat Completions.
- Keep Provider-native reasoning objects inside adapter-owned or explicitly opaque canonical blocks.
- Never convert hidden reasoning into visible assistant text.
- Never place raw reasoning, Provider bodies, tool arguments, or secrets in Renderer DTOs or durable Audit.
- Use exact model/API profiles or verified feature probes at the adapter boundary. Do not scatter model-name checks through the generic Runtime loop.
- Preserve `deepseek-chat` and other non-thinking behavior when adding a thinking-model profile.
- Treat a successful HTTP response as insufficient evidence. Verify multi-round tool use, continuation-state replay, terminal completion, cancellation, usage, and streaming behavior.

## Required onboarding probe

Before enabling a new model in Hobbes, run synthetic, non-project tests for:

1. omitted, `auto`, `none`, `required`, and specific/allowed-set tool choices;
2. thinking disabled, enabled, and adaptive modes where available;
3. a prose-only response followed by Runtime repair;
4. one tool call followed by its result and a second tool call;
5. primary-terminal-only completion;
6. continuation with and without the Provider reasoning object/signature;
7. parallel tool calls and stable call IDs;
8. malformed/truncated arguments;
9. SSE completion, usage, cancellation, retry, and error mapping;
10. confirmation that private reasoning does not reach Renderer, Audit, reports, or logs.

Record only status codes, timings, supported feature flags, tool names from an approved synthetic set, usage totals, and normalized errors. Do not retain API keys, raw reasoning, request bodies, response bodies, or project content.

## Recommended direction

The next Provider integration should not extend `OpenAICompatibleChatAdapter` merely because its JSON looks similar. Select the API surface that preserves the model's strongest reasoning and tool-use behavior, then implement a small native adapter against the same canonical Runtime.

Near-term priorities are:

1. keep the current DeepSeek V4 Pro profile small and evidence-based;
2. evolve `ProviderCapabilities` from a flat tool-choice set toward reasoning-mode/API-surface profiles only when adding the next Provider;
3. introduce a provider-private opaque continuation representation before integrating signed-block or Responses-style models;
4. retain Runtime-level terminal enforcement and bounded repair as the common application guarantee.

## Sources

- [DeepSeek Thinking Mode](https://api-docs.deepseek.com/guides/thinking_mode)
- [DeepSeek Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion)
- [OpenAI Function Calling](https://platform.openai.com/docs/guides/function-calling)
- [OpenAI Reasoning](https://platform.openai.com/docs/guides/reasoning)
- [Anthropic Thinking overview](https://platform.claude.com/docs/en/build-with-claude/thinking)
- [Anthropic tool and multi-turn thinking workflows](https://platform.claude.com/docs/en/build-with-claude/thinking-tool-workflows)
- [Gemini Thinking](https://ai.google.dev/gemini-api/docs/thinking)
- [Gemini Function Calling](https://ai.google.dev/gemini-api/docs/function-calling)
- [Alibaba Cloud Qwen Function Calling](https://www.alibabacloud.com/help/en/model-studio/qwen-function-calling)

## 2026-09-24 implementation amendment

The approved increment implements OpenAI Responses, Anthropic Messages, Qwen and Doubao Chat alongside DeepSeek. The earlier cross-provider findings above retain their research date; current exact candidate profiles, native fields and sources are in `model-settings.md`. In particular, DeepSeek's current Chat reference now explicitly documents the Thinking forced-tool restriction, and `deepseek-v4-flash` routes to the current Flash version. Capability metadata or a listed model never substitutes for the local synthetic probe. No new real-account probes were run during implementation.
