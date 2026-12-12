import { useRef } from "react";
import type { Editor } from "@tiptap/react";

export function FormatMenu({ current, hidden, toggle }: {
  current(): Editor | undefined;
  hidden: boolean;
  toggle(): void;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  const close = () => { if (menu.current) menu.current.open = false; };
  return <details className="format-menu" ref={menu}
    onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) close(); }}
    onKeyDown={(event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
        current()?.view.focus();
      }
    }}>
    <summary className="tools-toggle" title="文字格式" aria-label="文字格式">Aa</summary>
    <div onClick={close}>
      <button onClick={() => {
        if (hidden) toggle();
        current()?.chain().focus().toggleStrike().run();
      }}><s>删除线</s><small>Ctrl Shift S</small></button>
      <button onClick={() => current()?.chain().focus().toggleTextAlign("center").run()}>
        段落居中<small>Ctrl E</small>
      </button>
      <button onClick={toggle}>{hidden ? "显示划线文字" : "隐藏划线文字"}</button>
    </div>
  </details>;
}
