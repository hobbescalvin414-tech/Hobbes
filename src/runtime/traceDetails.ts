import type { JsonValue, JsonObject } from "../shared/json";
import type { CanonicalMessage, CanonicalRequest } from "./types";

// Project only structural metadata. Raw provider payloads may contain manuscripts or private protocol state.
const identifiers = new Set("id role callId status stop completeness code finishReason measurementSource contributorId kind authority visibility evidenceId messageId source".split(" "));

function fields(input: unknown, names: string): JsonObject {
  const output: JsonObject = {};
  if (input && typeof input === "object") for (const name of names.split(" ")) {
    const value = (input as JsonObject)[name];
    if (typeof value === "number" && Number.isFinite(value) || name === "degraded" && typeof value === "boolean") output[name] = value;
    if (identifiers.has(name) && typeof value === "string" && /^[a-z0-9._:/-]{1,200}$/i.test(value) && !/bearer|sk-/i.test(value)) output[name] = value;
  }
  return output;
}

function messageInfo(message: CanonicalMessage): JsonObject {
  const info = fields(message,"id role callId status stop completeness");
  info.chars = message.content.reduce((n,block) => n + (block.type === "text" ? block.text.length :
    block.type === "json" ? JSON.stringify(block.value).length : 0),0);
  if (message.role === "assistant") info.calls = message.content.filter(b => b.type === "tool_call").map(call => ({
    ...fields(call,"callId completeness providerIndex"), ...fields(call.parseError,"code"),
    ...fields(call.parsedInput,"paragraph from to offset length limit revision"),
    inputChars: typeof call.rawInput === "string" ? call.rawInput.length : JSON.stringify(call.rawInput)?.length ?? 0
  }));
  if (message.role === "tool") info.outputs = message.content.filter(b => b.type === "json").map(block => ({
    ...fields(block.value,"paragraph offset next total count revision degraded"),
    ...fields((block.value as JsonObject | null)?.error,"code"),
    items: Array.isArray(block.value) ? block.value.length : null
  }));
  return info;
}

export function traceDetails(type: string, payload: JsonValue, validation?: {paths:string[];reason:string}): JsonValue {
  const value = payload as JsonObject;
  if (type === "provider/requested") {
    const request = payload as unknown as CanonicalRequest;
    return { tools: request.tools.map(tool => tool.name), terminal: request.primaryTerminal.name,
      maxOutputTokens: request.maxOutputTokens, messageCount: request.messages.length,
      messages: request.messages.slice(-160).map(messageInfo), omitted: Math.max(0,request.messages.length-160) };
  }
  if (type === "assistant/completed" || type === "tool/completed" || type === "tool/rejected") {
    const info = messageInfo(payload as unknown as CanonicalMessage);
    if (validation) info.validation = validation;
    return info;
  }
  const result = fields(value, "callId firstAnswerMs turn messageCount maxOutputTokens finishReason currentTokens peakTokens reducedTokens compactions measurementSource beforeTokens afterTokens");
  if (type === "context/added" || type === "evidence/issued") {
    Object.assign(result, fields(value,"contributorId kind authority visibility evidenceId messageId"));
    result.source = fields(value.source,"kind id");
    const versions = value.sourceVersions ?? value.revisions;
    if (Array.isArray(versions)) {
      result.versionCount = versions.length;
      result.versions = versions.slice(0,120).map(item => fields(item,"source id revision"));
    }
  }
  return result;
}
