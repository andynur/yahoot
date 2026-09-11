import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type SessionReport, type SessionSummary } from "../api";
import { ShareResult } from "../components/ShareResult";
import { hostPath, navigate } from "../router";
import { downloadText, toCsv } from "../download";
import { formatPin, formatWhen } from "../format";
import { usePlural, useT } from "../i18n";

type ReportSortKey = "newest" | "oldest" | "most" | "fewest";

const REPORT_SORTS: Record<
  ReportSortKey,
  (a: SessionSummary, b: SessionSummary) => number
> = {
  newest: (a, b) => sessionWhen(b).localeCompare(sessionWhen(a)),
  oldest: (a, b) => sessionWhen(a).localeCompare(sessionWhen(b)),
  most: (a, b) => b.playerCount - a.playerCount,
  fewest: (a, b) => a.playerCount - b.playerCount,
};

function sessionWhen(session: SessionSummary): string {
  return session.endedAt ?? session.createdAt;
}

/**
 * Past games: which classes played, and which questions they struggled with.
 *
 * `sessionId` comes from the URL (/host/reports/<id>), so a report can be
 * reloaded, bookmarked and reached with the back button — it used to be a piece
 * of component state that a refresh threw away.
 */
export function Reports({
  sessionId,
  onBack,
}: {
  sessionId?: string | null;
  onBack: () => void;
}) {
  const t = useT();
  const plural = usePlural();
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<ReportSortKey>("newest");
  const [pageSize, setPageSize] = useState(5);
  const [page, setPage] = useState(1);

  const load = useCallback(() => {
    setError(null);
    api
      .listSessions()
      .then((r) => setSessions(r.sessions))
      .catch((e) =>
        setError(e instanceof Error ? e.message : "could not load sessions"),
      );
  }, []);

  // Re-runs when a report closes as well as on mount: the detail page can
  // publish or withdraw a podium, and a stale list would keep offering to share
  // something that is already shared.
  useEffect(load, [load, sessionId]);

  const matched = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    const pin = query.replaceAll(" ", "");
    const list = (sessions ?? []).filter(
      (session) =>
        !needle ||
        session.quizTitle.toLocaleLowerCase().includes(needle) ||
        session.pin.includes(pin),
    );
    return [...list].sort(REPORT_SORTS[sort]);
  }, [query, sessions, sort]);

  const pageCount = Math.max(1, Math.ceil(matched.length / pageSize));
  const current = Math.min(page, pageCount);
  const visible = matched.slice((current - 1) * pageSize, current * pageSize);

  if (sessionId) {
    return (
      <ReportPage id={sessionId} onBack={() => navigate(hostPath.reports)} />
    );
  }

  return (
    <div className="screen">
      <header className="row between">
        <h1 className="brand sm">{t("rep.title")}</h1>
        <button className="link" onClick={onBack}>
          {t("rep.backToQuizzes")}
        </button>
      </header>

      {error && <p className="notice warn">{error}</p>}
      {sessions?.length === 0 && <p className="on-purple">{t("rep.empty")}</p>}

      {sessions && sessions.length > 0 && (
        <div className="list-controls">
          <input
            className="input search"
            type="search"
            placeholder={t("rep.search")}
            aria-label={t("rep.searchLabel")}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setPage(1);
            }}
          />
          <label className="control">
            <span className="control-label">{t("rep.sort")}</span>
            <select
              className="input select"
              value={sort}
              onChange={(event) => {
                setSort(event.target.value as ReportSortKey);
                setPage(1);
              }}
            >
              <option value="newest">{t("rep.sort.newest")}</option>
              <option value="oldest">{t("rep.sort.oldest")}</option>
              <option value="most">{t("rep.sort.most")}</option>
              <option value="fewest">{t("rep.sort.fewest")}</option>
            </select>
          </label>
          <label className="control">
            <span className="control-label">{t("rep.show")}</span>
            <select
              className="input select"
              value={pageSize}
              onChange={(event) => {
                setPageSize(Number(event.target.value));
                setPage(1);
              }}
            >
              <option value={5}>5</option>
              <option value={10}>10</option>
              <option value={20}>20</option>
            </select>
          </label>
        </div>
      )}

      {sessions && sessions.length > 0 && matched.length === 0 && (
        <p className="on-purple">{t("rep.noMatch", { query: query.trim() })}</p>
      )}

      <div className="quiz-list">
        {visible.map((s) => (
          <div key={s.id} className="quiz-row">
            <div className="quiz-row-main">
              <strong>{s.quizTitle}</strong>
              {/* Three separate facts, so they read as three: the PIN in
                  tabular figures like the number it is, then when, then how
                  many played. The emoji are the column headings this list is
                  too small to have. */}
              <span className="session-meta">
                <span className="meta-pin" title="Game PIN">
                  🔑 <b>{formatPin(s.pin)}</b>
                </span>
                <span className="meta-item">
                  🗓 {formatWhen(s.endedAt ?? s.createdAt)}
                </span>
                <span className="meta-item">
                  {s.playerCount === 1 ? "🙋" : "👥"} {s.playerCount}{" "}
                  {plural(
                    s.playerCount,
                    "common.player_one",
                    "common.player_other",
                  )}
                </span>
                {s.status !== "ended" && (
                  <span className="meta-item is-live">
                    🔴 {t("rep.stillOpen")}
                  </span>
                )}
                {s.shareToken && (
                  <span className="meta-item is-shared">
                    🔗 {t("rep.shared")}
                  </span>
                )}
              </span>
            </div>
            <div className="row wrap report-actions">
              {/* Only for a game whose podium was actually published: this is a
                  link back to a page the teacher made, not a way to make one.
                  Opening it is also how they get the link to share again. */}
              {s.status === "ended" && s.shareToken && (
                <a
                  className="btn amber"
                  href={`/r/${s.shareToken}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  {t("rep.viewPodium")}
                </a>
              )}
              <button
                className="btn green"
                disabled={s.playerCount === 0}
                title={
                  s.playerCount === 0 ? t("rep.nobodyFinished") : undefined
                }
                onClick={() => navigate(hostPath.report(s.id))}
              >
                {t("rep.viewReport")}
              </button>
            </div>
          </div>
        ))}
      </div>

      {matched.length > pageSize && (
        <nav className="pager" aria-label={t("rep.pagesLabel")}>
          <button
            className="btn ghost sm"
            disabled={current <= 1}
            onClick={() => setPage(current - 1)}
          >
            {t("rep.prev")}
          </button>
          <span className="pager-count">
            {t("rep.range", {
              from: (current - 1) * pageSize + 1,
              to: Math.min(current * pageSize, matched.length),
              total: matched.length,
            })}
          </span>
          <button
            className="btn ghost sm"
            disabled={current >= pageCount}
            onClick={() => setPage(current + 1)}
          >
            {t("rep.next")}
          </button>
        </nav>
      )}
    </div>
  );
}

/**
 * Loads one report by id.
 *
 * The list used to fetch it and hand the object over, which meant the report
 * only existed as long as the tab did. Fetching from the id in the URL is what
 * makes /host/reports/<id> survive a reload.
 */
function ReportPage({ id, onBack }: { id: string; onBack: () => void }) {
  const t = useT();
  const [report, setReport] = useState<SessionReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setReport(null);
    setError(null);
    api
      .getSessionReport(id)
      .then((r) => !cancelled && setReport(r))
      .catch(
        (e) =>
          !cancelled &&
          setError(e instanceof Error ? e.message : t("rep.loadFailed")),
      );
    return () => {
      cancelled = true;
    };
  }, [id]);

  if (error) {
    return (
      <div className="screen">
        <header className="row between">
          <h1 className="brand sm">{t("rep.title")}</h1>
          <button className="link" onClick={onBack}>
            {t("rep.allReports")}
          </button>
        </header>
        <p className="notice warn">{error}</p>
      </div>
    );
  }

  if (!report) {
    return (
      <div className="screen center">
        <p className="on-purple big dots">{t("rep.loading")}</p>
      </div>
    );
  }

  return <ReportDetail report={report} onBack={onBack} />;
}

function ReportDetail({
  report,
  onBack,
}: {
  report: SessionReport;
  onBack: () => void;
}) {
  const t = useT();
  const plural = usePlural();
  const { session, results, questions } = report;

  const exportCsv = () => {
    const rows: unknown[][] = [
      ["Quiz", session.quizTitle],
      ["PIN", session.pin],
      ["Played", formatWhen(session.endedAt ?? session.createdAt)],
      [],
      ["Rank", "Nickname", "Score", "Correct answers"],
      ...results.map((r) => [r.rank, r.nickname, r.score, r.correctCount]),
      [],
      ["#", "Question", "Answered", "Correct", "Correct %", "Avg points"],
      ...questions.map((q) => [
        q.index + 1,
        q.prompt,
        q.answered,
        q.correct,
        q.correctPct,
        q.averagePoints,
      ]),
    ];
    downloadText(`report-${session.pin}.csv`, toCsv(rows));
  };

  // Anything under half the class getting it right is worth a second look.
  const hardest = [...questions].sort((a, b) => a.correctPct - b.correctPct)[0];

  return (
    <div className="screen">
      <header className="row between">
        <h1 className="brand sm">{session.quizTitle}</h1>
        <button className="link" onClick={onBack}>
          {t("rep.allReports")}
        </button>
      </header>
      <p className="session-meta on-dark">
        <span className="meta-pin" title="Game PIN">
          🔑 <b>{formatPin(session.pin)}</b>
        </span>
        <span className="meta-item">
          🗓 {formatWhen(session.endedAt ?? session.createdAt)}
        </span>
        <span className="meta-item">
          {results.length === 1 ? "🙋" : "👥"} {results.length}{" "}
          {plural(results.length, "common.player_one", "common.player_other")}
        </span>
      </p>

      {/* The podium screen is where a game is normally shared, and it is easy
          to miss — a closed tab at the last question, or a projector unplugged
          the moment the scores land. This is the second chance. */}
      {session.status === "ended" && results.length > 0 && (
        <section className="panel">
          <h3 className="settings-title">{t("rep.podiumSharing")}</h3>
          <ShareResult pin={session.pin} initialToken={session.shareToken} />
        </section>
      )}

      {hardest && hardest.correctPct < 50 && (
        <div className="notice warn">
          {t("rep.hardest", {
            pct: hardest.correctPct,
            prompt: hardest.prompt,
          })}
        </div>
      )}

      <section className="panel">
        <h3 className="settings-title">{t("rep.finalStandings")}</h3>
        <table className="report-table">
          <thead>
            <tr>
              <th>{t("rep.col.rank")}</th>
              <th>{t("rep.col.nickname")}</th>
              <th>{t("rep.col.correct")}</th>
              <th>{t("rep.col.score")}</th>
            </tr>
          </thead>
          <tbody>
            {results.map((r) => (
              <tr key={r.playerId}>
                <td>{r.rank}</td>
                <td>{r.nickname}</td>
                <td>
                  {r.correctCount}/{questions.length}
                </td>
                <td>
                  <strong>{r.score.toLocaleString()}</strong>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="panel">
        <h3 className="settings-title">{t("rep.breakdown")}</h3>
        <div className="stack">
          {questions.map((q) => (
            <div key={q.questionId} className="qstat">
              <div className="qstat-head">
                <span className="q-badge">Q{q.index + 1}</span>
                <span className="qstat-prompt">{q.prompt}</span>
                <span className={`qstat-pct${q.correctPct < 50 ? " low" : ""}`}>
                  {q.correctPct}%
                </span>
              </div>
              <div className="qstat-bar">
                <div
                  className={`qstat-fill${q.correctPct < 50 ? " low" : ""}`}
                  style={{ width: `${q.correctPct}%` }}
                />
              </div>
              <span className="muted">
                {t("rep.qstat", {
                  correct: q.correct,
                  answered: q.answered,
                  points: q.averagePoints.toLocaleString(),
                })}
              </span>
            </div>
          ))}
        </div>
      </section>

      <button className="btn green lg" onClick={exportCsv}>
        {t("rep.exportCsv")}
      </button>
    </div>
  );
}
