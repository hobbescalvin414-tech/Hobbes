import { getDocumentText } from "../../domain/document";
import { MemoryEvidence } from "../memoryEvidence";
import { hobbesText, markAnnotationQuotes } from "./manuscript";
import type { ContextContribution, ContextContributor } from "../types";
import {
  annotationVersion,
  currentDocument,
  documentVersion,
  manuscriptWindow,
  readProject,
  selectionAnchor,
  stringField,
  type ProjectContextReader
} from "./data";

export const PROJECT_CONTEXT_CONTRIBUTOR_IDS = {
  focus: "FocusManuscriptContext",
  nearby: "GenerousNearbyManuscriptContext",
  authorInput: "CurrentAuthorInputContext",
  annotations: "AuthorAnnotationsContext",
  storyInfo: "StoryInfoContext",
  memoryReview: "MemoryReviewContext"
} as const;

export function createProjectContextContributors(reader: ProjectContextReader): ContextContributor[] {
  return [
    contributor(PROJECT_CONTEXT_CONTRIBUTOR_IDS.focus, async (input, project) => {
      const data = readProject(reader, project);
      const document = currentDocument(data, project);
      const selectedText = stringField(input, "selectedText");
      if (!selectedText) return [];
      const manuscript = hobbesText(document);
      const start = manuscript.hasStrikes ? selectionAnchor(input, document, manuscript.text, selectedText) : undefined;
      return [manuscriptContribution("focus-manuscript", manuscript.quote(selectedText, start), document)];
    }),
    contributor(PROJECT_CONTEXT_CONTRIBUTOR_IDS.nearby, async (input, project) => {
      const data = readProject(reader, project);
      const document = currentDocument(data, project);
      const selectedText = stringField(input, "selectedText");
      const supplied = stringField(input, "nearbyText");
      const text = getDocumentText(document.content);
      const anchor = selectionAnchor(input, document, text, selectedText);
      if (supplied) return [manuscriptContribution("nearby-manuscript", hobbesText(document).quote(supplied), document)];
      if (anchor === undefined) return [];
      const window = manuscriptWindow(data, document, anchor, 200_000);
      return [{
        kind: "nearby-manuscript",
        content: window,
        authority: "manuscript",
        sourceVersions: [
          { source: "project-structure", id: data.project.id, revision: data.project.structureRevision },
          ...window.fragments.map((fragment) => ({ source: "manuscript", id: fragment.documentId, revision: fragment.revision }))
        ]
      }];
    }),
    contributor(PROJECT_CONTEXT_CONTRIBUTOR_IDS.authorInput, async (input) => {
      const content = Object.fromEntries(
        ["difficulty", "authorAnswer", "guidance"].flatMap((key) => {
          const value = stringField(input, key);
          return value ? [[key, value] as const] : [];
        })
      );
      return Object.keys(content).length === 0
        ? []
        : [{ kind: "current-author-input", content, authority: "current-author" }];
    }),
    contributor(PROJECT_CONTEXT_CONTRIBUTOR_IDS.annotations, async (_input, project) => {
      const data = readProject(reader, project);
      const document = currentDocument(data, project);
      const items = data.annotations.filter((item) => item.projectId === project.projectId && item.documentId === document.id);
      if (items.length === 0) return [];
      return [{
        kind: "author-annotations",
        content: markAnnotationQuotes(items, [document]).map(({ id, kind, text, anchor }) => ({ id, kind, text, anchor })),
        authority: "author-annotation",
        sourceVersions: [documentVersion(document), annotationVersion(data, project.projectId)]
      }];
    }),
    contributor(PROJECT_CONTEXT_CONTRIBUTOR_IDS.storyInfo, async (_input, project) => {
      const data = readProject(reader, project);
      if (!data.storyInfo.title && !data.storyInfo.description) return [];
      return [{
        kind: "story-info",
        content: { title: data.storyInfo.title, description: data.storyInfo.description },
        authority: "author-story-info",
        sourceVersions: [{ source: "story-info", id: project.projectId, revision: data.storyInfo.revision }]
      }];
    }),
    contributor(PROJECT_CONTEXT_CONTRIBUTOR_IDS.memoryReview, async (_input, project) => {
      const data = project.snapshot;
      if (!data || data.project.id !== project.projectId || !data.memory.files.some(file => file.claims?.length)) return [];
      const queue = new MemoryEvidence(data).analyze(data.memory).queue;
      if (!queue) return [];
      return [{
        kind: "memory-review", authority: "ai-inference",
        content: { total: queue.total, next: queue.next },
        sourceVersions: [{ source: "project-memory-directory", id: project.projectId, revision: data.memory.generation }]
      }];
    })
  ];
}

function manuscriptContribution(kind: string, text: string, document: Parameters<typeof documentVersion>[0]): ContextContribution {
  return {
    kind,
    content: { documentId: document.id, title: document.title, text },
    authority: "manuscript",
    sourceVersions: [documentVersion(document)]
  };
}

function contributor(id: string, contribute: ContextContributor["contribute"]): ContextContributor {
  const key = id === PROJECT_CONTEXT_CONTRIBUTOR_IDS.memoryReview ? "project-memory.read"
    : id === PROJECT_CONTEXT_CONTRIBUTOR_IDS.focus ? "manuscript.focus"
    : id === PROJECT_CONTEXT_CONTRIBUTOR_IDS.nearby ? "manuscript.nearby"
      : id === PROJECT_CONTEXT_CONTRIBUTOR_IDS.authorInput ? "author-input.current"
        : id === PROJECT_CONTEXT_CONTRIBUTOR_IDS.annotations ? "author-annotations.read"
          : "story-info.read";
  return { id, version: "1", activity: { key }, contribute };
}
