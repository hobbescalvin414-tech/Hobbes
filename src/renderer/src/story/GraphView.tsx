import { useEffect, useRef, useState } from "react";
import type { FlowDB } from "mermaid/dist/diagrams/flowchart/flowDb.js";
import type { Document } from "../../../domain/document";
import type { StoryGraph } from "../../../shared/story";
import { titles } from "../side/RightSidebar";

async function draw(source: string) {
  const { default: mermaid } = await import("mermaid");
  mermaid.initialize({
    startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true,
    theme: "base", htmlLabels: false,
    themeVariables: {
      fontFamily: "Microsoft YaHei, sans-serif", primaryColor: "#f5ecdc", primaryTextColor: "#443c30",
      primaryBorderColor: "#b4a07b", lineColor: "#86785f", edgeLabelBackground: "#fffdf8",
      clusterBkg: "#faf6ee", clusterBorder: "#d8cbb6"
    }
  });
  const { svg } = await mermaid.render(`story-${crypto.randomUUID()}`, source);
  const diagram = await mermaid.mermaidAPI.getDiagramFromText(source);
  return { svg, edges: (diagram.db as FlowDB).getEdges() };
}

export function GraphView({ graph: latest, documents }: { graph: StoryGraph; documents: Document[] }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState("");
  const [expanded, setExpanded] = useState<StoryGraph | null>(null);
  const graph = expanded ?? latest;
  const [hint, setHint] = useState("");
  const [query, setQuery] = useState("");
  const controls = useRef<{ zoom(factor: number): void; fit(): void; find(text: string): void } | null>(null);

  useEffect(() => {
    const area = canvas.current!;
    const events = new AbortController();
    const { signal } = events;
    void draw(graph.source).then(({ svg, edges }) => {
      if (signal.aborted) return;
      area.innerHTML = svg;
      const image = area.querySelector("svg")!;
      const nodes = [...image.querySelectorAll<SVGGElement>("g.node")];
      const id = (node: Element) => node.getAttribute("data-id") ?? node.id.match(/flowchart-(.+)-\d+$/)?.[1] ?? "";
      let selectedNode: Element | null = null;
      function select(node: Element | null) {
        selectedNode = node;
        const key = node ? id(node) : "";
        const near = edges.filter((edge) => edge.start === key || edge.end === key);
        const related = new Set([key, ...near.flatMap((edge) => [edge.start, edge.end])]);
        const lines = new Set(near.map((edge) => edge.id));
        nodes.forEach((item) => {
          item.classList.toggle("chosen", item === node);
          item.classList.toggle("dimmed", !!node && !related.has(id(item)));
        });
        image.querySelectorAll("[data-edge], .edgeLabel .label").forEach((line) => {
          line.classList.toggle("dimmed", !!node && !lines.has(line.getAttribute("data-id")!));
        });
        setSelected(key);
        setHint("");
      }

      select(nodes.find(node => id(node) === selected) ?? null);
      const box = image.viewBox.baseVal;
      const full = { x: box.x, y: box.y, width: box.width, height: box.height };
      const point = (x: number, y: number) => new DOMPoint(x, y).matrixTransform(image.getScreenCTM()!.inverse());
      function zoom(factor: number, x = box.x + box.width / 2, y = box.y + box.height / 2) {
        box.x = x + (box.x - x) / factor;
        box.y = y + (box.y - y) / factor;
        box.width /= factor;
        box.height /= factor;
      }
      controls.current = {
        zoom,
        fit() { Object.assign(box, full); select(null); },
        find(text) {
          const hits = nodes.filter((node) => node.textContent?.toLowerCase().includes(text.toLowerCase()));
          if (!hits.length) return setHint("未找到节点");
          const node = hits[(hits.indexOf(selectedNode as SVGGElement) + 1) % hits.length];
          select(node);
          const rect = node.getBoundingClientRect();
          const center = point(rect.x + rect.width / 2, rect.y + rect.height / 2);
          box.x = center.x - box.width / 2;
          box.y = center.y - box.height / 2;
          zoom(Math.min(60 / rect.height, area.clientWidth * 0.8 / rect.width));
        }
      };
      area.addEventListener("wheel", (event) => {
        event.preventDefault();
        const anchor = point(event.clientX, event.clientY);
        zoom(event.deltaY < 0 ? 1.15 : 1 / 1.15, anchor.x, anchor.y);
      }, { signal, passive: false });
      area.addEventListener("pointerdown", (event) => {
        area.setPointerCapture(event.pointerId);
        const start = point(event.clientX, event.clientY);
        let moved = false;
        area.onpointermove = (next) => {
          const current = point(next.clientX, next.clientY);
          if (Math.hypot(next.clientX - event.clientX, next.clientY - event.clientY) > 3) moved = true;
          box.x += start.x - current.x;
          box.y += start.y - current.y;
        };
        area.onpointerup = () => {
          if (!moved) select((event.target as Element).closest("g.node"));
        };
        area.onlostpointercapture = () => { area.onpointermove = area.onpointerup = null; };
      }, { signal });
    }).catch(() => { if (!signal.aborted) setHint("暂时无法显示"); });
    return () => events.abort();
  }, [graph.source]);

  function expand(open: boolean) {
    const view = dialog.current!;
    view.close();
    if (open) view.showModal();
    else view.show();
    setExpanded(open ? graph : null);
  }

  function jump(documentId: string, paragraph: number) {
    const section = document.getElementById(`document-${documentId}`);
    const target = section?.querySelector(`[data-paragraph-number="${paragraph}"]`);
    if (!target) return setHint("未找到原文");
    if (expanded) expand(false);
    target.scrollIntoView({ block: "center" });
    target.animate([{ backgroundColor: "#eadfb8" }, { backgroundColor: "transparent" }], 1800);
  }

  return <dialog open className="graph-view" ref={dialog} aria-label={titles[graph.kind]}
    onCancel={(event) => { event.preventDefault(); expand(false); }}>
    <form onSubmit={(event) => { event.preventDefault(); if (query.trim()) controls.current?.find(query.trim()); }}>
      {expanded && <strong>{titles[graph.kind]}</strong>}
      <input type="search" aria-label="查找节点" placeholder="查找节点" value={query}
        onChange={(event) => { setQuery(event.target.value); setHint(""); }} />
      <button type="submit">定位</button>
      <button type="button" onClick={() => expand(!expanded)}>{expanded ? "收起" : "展开"}</button>
    </form>
    <div className="graph-canvas" ref={canvas} />
    <div className="graph-tools">
      <button aria-label="缩小" onClick={() => controls.current?.zoom(0.8)}>−</button>
      <button aria-label="放大" onClick={() => controls.current?.zoom(1.25)}>＋</button>
      <button onClick={() => { controls.current?.fit(); setQuery(""); }}>回到全图</button>
      {Object.hasOwn(graph.links, selected) && graph.links[selected].map(({ documentId, paragraph }, index) => {
        const chapter = documents.find((item) => item.id === documentId);
        return chapter && <button key={index} className="graph-link" onClick={() => jump(documentId, paragraph)}>
          {chapter.title} 第 {paragraph} 段
        </button>;
      })}
    </div>
    {hint && <span role="status">{hint}</span>}
  </dialog>;
}
