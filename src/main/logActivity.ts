import type { DeveloperLog } from "./developerLog";
import type { JsonObject } from "../shared/json";
import type { WritingBatch } from "../shared/writing";

function object(value: unknown): Record<string,unknown> {
  return value && typeof value === "object" ? value as Record<string,unknown> : {};
}

function identifier(value:unknown) {
  return typeof value === "string" && /^[\w./:-]{1,200}$/.test(value) && !/sk-|bearer/i.test(value) ? value : undefined;
}

const names: Record<string,string> = {
  "document:record-writing":"创作记录", "document:save":"正文保存", "project:open":"打开项目",
  "project:create":"创建项目", "review:start":"审阅", "character:start":"人物报告", "stuck:start":"卡文求助",
  "author-profile:change":"作者画像", "story:run":"故事任务", "memory:clear":"清除记忆",
  "library:request":"文学库", "manuscript:export":"导出稿件"
};

export function logActivity(log:DeveloperLog, current:string|null, channel:string, value:unknown,
  result:unknown, failed:boolean, durationMs:number) {
  const data = object(value);
  const input = channel === "library:request" ? object(data.input) : data;
  const output = object(result);
  const document = object(output.document);
  const projectId = identifier(document.projectId) ?? identifier(object(output.project).id) ??
    identifier(output.projectId) ?? identifier(data.projectId) ?? current;
  if (!projectId || (channel === "project:create" && failed)) return;
  const detail: JsonObject = { durationMs };
  const action = identifier(input.action);
  const status = identifier(output.status);
  if (status) detail.status = status;
  for (const field of ["id","documentId","sessionId","batchId","scope","mode","action","version","section","taskId","reportId"]) {
    const id = identifier(input[field]);
    if (id) detail[field] = id;
  }
  for (const field of ["revision","expectedRevision","paragraph","length","offset","enabled","semantic","gap","seal","end","intervalMinutes"]) {
    const x = input[field];
    if (typeof x === "boolean" || typeof x === "number" && Number.isFinite(x)) detail[field] = x;
  }
  if (typeof document.revision === "number") detail.savedRevision = document.revision;
  for (const field of ["documents","passages","documentIds","hits","books"]) {
    const array = input[field] ?? output[field];
    if (Array.isArray(array)) detail[field] = array.length;
  }
  if (Array.isArray(result)) detail.items = result.length;
  if (typeof result === "boolean") detail.accepted = result;
  if (typeof input.content === "string") detail.contentChars = input.content.length;
  if (typeof object(input.revision).feedback === "string") detail.feedbackChars = String(object(input.revision).feedback).length;
  if (channel === "document:record-writing" && !failed) {
    const { edits } = value as WritingBatch;
    detail.edits = edits.length;
    detail.inserted = edits.reduce((n,e)=>n+e.after.length,0);
    detail.deleted = edits.reduce((n,e)=>n+e.before.length,0);
    detail.sources = [...new Set(edits.map(e=>e.source))];
    detail.elapsedMs = edits.length ? edits.at(-1)!.at-edits[0].at : 0;
  }
  if (failed) {
    detail.error = identifier(output.name) ?? "Error";
    detail.code = identifier(output.code) ?? null;
    if (Array.isArray(output.issues)) detail.validation = output.issues.slice(0,20).map(item=>identifier(object(item).code) ?? "invalid");
  }
  const level = failed || status==="failed" ? "error" : result===false || output.degraded ||
    (status && ["conflict","cancelled","deferred","rejected","recovery"].includes(status)) ? "warning" : "info";
  const summary = [names[channel] ?? channel, action, failed?"失败":status, durationMs+" ms"].filter(Boolean).join(" · ");
  log.activity(projectId,channel,summary,detail,level,"activity",identifier(data.requestId));
}
