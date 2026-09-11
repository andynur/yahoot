import { useEffect, useMemo, useRef, useState } from "react";
import type { QuestionKind } from "@shared/protocol";
import {
  DEFAULT_THEME,
  isYouTubeUrl,
  THEME_PRESETS,
  type QuizTheme,
  type ThemePreset,
} from "@shared/wire";
import {
  api,
  blankQuestion,
  type QuestionDraft,
  type QuizDetail,
  type QuizSummary,
  type TeacherStats,
} from "../api";
import { Media } from "../components/Media";
import { Shape } from "../components/Shape";
import { CSV_TEMPLATE, questionsFromCsv } from "../csv";
import { downloadText } from "../download";
import { formatWhen } from "../format";
import { confirmDialog } from "../components/Dialog";
import { LanguageToggle } from "../components/LanguageToggle";
import { usePlural, useT } from "../i18n";
import { downscaleImage, formatBytes } from "../image";
import { hostPath, navigate, parseHostRoute, usePath } from "../router";
import { THEME_LABEL, THEME_SWATCH, useQuizTheme } from "../theme";
import { Reports } from "./Reports";

/**
 * The teacher's area, dispatched from the URL rather than from local state.
 *
 * See `parseHostRoute` — every view here has an address, so a refresh in the
 * middle of writing a question keeps the question.
 */
export function Dashboard({
  onHost,
  onLogout,
}: {
  onHost: (pin: string, quizTitle: string) => void;
  onLogout: () => void;
}) {
  const route = parseHostRoute(usePath());

  if (route.view === "reports" || route.view === "report") {
    return (
      <Reports
        sessionId={route.view === "report" ? route.id : null}
        onBack={() => navigate(hostPath.list)}
      />
    );
  }

  if (route.view === "new" || route.view === "edit") {
    return (
      <QuizEditorPage
        quizId={route.view === "edit" ? route.id : null}
        onDone={() => navigate(hostPath.list)}
      />
    );
  }

  return <QuizList onHost={onHost} onLogout={onLogout} />;
}

type SortKey = "newest" | "oldest" | "most" | "fewest";

/**
 * The orderings offered above the quiz list.
 *
 * "Newest" is by `updated_at`, not creation: it is the date each row displays,
 * and a list whose order disagrees with the dates printed on it reads as a bug.
 * A brand-new quiz has the two timestamps equal anyway.
 */
const SORTS: Record<SortKey, (a: QuizSummary, b: QuizSummary) => number> = {
  newest: (a, b) => b.updated_at.localeCompare(a.updated_at),
  oldest: (a, b) => a.updated_at.localeCompare(b.updated_at),
  most: (a, b) => b.question_count - a.question_count,
  fewest: (a, b) => a.question_count - b.question_count,
};

/**
 * Running totals across everything this teacher has ever hosted.
 *
 * Four counts and a date — deliberately not a chart. There is no series here to
 * compare and no shape to a single number, so a plot would be decoration; the
 * numbers are the visualisation. The emoji stand in for the column headings a
 * four-item row has no space for, and the values wear ink colours rather than
 * accent ones, so nothing here reads as a status the teacher has to act on.
 */
function StatRow({ stats }: { stats: TeacherStats | null }) {
  const t = useT();

  // A brand-new teacher gets four zeros, which is a wall of nothing above the
  // one thing they came here to do. Hidden only once the numbers have actually
  // arrived and are all zero — while they are still loading the tiles stay put,
  // so an established dashboard never reflows under the cursor.
  if (stats && stats.quizzes === 0 && stats.gamesPlayed === 0) return null;

  // Rendered even before the numbers land, so the page does not jump when they
  // do — a dashboard that reflows under the cursor loses a click.
  const tiles = [
    { icon: "📚", label: t("stats.quizzes"), value: stats?.quizzes },
    { icon: "🎮", label: t("stats.games"), value: stats?.gamesPlayed },
    { icon: "👥", label: t("stats.players"), value: stats?.playerEntries },
    { icon: "🏆", label: t("stats.biggest"), value: stats?.biggestClass },
  ];

  return (
    <section className="stat-row" aria-label={t("stats.label")}>
      {tiles.map((t) => (
        <div key={t.label} className="stat-tile">
          <span className="stat-icon" aria-hidden="true">
            {t.icon}
          </span>
          <span className="stat-value">
            {t.value === undefined ? "—" : t.value.toLocaleString()}
          </span>
          <span className="stat-label">{t.label}</span>
        </div>
      ))}
    </section>
  );
}

