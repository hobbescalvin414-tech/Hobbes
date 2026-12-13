import type { JsonObject } from "../../shared/json";
import type { ProviderCallContext } from "../types";

export class ModelFailure extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export function object(value: unknown): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail();
  return value as JsonObject;
}

export function fail(message = "模型返回了不完整或无法识别的响应。"): never {
  throw new ModelFailure("provider-contract", message);
}

export function active(signal: AbortSignal): void {
  if (signal.aborted) throw new ModelFailure("cancelled", "模型请求已取消。");
}

const billingCodes = new Set([
  "credit_balance_exhausted", "organization_spend_limit_exceeded", "project_spend_limit_exceeded",
  "organization_usage_limit_exceeded", "insufficient_quota"
]);

function billingCode(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const error = typeof record.error === "object" && record.error !== null && !Array.isArray(record.error)
    ? record.error as Record<string, unknown> : record;
  return [error.code, error.type].some((code) => typeof code === "string" && billingCodes.has(code));
}

export function providerError(value: unknown): ModelFailure {
  return billingCode(value) ? httpFailure(402) : new ModelFailure("provider", "模型服务在生成中返回错误。");
}

function httpFailure(status: number, billed = false): ModelFailure {
  if (status === 401 || status === 403) return new ModelFailure("authentication", "模型服务拒绝了凭据或访问权限。");
  if (status === 402 || billed) return new ModelFailure("billing", "模型账户余额不足或需要处理账单。");
  if (status === 429) return new ModelFailure("rate-limit", "模型服务额度或速率已达上限。");
  if (status === 408 || status >= 500) return new ModelFailure("provider", "模型服务暂时不可用。");
  return new ModelFailure("provider", "模型服务拒绝了请求，请检查模型和连接配置。");
}

// Never retain headers, raw failures, keys or provider error messages in diagnostics.
export function safeFailure(cause: unknown): ModelFailure {
  return cause instanceof ModelFailure ? cause : new ModelFailure("provider-network", "无法连接模型服务或连接已中断。");
}

/** Bounded, content-free-progress SSE transport. A consumer commits only after this resolves. */
export async function readSse(
  url: string,
  headers: Record<string, string>,
  body: JsonObject,
  context: ProviderCallContext,
  fetcher: typeof fetch,
  consume: (value: JsonObject | "[DONE]") => void
): Promise<void> {
  active(context.signal);
  const control = new AbortController();
  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout>;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const abort = (): void => { control.abort(new ModelFailure("cancelled", "模型请求已取消。")); };
  const resetTimer = (code: string): void => {
    clearTimeout(timer);
    timer = setTimeout(() => control.abort(new ModelFailure(code, "模型服务响应超时。")), 60_000);
  };
  const report = (phase: "waiting" | "reasoning" | "responding", chunks = 0, frames = 0): void => {
    try { context.onProgress?.({ phase, elapsedMs: Date.now() - startedAt, chunks, frames }); }
    catch { /* Best-effort progress cannot interrupt a request. */ }
  };
  // Abort also rejects a pending reader even if the stream implementation ignores fetch's signal.
  const controlled = async <T>(operation: Promise<T>): Promise<T> => {
    if (control.signal.aborted) throw control.signal.reason;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([operation, new Promise<never>((_, reject) => {
        onAbort = () => reject(control.signal.reason);
        control.signal.addEventListener("abort", onAbort, { once: true });
        if (control.signal.aborted) onAbort();
      })]);
    } finally {
      if (onAbort) control.signal.removeEventListener("abort", onAbort);
    }
  };
  context.signal.addEventListener("abort", abort, { once: true });
  resetTimer("response-start");
  report("waiting");
  try {
    const response = await controlled(fetcher(url, {
      method: "POST", headers: { ...headers, "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify(body), signal: control.signal, redirect: "error"
    }));
    if (!response.ok) {
      let billed = false;
      // Only these statuses need disambiguation. Read at most 16 KiB into a local
      // buffer, extract a known code, and discard everything else (including messages).
      if (response.body && (response.status === 400 || response.status === 429)) {
        reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        let complete = false;
        clearTimeout(timer!);
        timer = setTimeout(() => control.abort(new ModelFailure("response-start", "模型服务响应超时。")), 2_000);
        try {
          for (;;) {
            const part = await controlled(reader.read());
            if (part.done) { complete = true; break; }
            size += part.value.byteLength;
            if (size > 16 * 1024) break;
            chunks.push(part.value);
          }
          if (complete) {
            try { billed = billingCode(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
            catch { /* An invalid error body never becomes a diagnostic. */ }
          }
        } catch {
          active(context.signal);
          // A slow or interrupted error body still has a known HTTP status.
        }
      } else void response.body?.cancel().catch(() => undefined);
      throw httpFailure(response.status, billed);
    }
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) fail();
    reader = response.body.getReader();
    resetTimer("stream-idle");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let buffer = "";
    let bytes = 0;
    let chunks = 0;
    let frames = 0;
    let lastReport = 0;
    let phase: "waiting" | "reasoning" | "responding" = "waiting";
    const frame = (text: string): void => {
      const data = text.split("\n").filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, "")).join("\n");
      if (!data) return;
      if (++frames > 100_000) fail("模型响应事件数量超出限制。");
      if (data === "[DONE]") consume(data);
      else {
        let value: unknown;
        try { value = JSON.parse(data); } catch { fail(); }
        const item = object(value);
        consume(item);
        const type = typeof item.type === "string" ? item.type : "";
        let delta: JsonObject | undefined;
        if (item.delta && typeof item.delta === "object" && !Array.isArray(item.delta)) delta = item.delta;
        if (Array.isArray(item.choices) && item.choices[0]) {
          const choice = object(item.choices[0]);
          if (choice.delta && typeof choice.delta === "object" && !Array.isArray(choice.delta)) delta = choice.delta;
        }
        if (type.includes("reasoning") || delta?.type === "thinking_delta" || delta?.reasoning_content) phase = "reasoning";
        if (type.includes("output_text") || type.includes("function_call_arguments") || delta?.type === "text_delta" || delta?.type === "input_json_delta" || delta?.content || delta?.tool_calls) phase = "responding";
      }
    };
    for (;;) {
      const part = await controlled(reader.read());
      active(context.signal);
      if (part.done) break;
      resetTimer("stream-idle");
      bytes += part.value.byteLength;
      if (bytes > 32 * 1024 * 1024) fail("模型响应大小超出限制。");
      buffer += decoder.decode(part.value, { stream: true });
      buffer = buffer.replace(/\r\n/g, "\n");
      let end: number;
      const previousPhase: string = phase;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        frame(buffer.slice(0, end));
        buffer = buffer.slice(end + 2);
      }
      chunks++;
      if (phase !== previousPhase || Date.now() - lastReport >= 1_000) { report(phase, chunks, frames); lastReport = Date.now(); }
    }
    buffer += decoder.decode();
    // A partial final SSE frame is not a complete event.
    if (buffer.trim()) fail();
  } finally {
    clearTimeout(timer!);
    context.signal.removeEventListener("abort", abort);
    if (reader) {
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
}
