import { useEffect, useMemo, useRef, useState } from "react";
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
function Activity({ items }: { items: string[] }) {
  if (!items.length) return null;
  return (
    <details>
      <summary>查阅过程（{items.length}）</summary>
      {items.map((item, i) => (
        <div key={i}>
          {labels[item.split(" ")[0]] ?? "工具"}
          {item.endsWith("未完成") ? " 未完成" : ""}
        </div>
      ))}
    </details>
  );
}

export function ChatPanel({ chat: c, locate }: { chat: ReturnType<typeof useChat>; locate(a: TextAnchor): boolean }) {
  const [search, find] = useState("");
  const [reading, read] = useState<Passage[]>([]);
  const [limit, show] = useState(30);
  const [removing, remove] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const bottom = useRef(true);
  const pending = c.page.turns.find((t) => t.status === "pending");
  const stream = c.progress?.stream ?? c.page.stream;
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
    find("");
    void c.run({ action: "send", text: c.draft, selection: c.attached, reference: c.reference });
  }
  function actions(text: string, id: string, unavailable?: string[]) {
    return (
      <div className="chat-actions">
        <button onClick={() => void navigator.clipboard.writeText(text).catch(() => c.setError("复制失败"))}>
          复制
        </button>
        <button disabled={c.busy || unavailable?.includes(id)} onClick={() => c.quote(id)}>
          引用
        </button>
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
    <section className="chat-panel">
      <header>
        <input
          type="search"
          aria-label="搜索对话"
          placeholder="搜索对话"
          value={search}
          onChange={(e) => find(e.target.value)}
        />
        <button disabled={!c.page.turns.length && !c.busy} onClick={() => remove("all")}>
          清空对话
        </button>
      </header>
      {removing && (
        <div className="chat-card" role="alert">
          {removing === "all" ? "清空本书全部对话" : "删除整轮对话"}
          将停止回复，移除相关工具记录、未采用批注和仅由此生成的记忆与画像。正文及已采用批注保留，开发日志单独管理。
          <div>
            <button onClick={() => remove("")}>取消</button>
            <button
              onClick={() => {
                read([]);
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
            <header>
              <time>{new Date(t.at).toLocaleString()}</time>
              <button onClick={() => remove(t.id)}>删除本轮</button>
            </header>
            {t.reference && ref(t.reference) && <blockquote>{ref(t.reference)?.slice(0, 180)}</blockquote>}
            {t.selection && (
              <button className="chat-excerpt" onClick={() => jump(t.selection!)}>
                选段 {t.selection.quote.slice(0, 100)}
              </button>
            )}
            <div className="chat-user">{t.text}</div>
            {actions(t.text, "U" + t.id, t.unavailable)}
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
            <Activity items={c.progress?.activity ?? pending?.activity ?? []} />
            <small role="status">{c.progress?.phase ?? c.page.phase ?? "正在准备"}</small>
            {stream && <Markdown text={stream} />}
          </article>
        )}
      </div>
      <footer>
        {c.error && <p role="alert">{c.error}</p>}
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
          placeholder="说说你的想法…"
          rows={3}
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
        <header>
          <button disabled={!c.selection || c.busy} onClick={() => c.attach(c.selection)}>
            附上选段
          </button>
          {c.busy ? (
            <button onClick={() => void c.run({ action: "stop" })}>停止</button>
          ) : (
            <button className="chat-send" disabled={!c.draft.trim()} onClick={send}>
              发送
            </button>
          )}
        </header>
      </footer>
    </section>
  );
}
