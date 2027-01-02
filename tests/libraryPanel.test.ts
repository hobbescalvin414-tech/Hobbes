// @vitest-environment jsdom
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { expect, it, vi } from "vitest";
import type { LibraryAction } from "../src/shared/library";
import { LibraryPanel } from "../src/renderer/src/review/LibraryPanel";

it("only searches on submit, restores the result position and passes a draft without requesting a review", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const book = { id: "a", title: "窗", version: "v1", count: 3, author: "林" };
  const passage = { book, text: "杯子响了一声。", paragraph: 2, fingerprint: "abc" };
  const library = vi.fn(async (_project: string, input: LibraryAction) => {
    if (input.action === "list") return { books: [book], indexed: [], canIndex: false };
    if (input.action === "search") return { hits: [{ book, paragraph: 2, snippet: "杯子", match: "text" }] };
    if (input.action === "read") return [passage];
  });
  const startReview = vi.fn(), onReview = vi.fn();
  const api = { library, startReview, onLibraryProgress: () => () => {} };
  Object.assign(window, { hobbes: api });
  const click = (label: string) => flushSync(() => Array.from(host.querySelectorAll("button")).find(b => b.textContent === label)!.click());
  try {
    flushSync(() => root.render(createElement(LibraryPanel, { projectId: "test", busy: false, selected: [], onReview })));
    await vi.waitFor(() => expect(host.textContent).toContain("全部 1 本"));
    const input = host.querySelector<HTMLInputElement>("input[type=search]")!;
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "杯子");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(library).toHaveBeenCalledTimes(1);
    click("搜索");
    await vi.waitFor(() => expect(host.textContent).toContain("展开原文"));
    const panel = host.querySelector("section")!;
    panel.scrollTop = 100;
    click("展开原文");
    await vi.waitFor(() => expect(host.textContent).toContain(passage.text));
    flushSync(() => host.querySelector<HTMLInputElement>(".library-passage input")!.click());
    click("‹ 返回资料");
    await vi.waitFor(() => expect(panel.scrollTop).toBe(100));
    expect(host.querySelector<HTMLInputElement>("input[type=search]")!.value).toBe("杯子");
    click("带去评稿");
    expect(onReview).toHaveBeenCalledWith([passage]);
    expect(startReview).not.toHaveBeenCalled();
  } finally {
    root.unmount();
    host.remove();
    Reflect.deleteProperty(window, "hobbes");
  }
});
