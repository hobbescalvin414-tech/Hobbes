import type { StuckSessionController } from "./useStuckSession";

type Props = { session: StuckSessionController };

export function StuckPanel({ session }: Props): React.JSX.Element {
  const { question, draft, difficulty, answer, busy, error, activity } = session;

  if (!question) {
    return (
      <section className="stuck-panel quiet-panel">
        <p>选中正文，说说卡在哪儿。</p>
        <textarea
          value={difficulty}
          onChange={(event) => session.setDifficulty(event.target.value)}
          placeholder="比如，这两场戏怎么衔接？"
          rows={5}
          disabled={busy}
        />
        <div className="actions">
          {busy && <button className="secondary" onClick={session.discard}>取消</button>}
          <button
            className="send-to-hobbes"
            aria-label="发送给 Hobbes"
            title="发送"
            disabled={!session.canStart || busy}
            onClick={() => void session.start()}
          >
            <svg aria-hidden="true" viewBox="0 0 24 24">
              <path d="M3.6 4.2 21 12 3.6 19.8l2-6.1 9.1-1.7-9.1-1.7-2-6.1Z" />
            </svg>
          </button>
        </div>
        {activity && <p className="activity" role="status">{activity.label}</p>}
        {error && <p className="error">{error}</p>}
      </section>
    );
  }

  return (
    <section className="stuck-panel">
      <p className="recognition">{draft?.recognition ?? question.recognition}</p>
      {!draft ? (
        <>
          <p className="question">{question.question}</p>
          <textarea
            autoFocus
            value={answer}
            onChange={(event) => session.setAnswer(event.target.value)}
            placeholder="你的回答…"
            rows={5}
          />
          <div className="actions">
            <button className="secondary" onClick={session.discard}>{busy ? "取消" : "放弃"}</button>
            <button disabled={!answer.trim() || busy} onClick={() => void session.reply()}>
              {busy ? "请稍等" : "继续"}
            </button>
          </div>
          {activity && <p className="activity" role="status">{activity.label}</p>}
        </>
      ) : (
        <>
          <p className="label">批注草稿</p>
          <p className="note-draft">{draft.draft.text}</p>
          <div className="actions">
            <button className="secondary" onClick={session.discard}>放弃</button>
            <button disabled={busy} onClick={() => void session.save()}>{busy ? "保存中" : "保存批注"}</button>
          </div>
        </>
      )}
      {error && <p className="error">{error}</p>}
    </section>
  );
}
