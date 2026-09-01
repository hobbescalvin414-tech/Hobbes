import type { CanonicalRequest } from "./types";

export async function fitInitialManuscriptRequest(
  request: CanonicalRequest,
  activeDocumentId: string,
  countTokens: (request: CanonicalRequest) => Promise<{ inputTokens: number }>,
  capacity: number
): Promise<CanonicalRequest> {
  if ((await countTokens(request)).inputTokens <= capacity) return request;
  const index = request.messages.findIndex((message) => message.role === "user" && message.content.some((block) =>
    block.type === "text" && parseContext(block.text)?.contextKind === "nearby-manuscript"
  ));
  if (index < 0) return request;
  const original = request.messages[index];
  if (original.role !== "user") return request;
  const block = original.content.find((item) => item.type === "text");
  if (!block || block.type !== "text") return request;
  const payload = parseContext(block.text);
  if (!payload) return request;
  const window = payload.content as ManuscriptWindowPayload | undefined;
  if (!window || !Array.isArray(window.fragments)) return request;
  const maximum = window.fragments.reduce((total, fragment) => total + [...fragment.text].length, 0);
  let low = 0;
  let high = maximum;
  let best = replaceManuscriptWindow(request, index, payload, shrinkManuscriptWindow(window, activeDocumentId, 0));
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = replaceManuscriptWindow(request, index, payload, shrinkManuscriptWindow(window, activeDocumentId, middle));
    if ((await countTokens(candidate)).inputTokens <= capacity) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}

type ManuscriptFragmentPayload = {
  documentId: string;
  title: string;
  order: number;
  revision: number;
  totalCharacters: number;
  includedStart: number;
  includedEnd: number;
  complete: boolean;
  text: string;
};

type ManuscriptWindowPayload = {
  activeDocumentId?: string;
  selectionStart?: number;
  activePosition: number;
  chaptersBefore: number;
  chaptersAfter: number;
  fragments: ManuscriptFragmentPayload[];
};

function shrinkManuscriptWindow(
  window: ManuscriptWindowPayload,
  fallbackActiveId: string,
  budget: number
): ManuscriptWindowPayload {
  const activeId = window.activeDocumentId ?? fallbackActiveId;
  const active = window.fragments.find((fragment) => fragment.documentId === activeId);
  if (!active) return { ...window, fragments: [] };
  const previous = window.fragments.filter((fragment) => fragment.order < active.order).at(-1);
  const next = window.fragments.find((fragment) => fragment.order > active.order);
  const sides = Number(Boolean(previous)) + Number(Boolean(next));
  const reserved = Math.min(5_000, sides ? Math.floor(budget / (sides + 1)) : 0);
  const activeQuota = Math.min(active.totalCharacters, Math.max(0, budget - sides * reserved), [...active.text].length);
  let previousQuota = previous ? Math.min(previous.totalCharacters, reserved, [...previous.text].length) : 0;
  let nextQuota = next ? Math.min(next.totalCharacters, reserved, [...next.text].length) : 0;
  let remaining = budget - activeQuota - previousQuota - nextQuota;
  const previousRoom = previous ? Math.min(previous.totalCharacters, [...previous.text].length) - previousQuota : 0;
  const nextRoom = next ? Math.min(next.totalCharacters, [...next.text].length) - nextQuota : 0;
  const previousAdd = Math.min(previousRoom, Math.ceil(remaining / (previousRoom && nextRoom ? 2 : 1)));
  previousQuota += previousAdd;
  remaining -= previousAdd;
  nextQuota += Math.min(nextRoom, remaining);
  const selection = window.selectionStart ?? active.includedStart;
  const availableStart = active.includedStart;
  const availableEnd = active.includedEnd;
  const activeStart = Math.max(availableStart, Math.min(availableEnd - activeQuota, selection - Math.floor(activeQuota / 2)));
  const fragments = [
    previous && trimFragment(previous, Math.max(previous.includedStart, previous.includedEnd - previousQuota), previous.includedEnd),
    trimFragment(active, activeStart, activeStart + activeQuota),
    next && trimFragment(next, next.includedStart, next.includedStart + nextQuota)
  ].filter((value): value is ManuscriptFragmentPayload => value !== undefined && value.includedEnd > value.includedStart);
  return { ...window, fragments };
}

function trimFragment(
  fragment: ManuscriptFragmentPayload,
  start: number,
  end: number
): ManuscriptFragmentPayload {
  const characters = [...fragment.text];
  const relativeStart = Math.max(0, start - fragment.includedStart);
  const relativeEnd = Math.min(characters.length, end - fragment.includedStart);
  return {
    ...fragment,
    includedStart: start,
    includedEnd: end,
    complete: start === 0 && end === fragment.totalCharacters,
    text: characters.slice(relativeStart, relativeEnd).join("")
  };
}

function replaceManuscriptWindow(
  request: CanonicalRequest,
  messageIndex: number,
  payload: Record<string, unknown>,
  window: ManuscriptWindowPayload
): CanonicalRequest {
  const messages = [...request.messages];
  const message = messages[messageIndex];
  if (message.role !== "user") return request;
  messages[messageIndex] = {
    ...message,
    content: message.content.map((block) => block.type === "text" ? {
      ...block,
      text: JSON.stringify({ ...payload, content: window })
    } : block)
  };
  return { ...request, messages };
}

function parseContext(value: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}
