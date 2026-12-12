// @vitest-environment jsdom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { GraphPanel } from "../src/renderer/src/story/StoryPanels";
import type { StorySession } from "../src/renderer/src/story/useStorySession";

vi.mock("mermaid", () => ({ default: {
  initialize() {},
  render: async (_id: string, source: string) => ({
    svg: `<svg viewBox="0 0 100 100"><g class="node" data-id="A">${source}</g></svg>`
  }),
  mermaidAPI: { getDiagramFromText: async () => ({ db: { getEdges: () => [] } }) }
} }));

it("keeps the expanded graph until collapse and restores selection on the new graph", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = (source: string) => flushSync(() => root.render(createElement(GraphPanel, {
    kind: "plot", documents: [], story: {
      data: { section: "plot", graph: { kind: "plot", source, links: {} } }, guidance: {}
    } as StorySession
  })));
  try {
    render("旧图");
    await vi.waitFor(() => expect(host.querySelector(".node")?.textContent).toBe("旧图"));
    const dialog = host.querySelector("dialog")!;
    Object.assign(dialog, { close() {}, show() {}, showModal() {} });
    const area = host.querySelector(".graph-canvas")!;
    Object.assign(area, { setPointerCapture() {} });
    const svg = host.querySelector("svg")!;
    Object.assign(svg, { getScreenCTM: () => ({ inverse: () => ({}) }) });
    vi.stubGlobal("DOMPoint", class { matrixTransform() { return { x: 0, y: 0 }; } });
    flushSync(() => {
      host.querySelector(".node")!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      area.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
      host.querySelector<HTMLButtonElement>("button[type=button]")!.click();
    });
    render("新图");
    expect(host.querySelector("dialog")).toBe(dialog);
    expect(host.querySelector("svg")).toBe(svg);
    expect(host.querySelector(".chosen")?.textContent).toBe("旧图");
    flushSync(() => host.querySelector<HTMLButtonElement>("button[type=button]")!.click());
    await vi.waitFor(() => expect(host.querySelector(".chosen")?.textContent).toBe("新图"));
  } finally {
    root.unmount();
    vi.unstubAllGlobals();
  }
});
