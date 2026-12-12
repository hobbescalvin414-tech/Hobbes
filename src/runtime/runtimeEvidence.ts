import { createHash } from "node:crypto";
import type { JsonValue } from "../shared/json";
import type { ContentReferenceStore, RuntimeAuditEvent } from "./persistence";
import type { CanonicalMessage, EvidenceRecord, RuntimeComponents, SourceVersion, ToolResultMessage } from "./types";

type AppendEvent = (type: string, payload: JsonValue, auditExtras?: Partial<RuntimeAuditEvent>) => Promise<void>;

// Each invocation tracks its own model-visible history, including rewrites during compaction.
export class InvocationEvidence {
  readonly records: EvidenceRecord[] = [];
  private readonly seen = new Set<string>();
  private readonly byMessage = new Map<string, string[]>();

  constructor(
    private readonly invocationId: string,
    private readonly ids: { next(): string },
    private readonly tools: RuntimeComponents["tools"],
    private readonly contentStore: ContentReferenceStore,
    private readonly append: AppendEvent
  ) {}

  idsFor(message: CanonicalMessage): readonly string[] {
    return this.byMessage.get(message.id) ?? [];
  }

  async record(messages: readonly CanonicalMessage[]): Promise<void> {
    for (const message of messages) {
      const descriptor = this.describe(message);
      if (!descriptor) continue;
      const serialized = JSON.stringify(message.content);
      const contentHash = createHash("sha256").update(serialized).digest("hex");
      const key = message.id + ":" + contentHash;
      if (this.seen.has(key)) continue;
      const { kind, revisions, authority } = descriptor;
      const contentRef = await this.contentStore.writeContent(this.invocationId, serialized, {
        mediaType: "application/json",
        storageClass: "ephemeral"
      });
      const evidence: EvidenceRecord = {
        id: this.ids.next(),
        invocationId: this.invocationId,
        source: { kind, id: revisions[0]?.id ?? kind },
        revisions,
        authority,
        visibility: "model-visible",
        contentRef,
        contentHash
      };
      await this.append("evidence/issued", {
        evidenceId: evidence.id,
        source: evidence.source,
        revisions: [...revisions],
        authority,
        visibility: evidence.visibility,
        contentRef,
        contentHash
      }, {
        contentHash,
        byteLength: contentRef.byteLength,
        tokenLength: Math.ceil([...serialized].length / 3),
        sourceRevision: revisions[0]?.revision
      });
      this.seen.add(key);
      this.records.push(evidence);
      const ids = this.byMessage.get(message.id) ?? [];
      ids.push(evidence.id);
      this.byMessage.set(message.id, ids);
    }
  }

  private describe(message: CanonicalMessage): {
    kind: string;
    revisions: readonly SourceVersion[];
    authority: EvidenceRecord["authority"];
  } | undefined {
    if (message.role === "tool" && message.status === "ok") {
      const revisions = this.sourceVersionsFromToolMessage(message);
      return { kind: `tool:${message.toolName}`, revisions, authority: this.toolResultAuthority(message) };
    }
    if (message.role === "context-summary") {
      return { kind: "runtime-context-summary", revisions: [], authority: "ai-inference" };
    }
    if (message.role !== "user") return undefined;
    for (const block of message.content) {
      try {
        const value = JSON.parse(block.text) as Record<string, unknown>;
        if (typeof value.contextKind !== "string" || typeof value.authority !== "string") continue;
        const revisions = Array.isArray(value.sourceVersions) ? value.sourceVersions.filter(isSourceVersion) : [];
        return {
          kind: value.contextKind,
          revisions,
          authority: value.authority as EvidenceRecord["authority"]
        };
      } catch {
        continue;
      }
    }
    return undefined;
  }

  toolResultAuthority(message: ToolResultMessage): EvidenceRecord["authority"] {
    const tool = this.tools.find((candidate) => candidate.name === message.toolName);
    const output = message.content.find((block) => block.type === "json")?.value;
    return tool?.evidenceAuthority && output !== undefined
      ? tool.evidenceAuthority(output)
      : "ai-inference";
  }

  private sourceVersionsFromToolMessage(message: ToolResultMessage): SourceVersion[] {
    for (const block of message.content) {
      if (block.type !== "json") continue;
      const value = block.value;
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      if (Array.isArray(value.sourceVersions)) return addToolVersions(value);
    }
    return [];
  }
}

function isSourceVersion(value: unknown): value is SourceVersion {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<SourceVersion>;
  return typeof candidate.source === "string" && typeof candidate.id === "string" && Number.isInteger(candidate.revision);
}

export function addToolVersions(output: unknown, versions: SourceVersion[] = []): SourceVersion[] {
  if (!output || typeof output !== "object" || !("sourceVersions" in output) || !Array.isArray(output.sourceVersions)) return versions;
  addVersions(versions, output.sourceVersions.filter(isSourceVersion));
  return versions;
}

export function addVersions(destination: SourceVersion[], versions: readonly SourceVersion[]): void {
  for (const version of versions) {
    if (!destination.some((item) => item.source === version.source && item.id === version.id && item.revision === version.revision)) {
      destination.push(version);
    }
  }
}
