import type { Annotation, TextAnchor } from "../domain/annotation";
import type { Document, DocumentContent, DocumentRecovery } from "../domain/document";
import type { InvocationRecord } from "../domain/invocation";
import type { LegacyProjectMemoryItem } from "../domain/legacyMemory";
import type { ManuscriptMode, Project } from "../domain/project";
import type { StoryInfo } from "../domain/storyInfo";

export type ProjectRow = {
  id: string;
  title: string;
  manuscript_mode: ManuscriptMode;
  structure_revision: number;
  created_at: string;
  updated_at: string;
};

export type StoryInfoRow = {
  project_id: string;
  title: string;
  description: string;
  revision: number;
  updated_at: string;
};

export type DocumentRow = {
  id: string;
  project_id: string;
  kind: "chapter";
  title: string;
  order_index: number;
  content_json: string;
  revision: number;
  updated_at: string;
  status: "active" | "trashed";
  deleted_at: string | null;
};

export type DocumentRecoveryRow = {
  document_id: string;
  base_revision: number;
  content_json: string;
  updated_at: string;
};

export type AnnotationRow = {
  id: string;
  project_id: string;
  document_id: string;
  kind: Annotation["kind"];
  text: string;
  anchor_json: string;
  created_at: string;
  status: "active" | "trashed";
  deleted_at: string | null;
};

export type MemoryRow = {
  id: string;
  project_id: string;
  topic_key: string;
  kind: LegacyProjectMemoryItem["kind"];
  statement: string;
  certainty: LegacyProjectMemoryItem["certainty"];
  source: LegacyProjectMemoryItem["source"];
  source_quote: string | null;
  source_session_id: string | null;
  source_document_id: string | null;
  source_revision: number | null;
  status: LegacyProjectMemoryItem["status"];
  supersedes_id: string | null;
  superseded_by: string | null;
  last_confirmed_at: string | null;
  generation: number;
  created_at: string;
  updated_at: string;
};

export type InvocationRow = {
  id: string;
  project_id: string;
  task_id: string;
  task_version: number;
  prompt_version: string;
  schema_version: string;
  provider: string;
  model: string;
  loop_calls: number;
  provider_requests: number;
  tool_names_json: string;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  input_revision: number | null;
  status: InvocationRecord["status"];
  error_kind: InvocationRecord["errorKind"] | null;
  error_message: string | null;
  trace_json: string;
  started_at: string;
  finished_at: string;
};

export function documentContentFromRow(row: Pick<DocumentRow, "content_json">): DocumentContent {
  return JSON.parse(row.content_json) as DocumentContent;
}

export function projectFromRow(row: ProjectRow): Project {
  return {
    id: row.id,
    title: row.title,
    manuscriptMode: row.manuscript_mode,
    structureRevision: row.structure_revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function storyInfoFromRow(row: StoryInfoRow): StoryInfo {
  return {
    projectId: row.project_id,
    title: row.title,
    description: row.description,
    revision: row.revision,
    updatedAt: row.updated_at
  };
}

export function documentFromRow(row: DocumentRow): Document {
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    title: row.title,
    order: row.order_index,
    content: documentContentFromRow(row),
    revision: row.revision,
    updatedAt: row.updated_at
  };
}

export function documentRecoveryFromRow(row: DocumentRecoveryRow): DocumentRecovery {
  return {
    documentId: row.document_id,
    baseRevision: row.base_revision,
    content: JSON.parse(row.content_json) as DocumentContent,
    updatedAt: row.updated_at
  };
}

export function annotationFromRow(row: AnnotationRow): Annotation {
  if (row.kind !== "author-intent" && row.kind !== "author-note") {
    throw new Error(`Unsupported persisted annotation kind: ${String(row.kind)}`);
  }
  return {
    id: row.id,
    projectId: row.project_id,
    documentId: row.document_id,
    kind: row.kind,
    text: row.text,
    anchor: JSON.parse(row.anchor_json) as TextAnchor,
    createdAt: row.created_at
  };
}

export function memoryFromRow(row: MemoryRow): LegacyProjectMemoryItem {
  return {
    id: row.id,
    projectId: row.project_id,
    topicKey: row.topic_key,
    kind: row.kind,
    statement: row.statement,
    certainty: row.certainty,
    source: row.source,
    sourceQuote: row.source_quote ?? undefined,
    sourceSessionId: row.source_session_id ?? undefined,
    sourceDocumentId: row.source_document_id ?? undefined,
    sourceRevision: row.source_revision ?? undefined,
    status: row.status,
    supersedesId: row.supersedes_id ?? undefined,
    supersededBy: row.superseded_by ?? undefined,
    lastConfirmedAt: row.last_confirmed_at ?? undefined,
    generation: row.generation,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function invocationFromRow(row: InvocationRow): InvocationRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    taskId: row.task_id,
    taskVersion: row.task_version,
    promptVersion: row.prompt_version,
    schemaVersion: row.schema_version,
    provider: row.provider,
    model: row.model,
    loopCalls: row.loop_calls,
    providerRequests: row.provider_requests,
    toolNames: JSON.parse(row.tool_names_json) as string[],
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    totalTokens: row.total_tokens,
    inputRevision: row.input_revision ?? undefined,
    status: row.status,
    errorKind: row.error_kind ?? undefined,
    errorMessage: row.error_message ?? undefined,
    trace: JSON.parse(row.trace_json) as InvocationRecord["trace"],
    startedAt: row.started_at,
    finishedAt: row.finished_at
  };
}
