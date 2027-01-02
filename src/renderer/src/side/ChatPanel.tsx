import { createPortal } from "react-dom";
import { useLayoutEffect, useEffect, useMemo, useRef, useState } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import type { Annotation, TextAnchor } from "../../../domain/annotation";
import type { ChatCommand, ChatPage, ChatProgress } from "../../../shared/chat";
import type { Passage } from "../../../shared/library";
import "./chat.css";

type Attachment = Omit<TextAnchor, "revision">;
export type ChatProps = { selection?: Attachment; flush(): Promise<void>; refresh(): void; onTag(a: Annotation): void };
export function useChat(project: string, open: boolean, props: ChatProps) {
  const [page, setPage] = useState<ChatPage>({ turns: [] });
  const [progress, setProgress] = useState<ChatProgress>();
  const [draft, setDraft] = useState("");
  const [attached, attach] = useState<Attachment>();
  const [reference, quote] = useState<string>();
  const [error, setError] = useState("");
  const [waiting, wait] = useState(false);
  const epoch = useRef(0);
  const current = useRef(project);
  current.current = project;
  useEffect(() => {
    epoch.current++;
    setPage({ turns: [] });
    setDraft("");
    setProgress(undefined);
    attach(undefined);
    quote(undefined);
    wait(false);
    setError("");
    return window.hobbes.onChat?.((event) => {
      if (event.projectId !== project) return;
      setProgress(event);
    });
  }, [project]);
  useEffect(() => {
    if (!open) return;
    const seq = epoch.current;
    void window.hobbes
      .chat(project, { action: "list" })
      .then((result) => {
        if (seq === epoch.current) setPage(result);
      })
      .catch((e) => {
        if (seq === epoch.current) setError(e.message);
      });
  }, [open, project]);
  async function run(input: ChatCommand) {
    const sends = input.action === "send" || input.action === "retry";
    const seq = ++epoch.current;
    setError("");
    if (sends) {
      wait(true);
      setProgress(undefined);
    }
    try {
      if (sends || input.action === "adopt") await props.flush();
      if (seq !== epoch.current || project !== current.current) return;
      const result = await window.hobbes.chat(project, input);
      if (project !== current.current) return;
      if (result.annotation) props.onTag(result.annotation);
      if (seq !== epoch.current) return;
      setPage(result);
      if (input.action === "send" || input.action === "clear" || (input.action === "stop" && !!progress)) {
        setDraft("");
        attach(undefined);
        quote(undefined);
      }
      if (input.action === "delete" || input.action === "clear") quote(undefined);
      props.refresh();
    } catch (e) {
      if (seq === epoch.current) setError(e instanceof Error ? e.message : "操作失败");
    } finally {
      if (seq === epoch.current) {
        wait(false);
        setProgress(undefined);
      }
    }
  }
  const busy = waiting || !!page.busy;
  return {
    project,
    page,
    progress,
    draft,
    setDraft,
    attached,
    attach,
    reference,
    quote,
    error,
    setError,
    run,
    busy,
    selection: props.selection
  };
}

