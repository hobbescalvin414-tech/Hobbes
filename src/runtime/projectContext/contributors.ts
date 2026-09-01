import { getDocumentText } from "../../domain/document";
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
  memory: "ProjectMemoryContext",
  storyInfo: "StoryInfoContext"
} as const;

export function createProjectContextContributors(reader: ProjectContextReader): ContextContributor[] {
  return [
    contributor(PROJECT_CONTEXT_CONTRIBUTOR_IDS.focus, async (input, project) => {
      const data = readProject(reader, project);
      const document = currentDocument(data, project);
      const selectedText = stringField(input, "selectedText");
      if (!selectedText) return [];
      return [manuscriptContribution("focus-manuscript", selectedText, document)];
    }),
    contributor(PROJECT_CONTEXT_CONTRIBUTOR_IDS.nearby, async (input, project) => {
      const data = readProject(reader, project);
      const document = currentDocument(data, project);
      const selectedText = stringField(input, "selectedText");
      const supplied = stringField(input, "nearbyText");
      const text = getDocumentText(document.content);
      const anchor = selectionAnchor(input, document, text, selectedText);
      if (supplied) return [manuscriptContribution("nearby-manuscript", supplied, document)];
      if (anchor === undefined) return [];
      const window = manuscriptWindow(data, document, anchor, 50_000);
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
        ["difficulty", "authorAnswer"].flatMap((key) => {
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
      const items = data.annotations
        .filter((item) => item.projectId === project.projectId && item.documentId === document.id)
        .map((item) => ({ id: item.id, kind: item.kind, text: item.text, anchor: item.anchor }));
      if (items.length === 0) return [];
      return [{
        kind: "author-annotations",
        content: items,
        authority: "author-annotation",
        sourceVersions: [documentVersion(document), annotationVersion(data, project.projectId)]
      }];
    }),
    contributor(PROJECT_CONTEXT_CONTRIBUTOR_IDS.memory, async (_input, project) => {
      const data = readProject(reader, project);
      const items = data.memory.items.filter((item) => item.projectId === project.projectId);
      if (items.length === 0) return [];
      return [{
        kind: "project-memory",
        content: { generation: data.memory.generation, items },
        authority: "project-memory",
        sourceVersions: [{ source: "project-memory", id: project.projectId, revision: data.memory.generation }]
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
  const key = id === PROJECT_CONTEXT_CONTRIBUTOR_IDS.focus ? "manuscript.focus"
    : id === PROJECT_CONTEXT_CONTRIBUTOR_IDS.nearby ? "manuscript.nearby"
      : id === PROJECT_CONTEXT_CONTRIBUTOR_IDS.authorInput ? "author-input.current"
        : id === PROJECT_CONTEXT_CONTRIBUTOR_IDS.annotations ? "author-annotations.read"
          : id === PROJECT_CONTEXT_CONTRIBUTOR_IDS.storyInfo ? "story-info.read"
            : "project-memory.read";
  return { id, version: "1", activity: { key }, contribute };
}