/**
 * Loads the quiz named in the URL, then hands it to the editor.
 *
 * The list used to fetch the quiz and pass the object into component state,
 * which is exactly what a reload destroyed. The id in the path is the durable
 * part, so the editor route re-fetches from it.
 */
function QuizEditorPage({
  quizId,
  onDone,
}: {
  quizId: string | null;
  onDone: () => void;
}) {
  const t = useT();
  const [quiz, setQuiz] = useState<QuizDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!quizId) return;
    let cancelled = false;
    setQuiz(null);
    api
      .getQuiz(quizId)
      .then((r) => !cancelled && setQuiz(r.quiz))
      .catch(
        (e) =>
          !cancelled &&
          setError(e instanceof Error ? e.message : "could not load the quiz"),
      );
    return () => {
      cancelled = true;
    };
  }, [quizId]);

  if (error) {
    return (
      <div className="screen">
        <header className="row between">
          <h1 className="brand sm">{t("ed.quiz")}</h1>
          <button className="link" onClick={onDone}>
            {t("rep.backToQuizzes")}
          </button>
        </header>
        <p className="notice warn">{error}</p>
      </div>
    );
  }

  if (quizId && !quiz) {
    return (
      <div className="screen center">
        <p className="on-purple big dots">{t("ed.loadingQuiz")}</p>
      </div>
    );
  }

  return <QuizEditor initial={quiz} onDone={onDone} onCancel={onDone} />;
}