function Markdown({ text }: { text: string }) {
  const html = useMemo(
    () =>
      DOMPurify.sanitize(marked.parse(text, { async: false, breaks: true }), {
        ALLOWED_TAGS: [
          "p",
          "br",
          "em",
          "strong",
          "blockquote",
          "ul",
          "ol",
          "li",
          "pre",
          "code",
          "h2",
          "h3",
          "h4",
          "del",
          "hr",
          "table",
          "tr",
          "th",
          "td",
          "tbody",
          "thead"
        ],
        ALLOWED_ATTR: []
      }),
    [text]
  );
  return <div className="chat-markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}
const labels: Record<string, string> = {
  manage_context: "回看讨论",
  search_context: "搜索讨论",
  search_library: "查找资料",
  read_library: "回读原作",
  cite_library: "核验引文",
  propose_annotation: "拟批注",
  read_manuscript_range: "阅读正文",
  read_memory_file: "查看记忆",
  remember: "记录想法",
  list_chapters: "查看章节",
  read_writing_history: "查看创作记录",
  read_annotations: "查看批注",
  read_story_info: "查看故事信息",
  find_author_observations: "查看画像",
  search_manuscript: "查找正文",
  read_page: "继续阅读",
  read_changes: "查看改动",
  list_memory_files: "查看记忆目录"
};
const paths = {
  copy: "M9 9h11v12H9z M15 6V3H4v12h2",
  quote: "M9 5H5a2 2 0 0 0-2 2v5h6c0 3-1 5-4 7M21 5h-4a2 2 0 0 0-2 2v5h6c0 3-1 5-4 7",
  trash: "M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7",
  add: "M5 12h14M12 5v14",
  send: "M12 20V4m-7 7 7-7 7 7",
  stop: "M6 6h12v12H6z",
  close: "M6 6l12 12M6 18 18 6",
  more: "M5 12h.1m6.9 0h.1m6.9 0h.1",
  check: "M4 12l5 5L20 6",
  arrow: "m9 6 6 6-6 6",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6"
};
function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill={name === "stop" ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={name === "more" ? 3.5 : 1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
function HobbesMotion() {
  return (
    <svg
      className="chat-tiger"
      viewBox="64 -45 260 390"
      aria-hidden="true"
      fill="#d6d6d6"
      stroke="#191919"
      strokeWidth="8"
      strokeLinejoin="round"
      strokeLinecap="round"
    >
      <ellipse
        className="tiger-shadow"
        cx="184"
        cy="321"
        rx="93"
        ry="10"
        fill="#202020"
        fillOpacity=".14"
        stroke="none"
      />
      <g className="tiger-jump">
        <g>
          <path d="M207 278Q273 273 294 295C305 309 273 329 254 325C241 322 242 309 262 303Q243 294 207 295Z" />
          <path
            fill="#191919"
            stroke="none"
            d="M226 279l12 1-4 15-11-1zM252 281l14 3-9 17-11-5zM279 288l10 5-22 12-6-5zM244 319q4-10 19-16 15 4 13 19-26 11-32-3Z"
          />
        </g>
        <g>
          <path d="M195 245C156 254 119 238 106 259C97 276 115 291 134 286L195 279Z" />
          <path fill="#fff" d="M133 249C95 245 94 291 134 286Q125 269 133 249Z" />
          <path d="M146 251Q140 267 150 280M163 253L165 277" fill="none" strokeWidth="11" />
        </g>
        <g>
          <path d="M180 159Q151 174 132 190Q108 215 132 225Q150 234 179 204Z" />
          <path d="M133 191Q111 214 132 225Q148 234 157 209Z" fill="#fff" />
          <path d="M144 183L160 200" strokeWidth="10" />
        </g>
        <path d="M149 132Q169 174 151 201Q165 240 151 274L187 300Q230 297 225 228Q223 155 177 129Z" />
        <path d="M174 141Q219 210 185 277L155 276Q164 247 151 201Q167 176 149 143Z" fill="#fff" strokeWidth="6" />
        <path
          fill="#191919"
          stroke="none"
          d="M174 164l25-13 8 13-23 9zM191 185l21-9 5 14-20 5zM196 210l26-10 2 14-26 5zM196 231l29-7v13l-30 2zM193 250l31 1-2 13-33-5z"
        />
        <g>
          <path d="M224 249C226 286 209 309 165 316C126 322 125 285 149 277Q192 271 196 254" />
          <path d="M152 276Q179 277 171 302C164 325 124 316 135 288Q141 277 152 276Z" fill="#fff" />
          <path
            d="M168 274Q193 283 184 310L198 304Q202 278 180 272ZM191 268Q214 275 209 297L220 283Q220 269 202 264Z"
            stroke="none"
            fill="#191919"
          />
        </g>
        <g>
          <path d="M190 171Q160 193 151 216Q152 247 181 237Q220 211 210 185" />
          <path d="M163 202C144 208 143 245 172 240Q195 236 190 218Q184 204 163 202Z" fill="#fff" />
          <path d="M168 193Q195 196 199 219M183 180Q207 185 210 200" fill="none" strokeWidth="10" />
        </g>
        <g>
          <path d="M113 86Q87 77 90 95Q91 105 107 105M135 65Q139 31 151 44Q158 51 154 68" fill="#191919" />
          <path d="M106 107C94 62 141 42 168 71C184 88 207 136 180 153Q159 174 125 152Q114 144 106 107Z" />
          <path
            fill="#191919"
            stroke="none"
            d="M111 76l11-11 1 18zM126 61l14-4-9 17zM154 62l13 9-21 11zM173 78l9 13-27 4zM185 98l5 13-30-5zM190 118l2 14-22-15z"
          />
          <path d="M115 132Q164 95 182 130Q195 165 157 164Q119 159 115 132Z" strokeWidth="6" fill="#fff" />
          <g stroke="none" fill="#191919">
            <ellipse cx="118" cy="111" rx="4.6" ry="9.3" transform="rotate(-30 118 111)" />
            <ellipse cx="133" cy="103" rx="5.7" ry="9.4" transform="rotate(-36 133 103)" />
          </g>
          <path fill="#191919" strokeWidth="4" d="M125 138Q137 129 149 127L145 146Z" />
          <path d="M145 145l7 16M144 146l19 4" strokeWidth="4.5" fill="none" />
        </g>
      </g>
    </svg>
  );
}
const gestures: Record<string, string[]> = {
  思考: ["思考", "琢磨", "理清思路", "斟酌措辞"],
  search_context: ["回忆往事", "翻看旧对话", "回想上次聊的事"],
  manage_context: ["整理思路", "梳理前文", "翻看讨论笔记"],
  search_library: ["查资料", "翻找参考书", "在书架上找线索"],
  read_library: ["看小说", "翻书", "细读原文", "品读这一段"],
  cite_library: ["核对引文", "确认出处", "对照原句"],
  read_manuscript_range: ["读稿子", "细看这一段", "读你的小说"],
  search_manuscript: ["查找原句", "在稿子里找线索", "翻找相关段落"],
  propose_annotation: ["写批注", "起草批注", "给这段做标记"],
  read_memory_file: ["翻看笔记", "查阅备忘", "翻笔记本"],
  remember: ["记下想法", "做笔记", "记下要点"],
  read_changes: ["对照两版稿子", "细看改动", "比对新旧段落"],
  read_writing_history: ["翻看修改记录", "回顾改稿过程"],
  正在回复: ["回复", "组织语言", "打字"],
  正在整理上下文: ["整理上下文", "梳理前面的讨论"]
};
function Activity({ items, phase, previous = 0 }: { items: string[]; phase?: string; previous?: number }) {
  const live = !!phase;
  const [dance] = useState(() => live && Math.random() < 0.5);
  if (!live && !items.length) return null;
  const choices = phase && gestures[phase];
  const caption = phase
    ? "Hobbes 正在" + (choices ? choices[previous % choices.length] : (labels[phase] ?? "思考"))
    : "查阅过程";
  const line = (
    <>
      {dance && live ? (
        <span className="chat-tiger tiger-dance" aria-hidden="true">
          <HobbesMotion />
        </span>
      ) : <HobbesMotion />}
      <span className="chat-caption">{caption}</span>
      {items.length > 0 && (
        <>
          <span className="chat-count">{items.length}</span>
          <Icon name="arrow" />
        </>
      )}
    </>
  );
  return (
    <div className={"chat-activity" + (live ? " is-live" : "")}>
      {items.length ? (
        <details>
          <summary aria-label={caption + "，查阅过程，共" + items.length + "步"}>{line}</summary>
          <ol>
            {items.map((item, i) => (
              <li key={i}>
                {labels[item.split(" ")[0]] ?? "查阅材料"}
                {item.endsWith("未完成") ? " 未完成" : ""}
              </li>
            ))}
          </ol>
        </details>
      ) : (
        <div role="status">{line}</div>
      )}
    </div>
  );
}

export function ChatPanel({ chat: c, locate }: { chat: ReturnType<typeof useChat>; locate(a: TextAnchor): boolean }) {
  const [search, find] = useState("");
  const [finding, setFinding] = useState(false);
  const [slot, setSlot] = useState<Element | null>(null);
  const [copied, setCopied] = useState("");
  const menu = useRef<HTMLDetailsElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const filter = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    setSlot(panel.current?.closest(".right-sidebar")?.querySelector(".chat-header-tools") ?? null);
    editor.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(""), 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);
  function closeSearch() {
    find("");
    setFinding(false);
    bottom.current = true;
    (editor.current?.disabled ? panel : editor).current?.focus();
  }
  function startSearch() {
    if (menu.current) menu.current.open = false;
    setFinding(true);
    filter.current?.select();
  }
  const [reading, read] = useState<Passage[]>([]);
  const [limit, show] = useState(30);
  const [removing, remove] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const bottom = useRef(true);
  const pending = c.page.turns.find((t) => t.status === "pending");
  const stream = c.progress?.stream ?? c.page.stream;
  const activity = c.progress?.activity ?? pending?.activity ?? [];
  const rawPhase = c.progress?.phase || c.page.phase || "思考";
  const phase = rawPhase === "正在阅读" ? "思考" : rawPhase;
  // Count completed actions, not streamed tokens or renders.
  const counts = useMemo(() => {
    const totals = new Map<string, number>();
    for (const turn of c.page.turns) {
      if (turn.status === "pending") continue;
      for (const key of ["思考", "正在回复", ...turn.activity.map((item) => item.split(" ")[0])]) {
        totals.set(key, (totals.get(key) ?? 0) + 1);
      }
    }
    return totals;
  }, [c.page.turns]);
  const previous = (counts.get(phase) ?? 0) + activity.filter((item) => item.split(" ")[0] === phase).length;
  const turns = c.page.turns.filter(
    (t) =>
      t.status !== "pending" &&
      (!search || [t.text, t.answer].some((x) => x?.toLowerCase().includes(search.toLowerCase())))
  );
  const ref = (id: string) => {
    const t = c.page.turns.find((t) => t.id === id.slice(1));
    return id.startsWith("U") ? t?.text : t?.answer;
  };
  useEffect(() => {
    if (list.current && bottom.current && !search) list.current.scrollTop = list.current.scrollHeight;
  }, [stream, c.page, c.busy, search]);
  function send() {
    if (!c.draft.trim() || c.busy) return;
    bottom.current = true;
    closeSearch();
    void c.run({ action: "send", text: c.draft, selection: c.attached, reference: c.reference });
  }
  function actions(text: string, id: string, unavailable?: string[], at?: string) {
    const user = id.startsWith("U");
    return (
      <div className={"chat-actions" + (user ? " for-user" : "")}>
        {at && (
          <time dateTime={at} title={new Date(at).toLocaleString()}>
            {new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
          </time>
        )}
        <button
          aria-label="复制"
          title={copied === id ? "已复制" : "复制"}
          onClick={() =>
            void navigator.clipboard
              .writeText(text)
              .then(() => setCopied(id))
              .catch(() => c.setError("复制失败"))
          }
        >
          <Icon name={copied === id ? "check" : "copy"} />
        </button>
        <button
          aria-label="引用"
          title="引用"
          disabled={c.busy || unavailable?.includes(id)}
          onClick={() => {
            c.quote(id);
            editor.current?.focus();
          }}
        >
          <Icon name="quote" />
        </button>
        {user && (
          <button aria-label="删除本轮" title="删除本轮" onClick={() => remove(id.slice(1))}>
            <Icon name="trash" />
          </button>
        )}
      </div>
    );
  }
  function jump(anchor: TextAnchor) {
    if (!locate(anchor)) c.setError("选段已改，请重新核对。");
  }
  async function open(p: Passage) {
    try {
      read(
        await window.hobbes.library(c.project, {
          action: "read",
          id: p.book.id,
          version: p.book.version,
          paragraph: p.paragraph,
          length: 3
        })
      );
    } catch {
      c.setError("资料已更新或移除。");
    }
  }
  return (
    <section
      ref={panel}
      className="chat-panel"
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if ((e.ctrlKey || e.metaKey) && e.code === "KeyF") {
          e.preventDefault();
          startSearch();
        }
        if (e.key === "Escape") {
          if (menu.current?.open) {
            e.preventDefault();
            menu.current.open = false;
            editor.current?.focus();
          } else if (removing) {
            e.preventDefault();
            remove("");
          } else if (finding) {
            e.preventDefault();
            closeSearch();
          }
        }
      }}
    >
      {slot &&
        createPortal(
          <details
            ref={menu}
            className="chat-menu"
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false;
            }}
          >
            <summary title="更多操作" aria-label="更多操作">
              <Icon name="more" />
            </summary>
            <div>
              <button onClick={startSearch}>
                查找聊天记录 <kbd>Ctrl F</kbd>
              </button>
              <button
                disabled={!c.page.turns.length && !c.busy}
                onClick={() => {
                  if (menu.current) menu.current.open = false;
                  remove("all");
                }}
              >
                清空对话
              </button>
            </div>
          </details>,
          slot
        )}
      {finding && (
        <div className="chat-find">
          <Icon name="search" />
          <input
            type="search"
            aria-label="搜索对话"
            placeholder="查找聊天记录"
            ref={filter}
            autoFocus
            value={search}
            onChange={(e) => find(e.target.value)}
          />
          {search && <small>{turns.length} 轮</small>}
          <button title="关闭查找" aria-label="关闭查找" onClick={closeSearch}>
            <Icon name="close" />
          </button>
        </div>
      )}
      {removing && (
        <div className="chat-card" role="alert">
          {removing === "all" ? "清空本书全部对话" : "删除整轮对话"}
          将停止回复，移除相关工具记录、未采用批注和仅由此生成的记忆与画像。正文及已采用批注保留，开发日志单独管理。
          <div>
            <button onClick={() => remove("")}>取消</button>
            <button
              onClick={() => {
                read([]);
                closeSearch();
                void c.run(removing === "all" ? { action: "clear" } : { action: "delete", id: removing });
                remove("");
              }}
            >
              确认删除
            </button>
          </div>
        </div>
      )}
      {reading.length > 0 && (
        <section className="chat-card chat-reading">
          <button onClick={() => read([])}>收起原文</button>《{reading[0].book.title}》
          {reading.map((p) => (
            <p key={p.paragraph}>
              〔{p.paragraph}〕{p.text}
            </p>
          ))}
        </section>
      )}
      <div
        ref={list}
        className="chat-turns"
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          bottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 50;
        }}
      >
        {!turns.length && !c.busy && (
          <p className="chat-empty">
            {search ? "没有找到相关对话" : "从一句话聊起，也可以选中正文，附上想讨论的片段。"}
          </p>
        )}
        {turns.length > limit && <button onClick={() => show(limit + 30)}>更早的交流</button>}
        {turns.slice(-limit).map((t) => (
          <article key={t.id}>
            {t.reference && ref(t.reference) && <blockquote>{ref(t.reference)?.slice(0, 180)}</blockquote>}
            {t.selection && (
              <button className="chat-excerpt" onClick={() => jump(t.selection!)}>
                选段 {t.selection.quote.slice(0, 100)}
              </button>
            )}
            <div className="chat-user" title={new Date(t.at).toLocaleString()}>
              {t.text}
            </div>
            {actions(t.text, "U" + t.id, t.unavailable, t.at)}
            <Activity items={t.activity} />
            {t.answer ? (
              <>
                <Markdown text={t.answer} />
                {actions(t.answer, "A" + t.id, t.unavailable)}
              </>
            ) : (
              <div>
                {t.error ?? (t.status === "stopped" ? "已停止" : "上次回复已中断")}
                <button disabled={c.busy} onClick={() => void c.run({ action: "retry", id: t.id })}>
                  重试
                </button>
              </div>
            )}
            {t.citations.map((p, i) => (
              <button key={i} className="chat-excerpt" onClick={() => void open(p)}>
                [资料{p.number ?? i + 1}]《{p.book.title}》第{p.paragraph}段<br />
                {p.text}
              </button>
            ))}
            {t.cards
              .filter((card) => !card.ignored)
              .map((card) => (
                <div className="chat-card" key={card.id}>
                  <strong>{card.accepted ? "已采用批注" : "候选批注"}</strong>
                  <blockquote>{card.anchor.quote.slice(0, 120)}</blockquote>
                  {card.text}
                  <div>
                    <button onClick={() => jump(card.anchor)}>定位</button>
                    {!card.accepted && (
                      <>
                        <button disabled={c.busy} onClick={() => void c.run({ action: "adopt", id: card.id })}>
                          采用
                        </button>
                        <button disabled={c.busy} onClick={() => void c.run({ action: "ignore", id: card.id })}>
                          忽略
                        </button>
                      </>
                    )}
                  </div>
                </div>
              ))}
          </article>
        ))}
        {c.busy && (
          <article>
            <div className="chat-user">{pending?.text ?? c.draft}</div>
            <Activity items={activity} phase={phase} previous={previous} />
            {stream && <Markdown text={stream} />}
          </article>
        )}
      </div>
      <footer>
        {c.error && <p role="alert">{c.error}</p>}
        <div className="chat-composer">
          {c.reference && (
            <button className="chat-excerpt" onClick={() => c.quote(undefined)}>
              取消引用 {ref(c.reference)?.slice(0, 60)}
            </button>
          )}
          {c.attached && (
            <button className="chat-excerpt" onClick={() => c.attach(undefined)}>
              移除选段 {c.attached.quote.slice(0, 60)}
            </button>
          )}
          <textarea
            aria-label="和 Hobbes 聊聊"
            placeholder="问问 Hobbes…"
            rows={1}
            ref={editor}
            disabled={c.busy}
            value={c.busy ? "" : c.draft}
            onChange={(e) => c.setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send();
              }
            }}
          />
          <div className="chat-controls">
            <button
              className="chat-attach"
              aria-label="附上选段"
              title={c.selection ? "附上选段" : "先在正文中选择一段文字"}
              disabled={!c.selection || c.busy}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                c.attach(c.selection);
                editor.current?.focus();
              }}
            >
              <Icon name="add" />
              {c.selection && "附上选段"}
            </button>
            {c.busy ? (
              <button
                className="chat-send"
                aria-label="停止"
                title="停止"
                onClick={() => void c.run({ action: "stop" })}
              >
                <Icon name="stop" />
              </button>
            ) : (
              <button
                className="chat-send"
                aria-label="发送"
                title="发送 (Enter)"
                disabled={!c.draft.trim()}
                onClick={send}
              >
                <Icon name="send" />
              </button>
            )}
          </div>
        </div>
      </footer>
    </section>
  );
}