function QuizList({
  onHost,
  onLogout,
}: {
  onHost: (pin: string, quizTitle: string) => void;
  onLogout: () => void;
}) {
  const t = useT();
  const plural = usePlural();
  const [quizzes, setQuizzes] = useState<QuizSummary[] | null>(null);
  const [stats, setStats] = useState<TeacherStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  /*
   * Search, sort and paging all happen here rather than on the server.
   *
   * A teacher owns tens of quizzes, not thousands, and the list endpoint
   * already returns the lot — so filtering in the browser is instant, costs no
   * round trip per keystroke, and needs no loading state. If a teacher ever has
   * enough quizzes for this to strain, the fix is a paged endpoint, not a
   * spinner on every letter typed.
   */
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortKey>("newest");
  const [pageSize, setPageSize] = useState(5);
  const [page, setPage] = useState(1);

  const load = async () => {
    setError(null);
    try {
      setQuizzes((await api.listQuizzes()).quizzes);
    } catch (err) {
      setError(err instanceof Error ? err.message : "failed to load quizzes");
    }
  };

  useEffect(() => {
    void load();
    // Separate from the quiz list on purpose: totals are nice to have, and a
    // failure to count them must not stop a teacher hosting a lesson.
    api
      .stats()
      .then(setStats)
      .catch(() => {});
  }, []);

  const matched = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const list = (quizzes ?? []).filter((q) =>
      needle ? q.title.toLowerCase().includes(needle) : true,
    );
    return [...list].sort(SORTS[sort]);
  }, [quizzes, query, sort]);

  const pageCount = Math.max(1, Math.ceil(matched.length / pageSize));
  // A filter that shrinks the list can strand the reader on a page that no
  // longer exists; clamp on render rather than trying to catch every change.
  const current = Math.min(page, pageCount);
  const visible = matched.slice((current - 1) * pageSize, current * pageSize);

  return (
    <div className="screen">
      <header className="row between">
        <h1 className="brand sm">
          <span className="k">Y</span> {t("dash.title")}
        </h1>
        <div className="row">
          <LanguageToggle />
          <button className="link" onClick={() => navigate(hostPath.reports)}>
            {t("dash.reports")}
          </button>
          <button className="link" onClick={onLogout}>
            {t("dash.signOut")}
          </button>
        </div>
      </header>

      <StatRow stats={stats} />

      {error && <p className="notice warn">{error}</p>}

      {/*
        The list gets a heading and the "new quiz" button, rather than a line of
        prose telling a teacher what a dashboard is for. The button lives up here
        because it is the only action on this page that is not attached to a row
        — at the bottom it sat below however many quizzes the page was showing.
      */}
      {quizzes && quizzes.length > 0 && (
        <div className="section-head">
          <div className="section-heading">
            <h2 className="section-title">
              <span aria-hidden="true">📚</span> {t("dash.yourQuizzes")}
              <span className="section-count">{quizzes.length}</span>
            </h2>
            {stats?.lastPlayed && (
              <p className="section-last-game">
                {t("stats.lastGame", { when: formatWhen(stats.lastPlayed) })}
              </p>
            )}
          </div>
          <button className="btn green" onClick={() => navigate(hostPath.new)}>
            {t("dash.newQuiz")}
          </button>
        </div>
      )}

      {quizzes && quizzes.length > 0 && (
        <div className="list-controls">
          <input
            className="input search"
            type="search"
            placeholder={t("dash.search")}
            aria-label={t("dash.searchLabel")}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPage(1);
            }}
          />
          <label className="control">
            <span className="control-label">{t("dash.sort")}</span>
            <select
              className="input select"
              value={sort}
              onChange={(e) => {
                setSort(e.target.value as SortKey);
                setPage(1);
              }}
            >
              <option value="newest">{t("dash.sort.newest")}</option>
              <option value="oldest">{t("dash.sort.oldest")}</option>
              <option value="most">{t("dash.sort.most")}</option>
              <option value="fewest">{t("dash.sort.fewest")}</option>
            </select>
          </label>
          <label className="control">
            <span className="control-label">{t("dash.show")}</span>
            <select
              className="input select"
              value={pageSize}
              onChange={(e) => {
                setPageSize(Number(e.target.value));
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

      <div className="quiz-list">
        {quizzes?.length === 0 && (
          <div className="panel empty-quizzes">
            <span className="empty-emoji" aria-hidden="true">
              🎬
            </span>
            <strong className="empty-title">{t("dash.emptyTitle")}</strong>
            <p className="empty-body">{t("dash.empty")}</p>
            <button
              className="btn green lg"
              onClick={() => navigate(hostPath.new)}
            >
              {t("dash.newQuiz")}
            </button>
          </div>
        )}
        {quizzes && quizzes.length > 0 && matched.length === 0 && (
          <p className="on-purple">
            {t("dash.noMatch", { query: query.trim() })}
          </p>
        )}
        {visible.map((q) => (
          <div key={q.id} className="quiz-row">
            {/*
              The badge is the quiz's own showcase colour, not decoration: it is
              what the class will see on the projector, so the list looks like
              the thing it launches.
            */}
            <span
              className="quiz-badge"
              style={{ background: THEME_SWATCH[q.theme.preset] }}
              aria-hidden="true"
            >
              {q.title.trim().charAt(0).toUpperCase() || "?"}
            </span>
            <div className="quiz-row-main">
              <strong>{q.title}</strong>
              <span className="session-meta">
                <span className="meta-item">
                  📝 {q.question_count}{" "}
                  {plural(
                    q.question_count,
                    "common.question_one",
                    "common.question_other",
                  )}
                </span>
                <span className="meta-item">
                  🕒 {t("dash.updated", { when: formatWhen(q.updated_at) })}
                </span>
              </span>
            </div>
            <div className="row">
              <button
                className="btn ghost on-paper"
                disabled={busyId === q.id}
                onClick={() => navigate(hostPath.edit(q.id))}
              >
                {t("dash.edit")}
              </button>
              <button
                className="btn green"
                disabled={busyId === q.id || q.question_count === 0}
                onClick={async () => {
                  setBusyId(q.id);
                  setError(null);
                  try {
                    const g = await api.createGame(q.id);
                    onHost(g.pin, g.quizTitle);
                  } catch (err) {
                    setError(
                      err instanceof Error ? err.message : "could not start",
                    );
                  } finally {
                    setBusyId(null);
                  }
                }}
              >
                {t("dash.host")}
              </button>
              <button
                className="btn dark"
                disabled={busyId === q.id}
                onClick={async () => {
                  const ok = await confirmDialog({
                    emoji: "🗑️",
                    title: t("dialog.deleteQuiz.title"),
                    body: t("dialog.deleteQuiz.body", { title: q.title }),
                    confirmLabel: t("dialog.deleteQuiz.confirm"),
                    danger: true,
                  });
                  if (!ok) return;
                  setBusyId(q.id);
                  try {
                    await api.deleteQuiz(q.id);
                    await load();
                  } catch (err) {
                    setError(
                      err instanceof Error ? err.message : "delete failed",
                    );
                  } finally {
                    setBusyId(null);
                  }
                }}
              >
                {t("common.delete")}
              </button>
            </div>
          </div>
        ))}
      </div>

      {matched.length > pageSize && (
        <nav className="pager" aria-label={t("dash.pagesLabel")}>
          <button
            className="btn ghost sm"
            disabled={current <= 1}
            onClick={() => setPage(current - 1)}
          >
            {t("dash.prev")}
          </button>
          <span className="pager-count">
            {t("dash.range", {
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
            {t("dash.next")}
          </button>
        </nav>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Editor
// ---------------------------------------------------------------------------

function QuizEditor({
  initial,
  onDone,
  onCancel,
}: {
  initial: QuizDetail | null;
  onDone: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [title, setTitle] = useState(initial?.title ?? "");
  const [defaultTime, setDefaultTime] = useState(
    initial?.defaultTimeLimitSeconds ?? 20,
  );
  const [defaultPoints, setDefaultPoints] = useState(
    initial?.defaultMaxPoints ?? 1000,
  );
  const [theme, setTheme] = useState<QuizTheme>(
    initial?.theme ?? DEFAULT_THEME,
  );
  const [questions, setQuestions] = useState<QuestionDraft[]>(
    initial?.questions.length ? initial.questions : [blankQuestion()],
  );
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [importNote, setImportNote] = useState<string[] | null>(null);
  const csvRef = useRef<HTMLInputElement>(null);

  // The editor page wears the quiz's own backdrop, so picking a theme is its
  // own preview — no separate swatch box needed.
  useQuizTheme(theme);

  const patch = (i: number, next: QuestionDraft) =>
    setQuestions((qs) => qs.map((q, idx) => (idx === i ? next : q)));

  const addQuestion = (kind: QuestionKind) =>
    setQuestions((qs) => [
      ...qs,
      blankQuestion(kind, {
        timeLimitSeconds: defaultTime,
        maxPoints: defaultPoints,
      }),
    ]);

  const move = (i: number, dir: -1 | 1) =>
    setQuestions((qs) => {
      const j = i + dir;
      if (j < 0 || j >= qs.length) return qs;
      const copy = [...qs];
      [copy[i], copy[j]] = [copy[j]!, copy[i]!];
      return copy;
    });

  const validate = (): string | null => {
    if (!title.trim()) return "Give the quiz a title.";
    if (questions.length === 0) return "Add at least one question.";
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i]!;
      const n = i + 1;
      if (!q.prompt.trim()) return `Question ${n}: the prompt is empty.`;
      const filled = q.choices.map((c) => c.trim());
      if (q.kind === "multiple_choice" && filled.filter(Boolean).length < 2)
        return `Question ${n}: needs at least two answers.`;
      if (!filled[q.correctIndex])
        return `Question ${n}: mark which answer is correct.`;
      if (q.media.kind !== "none" && !q.media.url.trim())
        return `Question ${n}: add the ${q.media.kind} URL or remove the media.`;
    }
    return null;
  };

  const save = async () => {
    const problem = validate();
    if (problem) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError(null);

    // drop empty trailing choices for multiple-choice questions
    const payload = {
      title: title.trim(),
      defaultTimeLimitSeconds: defaultTime,
      defaultMaxPoints: defaultPoints,
      theme,
      questions: questions.map((q) => ({
        ...q,
        prompt: q.prompt.trim(),
        choices:
          q.kind === "true_false"
            ? ["True", "False"]
            : q.choices.map((c) => c.trim()).filter(Boolean),
      })),
    };

    try {
      if (initial) await api.updateQuiz(initial.id, payload);
      else await api.createQuiz(payload);
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "save failed");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="screen">
      <header className="row between">
        <h1 className="brand sm">
          {initial ? t("ed.editQuiz") : t("ed.newQuiz")}
        </h1>
        <button className="link" onClick={onCancel}>
          {t("common.cancel")}
        </button>
      </header>

      <input
        className="input title-input"
        placeholder={t("ed.quizTitle")}
        value={title}
        maxLength={200}
        onChange={(e) => setTitle(e.target.value)}
      />

      {/*
        Importing is the first thing a teacher with a spreadsheet wants, and it
        replaces the whole form below — so it sits above the form, not buried
        under twenty question cards where they would only find it after typing
        them by hand.
      */}
      <section className="panel csv-bar">
        <div className="csv-bar-copy">
          <span className="csv-bar-icon" aria-hidden="true">
            📊
          </span>
          <span className="csv-bar-text">
            <strong className="csv-bar-title">{t("ed.csvBarTitle")}</strong>
            <span className="csv-bar-hint">{t("ed.csvBarHint")}</span>
          </span>
        </div>

        <div className="row wrap csv-bar-actions">
          <button
            className="btn green"
            type="button"
            onClick={() => csvRef.current?.click()}
          >
            {t("ed.importCsv")}
          </button>
          <button
            className="btn ghost on-paper"
            type="button"
            onClick={() => downloadText("quiz-template.csv", CSV_TEMPLATE)}
          >
            {t("ed.csvTemplate")}
          </button>
        </div>

        <input
          ref={csvRef}
          type="file"
          accept=".csv,text/csv"
          hidden
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (!file) return;
            const { questions: imported, errors } = questionsFromCsv(
              await file.text(),
              {
                timeLimitSeconds: defaultTime,
                maxPoints: defaultPoints,
              },
            );
            if (imported.length) {
              // append rather than replace — never destroy existing work
              setQuestions((qs) => {
                const blank =
                  qs.length === 1 && !qs[0]!.prompt.trim() ? [] : qs;
                return [...blank, ...imported];
              });
            }
            setImportNote([
              imported.length
                ? t(
                    imported.length === 1
                      ? "ed.imported_one"
                      : "ed.imported_other",
                    { count: imported.length },
                  )
                : t("ed.importedNone"),
              ...errors,
            ]);
          }}
        />

        {importNote && (
          <div className="import-note">
            {importNote.map((line, i) => (
              <div key={i}>{line}</div>
            ))}
            <button className="link" onClick={() => setImportNote(null)}>
              {t("ed.dismiss")}
            </button>
          </div>
        )}
      </section>

      <QuizSettings
        defaultTime={defaultTime}
        defaultPoints={defaultPoints}
        theme={theme}
        questionCount={questions.length}
        onTime={setDefaultTime}
        onPoints={setDefaultPoints}
        onTheme={setTheme}
        onApplyToAll={() =>
          setQuestions((qs) =>
            qs.map((q) => ({
              ...q,
              timeLimitSeconds: defaultTime,
              maxPoints: defaultPoints,
            })),
          )
        }
      />

      {questions.map((q, i) => (
        <QuestionCard
          key={i}
          index={i}
          total={questions.length}
          value={q}
          onChange={(next) => patch(i, next)}
          onRemove={() =>
            setQuestions((qs) => qs.filter((_, idx) => idx !== i))
          }
          onMove={(dir) => move(i, dir)}
        />
      ))}

      <div className="add-question-row">
        <button
          className="add-tile mc"
          type="button"
          onClick={() => addQuestion("multiple_choice")}
        >
          <span className="add-tile-icon" aria-hidden="true">
            🔤
          </span>
          <span className="add-tile-text">
            <span className="add-tile-label">{t("ed.addMultiple")}</span>
            <span className="add-tile-hint">{t("ed.addMultipleHint")}</span>
          </span>
          <span className="add-tile-plus" aria-hidden="true">
            +
          </span>
        </button>
        <button
          className="add-tile tf"
          type="button"
          onClick={() => addQuestion("true_false")}
        >
          <span className="add-tile-icon" aria-hidden="true">
            ⚖️
          </span>
          <span className="add-tile-text">
            <span className="add-tile-label">{t("ed.addTrueFalse")}</span>
            <span className="add-tile-hint">{t("ed.addTrueFalseHint")}</span>
          </span>
          <span className="add-tile-plus" aria-hidden="true">
            +
          </span>
        </button>
      </div>

      {error && <p className="notice warn">{error}</p>}

      <div className="row wrap editor-actions">
        <button className="btn green lg" onClick={save} disabled={saving}>
          {saving
            ? t("common.saving")
            : initial
              ? t("ed.saveChanges")
              : t("ed.createQuiz")}
        </button>
        <button className="btn dark lg" onClick={onCancel} disabled={saving}>
          {t("ed.discard")}
        </button>
      </div>
    </div>
  );
}

/**
 * Quiz-wide settings: the default question timer/points and the backdrop shown
 * on the projector. The timer here is a *default* — each question keeps its own
 * value (that's what the engine reads), so "Apply to all" is an explicit action
 * rather than a silent overwrite.
 */
function QuizSettings({
  defaultTime,
  defaultPoints,
  theme,
  questionCount,
  onTime,
  onPoints,
  onTheme,
  onApplyToAll,
}: {
  defaultTime: number;
  defaultPoints: number;
  theme: QuizTheme;
  questionCount: number;
  onTime: (n: number) => void;
  onPoints: (n: number) => void;
  onTheme: (t: QuizTheme) => void;
  onApplyToAll: () => void;
}) {
  const t = useT();
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [applied, setApplied] = useState(false);

  return (
    <section className="panel quiz-settings">
      <h3 className="settings-title">{t("ed.settings")}</h3>

      <div className="row wrap q-meta">
        <label className="field">
          <span className="label">{t("ed.defaultTime")}</span>
          <input
            className="input sm"
            type="number"
            min={5}
            max={120}
            value={defaultTime}
            onChange={(e) => onTime(clampInt(e.target.value, 5, 120, 20))}
          />
        </label>
        <label className="field">
          <span className="label">{t("ed.defaultPoints")}</span>
          <input
            className="input sm"
            type="number"
            min={100}
            max={5000}
            step={100}
            value={defaultPoints}
            onChange={(e) =>
              onPoints(clampInt(e.target.value, 100, 5000, 1000))
            }
          />
        </label>
        <label className="field">
          <span className="label">&nbsp;</span>
          <button
            className="btn ghost on-paper"
            type="button"
            onClick={() => {
              onApplyToAll();
              setApplied(true);
              setTimeout(() => setApplied(false), 1800);
            }}
          >
            {applied
              ? `✓ Applied to ${questionCount}`
              : `Apply to all ${questionCount} questions`}
          </button>
        </label>
      </div>

      <div className="stack sm-gap">
        <span className="label">{t("ed.background")}</span>
        <div className="theme-grid">
          {THEME_PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              className={`theme-chip${theme.preset === preset ? " on" : ""}`}
              style={{ background: THEME_SWATCH[preset] }}
              onClick={() =>
                onTheme({ ...theme, preset: preset as ThemePreset })
              }
              aria-pressed={theme.preset === preset}
            >
              <span>{THEME_LABEL[preset]}</span>
            </button>
          ))}
        </div>

        <div className="row wrap">
          <button
            className="btn ghost on-paper"
            type="button"
            disabled={uploading}
            onClick={() => fileRef.current?.click()}
          >
            {uploading ? "Uploading…" : "Upload background image"}
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            hidden
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              setUploading(true);
              try {
                const { file: shrunk } = await downscaleImage(file, 1920);
                const { url } = await api.uploadImage(shrunk);
                onTheme({ ...theme, image: url });
              } finally {
                setUploading(false);
              }
            }}
          />
          <input
            className="input"
            placeholder={t("ed.pasteImageUrl")}
            value={theme.image ?? ""}
            onChange={(e) =>
              onTheme({ ...theme, image: e.target.value || undefined })
            }
          />
          {theme.image && (
            <button
              className="icon-btn danger"
              type="button"
              aria-label={t("ed.removeBackground")}
              onClick={() => onTheme({ preset: theme.preset })}
            >
              ✕
            </button>
          )}
        </div>

        <p className="muted theme-hint">
          The page behind this panel is showing the backdrop live — that's
          exactly what the projector will look like.
        </p>
      </div>
    </section>
  );
}

const CHOICE_COLORS = ["red", "blue", "gold", "green", "star", "plum"];

function QuestionCard({
  index,
  total,
  value,
  onChange,
  onRemove,
  onMove,
}: {
  index: number;
  total: number;
  value: QuestionDraft;
  onChange: (next: QuestionDraft) => void;
  onRemove: () => void;
  onMove: (dir: -1 | 1) => void;
}) {
  const t = useT();
  const q = value;

  const setKind = (kind: QuestionKind) => {
    if (kind === q.kind) return;
    onChange(
      kind === "true_false"
        ? { ...q, kind, choices: ["True", "False"], correctIndex: 0 }
        : {
            ...q,
            kind,
            choices: [q.choices[0] ?? "", q.choices[1] ?? "", "", ""],
            correctIndex: 0,
          },
    );
  };

  const setChoice = (i: number, text: string) =>
    onChange({
      ...q,
      choices: q.choices.map((c, idx) => (idx === i ? text : c)),
    });

  return (
    <section className="panel q-card">
      <div className="row between q-card-head">
        <span className="q-badge">Q{index + 1}</span>
        <div className="seg">
          <button
            className={q.kind === "multiple_choice" ? "on" : ""}
            onClick={() => setKind("multiple_choice")}
          >
            ABCD
          </button>
          <button
            className={q.kind === "true_false" ? "on" : ""}
            onClick={() => setKind("true_false")}
          >
            True / False
          </button>
        </div>
        <div className="row">
          <button
            className="icon-btn"
            disabled={index === 0}
            onClick={() => onMove(-1)}
            aria-label={t("ed.moveUp")}
          >
            ↑
          </button>
          <button
            className="icon-btn"
            disabled={index === total - 1}
            onClick={() => onMove(1)}
            aria-label={t("ed.moveDown")}
          >
            ↓
          </button>
          <button
            className="icon-btn danger"
            disabled={total === 1}
            onClick={onRemove}
            aria-label={t("ed.deleteQuestion")}
          >
            ✕
          </button>
        </div>
      </div>

      <textarea
        className="input q-prompt-input"
        placeholder={t("ed.typeQuestion")}
        rows={2}
        maxLength={500}
        value={q.prompt}
        onChange={(e) => onChange({ ...q, prompt: e.target.value })}
      />

      <MediaEditor
        media={q.media}
        onChange={(media) => onChange({ ...q, media })}
      />

      <div className="choice-grid">
        {q.choices.map((choice, i) => {
          const disabled = q.kind === "true_false";
          return (
            <div
              key={i}
              className={`choice-row c-${CHOICE_COLORS[i]}${
                q.correctIndex === i ? " correct" : ""
              }`}
            >
              <span className="choice-shape">
                <Shape index={i} size={22} />
              </span>
              <input
                className="choice-input"
                placeholder={t("ed.answerN", { n: i + 1 })}
                value={choice}
                disabled={disabled}
                maxLength={200}
                onChange={(e) => setChoice(i, e.target.value)}
              />
              <label className="choice-correct" title={t("ed.correctAnswer")}>
                <input
                  type="radio"
                  name={`correct-${index}`}
                  checked={q.correctIndex === i}
                  onChange={() => onChange({ ...q, correctIndex: i })}
                />
              </label>
              {q.kind === "multiple_choice" && q.choices.length > 2 && (
                <button
                  className="icon-btn"
                  onClick={() =>
                    onChange({
                      ...q,
                      choices: q.choices.filter((_, idx) => idx !== i),
                      correctIndex:
                        q.correctIndex >= i && q.correctIndex > 0
                          ? q.correctIndex - 1
                          : q.correctIndex,
                    })
                  }
                  aria-label={t("ed.removeAnswer")}
                >
                  −
                </button>
              )}
            </div>
          );
        })}
        {q.kind === "multiple_choice" && q.choices.length < 6 && (
          <button
            className="btn ghost on-paper add-choice"
            onClick={() => onChange({ ...q, choices: [...q.choices, ""] })}
          >
            + Add answer
          </button>
        )}
      </div>

      <div className="row wrap q-meta">
        <label className="field">
          <span className="label">{t("ed.time")}</span>
          <input
            className="input sm"
            type="number"
            min={5}
            max={120}
            value={q.timeLimitSeconds}
            onChange={(e) =>
              onChange({
                ...q,
                timeLimitSeconds: clampInt(e.target.value, 5, 120, 20),
              })
            }
          />
        </label>
        <label className="field">
          <span className="label">{t("ed.points")}</span>
          <input
            className="input sm"
            type="number"
            min={100}
            max={5000}
            step={100}
            value={q.maxPoints}
            onChange={(e) =>
              onChange({
                ...q,
                maxPoints: clampInt(e.target.value, 100, 5000, 1000),
              })
            }
          />
        </label>
      </div>
    </section>
  );
}

function MediaEditor({
  media,
  onChange,
}: {
  media: QuestionDraft["media"];
  onChange: (m: QuestionDraft["media"]) => void;
}) {
  const t = useT();
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const url = media.kind === "none" ? "" : media.url;

  return (
    <div className="media-editor">
      <div className="seg">
        <button
          className={media.kind === "none" ? "on" : ""}
          onClick={() => onChange({ kind: "none" })}
        >
          No media
        </button>
        <button
          className={media.kind === "image" ? "on" : ""}
          onClick={() => onChange({ kind: "image", url })}
        >
          Image
        </button>
        <button
          className={media.kind === "video" ? "on" : ""}
          onClick={() => onChange({ kind: "video", url })}
        >
          YouTube
        </button>
      </div>

      {media.kind === "image" && (
        <div className="stack sm-gap">
          <div className="row wrap">
            <button
              className="btn ghost on-paper"
              disabled={uploading}
              onClick={() => fileRef.current?.click()}
            >
              {uploading ? "Uploading…" : "Upload image"}
            </button>
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              hidden
              onChange={async (e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (!file) return;
                setUploading(true);
                setUploadError(null);
                try {
                  // Shrink before sending: this picture is downloaded by every
                  // student, so the saving is multiplied by the class size.
                  const { file: shrunk, originalBytes } =
                    await downscaleImage(file);
                  const { url: uploadedUrl, bytes } =
                    await api.uploadImage(shrunk);
                  onChange({ kind: "image", url: uploadedUrl });
                  // The server re-encodes too, so report what it actually
                  // stored — that is the size every student downloads.
                  setNote(
                    bytes < originalBytes
                      ? `Optimised ${formatBytes(originalBytes)} → ${formatBytes(bytes)}`
                      : null,
                  );
                } catch (err) {
                  setUploadError(
                    err instanceof Error ? err.message : "upload failed",
                  );
                } finally {
                  setUploading(false);
                }
              }}
            />
            <input
              className="input"
              placeholder={t("ed.pasteImageUrlShort")}
              value={url}
              onChange={(e) => onChange({ kind: "image", url: e.target.value })}
            />
          </div>
          {uploadError && <p className="notice warn">{uploadError}</p>}
          {note && <p className="muted upload-note">{note}</p>}
        </div>
      )}

      {media.kind === "video" && (
        <div className="stack sm-gap">
          <input
            className="input"
            placeholder={t("ed.pasteYouTube")}
            value={url}
            onChange={(e) => onChange({ kind: "video", url: e.target.value })}
          />
          {url.trim() && !isYouTubeUrl(url) && (
            <p className="notice warn">
              Only YouTube links work here — the clip plays from YouTube, not
              from this server.
            </p>
          )}
        </div>
      )}

      {media.kind !== "none" && url.trim() && (
        <div className="media-preview">
          <Media media={media} size="phone" />
        </div>
      )}
    </div>
  );
}

function clampInt(
  raw: string,
  min: number,
  max: number,
  fallback: number,
): number {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
