import { useEffect, useState } from "react";
import { useQuestionOpen, useSecondsUntil } from "../hooks";
import { usePath } from "../router";
import { confirmDialog } from "../components/Dialog";
import { LanguageToggle } from "../components/LanguageToggle";
import { useT } from "../i18n";
import { api, getToken, setToken } from "../api";
import { Confetti } from "../components/Confetti";
import { FullscreenToggle } from "../components/FullscreenToggle";
import { Leaderboard } from "../components/Leaderboard";
import { Media } from "../components/Media";
import { Podium } from "../components/Podium";
import { ShareResult } from "../components/ShareResult";
import { FloatingReactions } from "../components/Reactions";
import { Footer } from "../components/Footer";
import { Shape, SHAPE_NAMES } from "../components/Shape";
import { SoundToggle } from "../components/SoundToggle";
import { Timer } from "../components/Timer";
import { useGameSocket } from "../useGameSocket";
import { useServerConfig } from "../useServerConfig";
import { useGameSound } from "../useGameSound";
import { useQuizTheme } from "../theme";
import { Dashboard } from "./Dashboard";

/** Answer colours, index-aligned with the shapes. */
const COLORS = ["red", "blue", "gold", "green", "star", "plum"];

/**
 * Baked to `true` by `bun run build:web`; undefined under `bun dev`.
 *
 * Read here rather than through config's SAME_ORIGIN because a cross-module
 * binding survives minification: the branch stayed in the bundle and shipped
 * the demo password as a readable string. Substituted in this module, the
 * comparison folds to a constant and the credentials are dropped entirely.
 */
declare const YAHOOT_SAME_ORIGIN: boolean | undefined;

export function Host() {
  const t = useT();
  const [token, setTok] = useState<string | null>(getToken());
  const [game, setGame] = useState<{ pin: string; quizTitle: string } | null>(
    null,
  );
  /*
   * Only the root of the teacher's area resumes into a live game.
   *
   * The sub-routes (/host/new, /host/quiz/<id>, /host/reports…) are pages a
   * teacher navigated to on purpose; dropping them into the projector view
   * because a game happens to be running would make those URLs unreachable
   * for the one person who needs them.
   */
  const atRoot = /^\/host\/?$/.test(usePath());

  // Until the server has been asked, we do not know whether a game is running.
  const [restoring, setRestoring] = useState(Boolean(token) && atRoot);

  /*
   * Rejoin the game already in progress.
   *
   * The PIN lives in React state, so a refresh — or the browser reloading a tab
   * it had discarded — used to drop the teacher on the dashboard, where hosting
   * again minted a *new* PIN while the class was still looking at the old one on
   * the wall. The server knows which session is live, so ask it rather than
   * trusting anything the tab remembered.
   */
  useEffect(() => {
    if (!token || !atRoot) return;
    let cancelled = false;
    api
      .activeGame()
      .then((res) => {
        if (cancelled || !res.game) return;
        setGame({ pin: res.game.pin, quizTitle: res.game.quizTitle });
      })
      .catch(() => {
        // An expired token or an offline server: fall through to the dashboard,
        // which surfaces the real error on its own first request.
      })
      .finally(() => {
        if (!cancelled) setRestoring(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token, atRoot]);

  if (!token) {
    return (
      <>
        <AuthForm
          onAuthed={(t) => {
            setToken(t);
            setTok(t);
          }}
        />
        <Footer />
      </>
    );
  }

  // Showing the dashboard first and then jumping into the game would flash the
  // quiz list at a projector; hold for the one request instead.
  if (restoring) {
    return (
      <div className="screen center">
        <p className="on-purple big dots">{t("host.resuming")}</p>
      </div>
    );
  }

  if (!game) {
    return (
      <Dashboard
        onHost={(pin, quizTitle) => setGame({ pin, quizTitle })}
        onLogout={() => {
          setToken(null);
          setTok(null);
        }}
      />
    );
  }

  return (
    <HostGame
      pin={game.pin}
      quizTitle={game.quizTitle}
      token={token}
      onExit={() => setGame(null)}
    />
  );
}

function AuthForm({ onAuthed }: { onAuthed: (token: string) => void }) {
  const t = useT();
  const { registrationEnabled } = useServerConfig();
  const [mode, setMode] = useState<"login" | "register">("login");
  // The seeded demo login saves typing under `bun dev`. A production build must
  // never prefill — nor even contain — a published credential pair on a real
  // sign-in form, so the test is written inline: substituted here it folds to a
  // constant and the literals are dropped. Behind a module-level `const` it did
  // not fold, and the password shipped as a readable string.
  const [email, setEmail] = useState(
    typeof YAHOOT_SAME_ORIGIN === "undefined" ? "demo@example.com" : "",
  );
  const [password, setPassword] = useState(
    typeof YAHOOT_SAME_ORIGIN === "undefined" ? "demo1234" : "",
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  return (
    <div className="screen center">
      <h1 className="brand">{t("auth.title")}</h1>
      <form
        className="card stack"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            const res =
              mode === "login"
                ? await api.login(email, password)
                : await api.register(email, password);
            onAuthed(res.token);
          } catch (err) {
            setError(err instanceof Error ? err.message : "failed");
          } finally {
            setBusy(false);
          }
        }}
      >
        <label className="label">{t("auth.email")}</label>
        <input
          className="input"
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <label className="label">{t("auth.password")}</label>
        <input
          className="input"
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        {error && <p className="notice warn">{error}</p>}
        <button className="btn dark block lg" type="submit" disabled={busy}>
          {mode === "login" ? t("auth.signIn") : t("auth.createAccount")}
        </button>
        {/* The server refuses /api/auth/register outright when sign-up is
            closed; dropping the toggle keeps the form from offering a path
            that can only end in a 403. */}
        {registrationEnabled && (
          <button
            type="button"
            className="btn ghost on-paper block"
            onClick={() => setMode(mode === "login" ? "register" : "login")}
          >
            {mode === "login" ? t("auth.needAccount") : t("auth.haveAccount")}
          </button>
        )}
      </form>
      {typeof YAHOOT_SAME_ORIGIN === "undefined" && (
        <p className="on-purple">
          Demo login works after <code>bun run db:seed</code>
        </p>
      )}

      <div className="auth-lang">
        <LanguageToggle />
      </div>
    </div>
  );
}

function HostGame({
  pin,
  quizTitle,
  token,
  onExit,
}: {
  pin: string;
  quizTitle: string;
  token: string;
  onExit: () => void;
}) {
  const t = useT();
  const game = useGameSocket({ pin, role: "host", token });
  useGameSound(game, "host");
  useQuizTheme(game.theme);
  const q = game.question;
  // The choices stay hidden until the server opens the question — see LEAD_IN_MS
  // in the engine. The class reads the prompt in that gap.
  const open = useQuestionOpen(q?.startsAt);
  const countdown = useSecondsUntil(q?.startsAt);
  const joinHost = `${window.location.host}/play`;
  const isLast = q ? q.index + 1 >= q.total : false;
  const tf = q?.kind === "true_false";

  // While a question is on screen the credit bar is hidden and its height goes
  // to the answers — see `.screen.stage.playing` in styles.css.
  const playing =
    game.state === "QUESTION_ACTIVE" ||
    game.state === "ANSWERS_LOCKED" ||
    game.state === "REVEAL";

  // `stage` locks the host screen to the viewport height: a projector can hand
  // us any resolution it likes, and nothing the class needs to read may fall
  // below the fold, because nobody can scroll a projected page.
  return (
    <div className={`screen stage${playing ? " playing" : ""}`}>
      <FloatingReactions items={game.reactions} />
      {game.state === "ENDED" && <Confetti />}
      <FullscreenToggle />
      <SoundToggle />

      <header className="row between">
        <strong className="on-purple">{quizTitle}</strong>
        {!game.connected && (
          <span className="pill warn">{t("host.reconnecting")}</span>
        )}
      </header>

      {/* No snapshot yet — normally a few milliseconds, but if the game ended
          while this page was loading there will never be one. Never leave the
          projector on a blank screen with no way off it. */}
      {game.state === null && (
        <div className="grow stack center fit">
          <p className="on-purple big dots">
            {game.connected ? t("host.loadingGame") : t("host.connecting")}
          </p>
          <button className="btn ghost lg" onClick={onExit}>
            {t("host.backToDashboard")}
          </button>
        </div>
      )}

      {game.state === "LOBBY" && (
        <div className="center grow stack fit">
          <div className="join-bar">
            {t("host.joinAt")} <strong>{joinHost}</strong>
          </div>
          <div className="pin-box">
            <div className="k-label">{t("host.gamePin")}</div>
            <div className="k-pin">{formatPin(pin)}</div>
          </div>
          <span className="pill">
            {t("host.playerCount", { count: game.playerCount })}
          </span>
          <div className="chips">
            {game.players.map((p) => (
              <span key={p.playerId} className="name-chip">
                <span className="avatar-chip">{p.avatar}</span>
                {p.nickname}
              </span>
            ))}
          </div>
          <div className="row wrap" style={{ justifyContent: "center" }}>
            <button
              className="btn green lg"
              disabled={game.playerCount === 0}
              onClick={() => game.send({ type: "HOST_START_QUESTION", pin })}
            >
              {t("host.start")}
            </button>
            {/* The only way out of a lobby: the machine ends a game by playing
                it, and the host page now resumes into this one on every load. */}
            <button
              className="btn ghost lg"
              onClick={async () => {
                const ok = await confirmDialog({
                  emoji: "🚪",
                  title: t("dialog.closeGame.title"),
                  body: t("dialog.closeGame.body"),
                  confirmLabel: t("dialog.closeGame.confirm"),
                  danger: true,
                });
                if (!ok) return;
                await api.closeGame(pin).catch(() => {});
                onExit();
              }}
            >
              {t("host.closeGame")}
            </button>
          </div>
        </div>
      )}

      {game.state === "QUESTION_ACTIVE" && q && (
        <div className="grow stack fit">
          <div className="q-header">
            <span className="q-counter">
              {q.index + 1} / {q.total}
            </span>
            {tf && <span className="kind-tag">{t("host.trueFalse")}</span>}
            {open ? (
              game.questionShownAt && (
                <Timer deadline={q.deadline} shownAt={q.startsAt} />
              )
            ) : (
              <span className="lead-in-count">{countdown}</span>
            )}
          </div>
          <p className="q-prompt">{q.prompt}</p>
          <Media media={q.media} />
          {open ? (
            <>
              <span className="answer-count">
                {t("host.answered", { count: game.answerCount })}
              </span>
              <div className={`answers${tf ? " tf" : ""}`}>
                {q.choices.map((choice, i) => (
                  <div key={i} className={`answer a${i}`}>
                    <span className="shape">
                      <Shape index={i} />
                    </span>
                    {choice}
                  </div>
                ))}
              </div>
            </>
          ) : (
            <span className="answer-count lead-in">{t("host.getReady")}</span>
          )}
        </div>
      )}

      {/* Between the timer running out and the scores landing. Brief in normal
          play, but a reconnecting projector can arrive inside it — and with no
          branch of its own it used to render an empty purple screen. */}
      {game.state === "ANSWERS_LOCKED" && (
        <div className="grow stack center fit">
          <h2 className="huge on-purple">{t("host.timesUp")}</h2>
          <p className="on-purple big dots">{t("host.scoring")}</p>
        </div>
      )}

      {game.state === "REVEAL" && q && (
        <div className="grow stack fit">
          <p className="q-prompt">{q.prompt}</p>
          {game.reveal && (
            <div className="tally">
              {q.choices.map((choice, i) => {
                const count = game.reveal!.tally[i] ?? 0;
                const max = Math.max(1, ...game.reveal!.tally);
                const correct = i === game.reveal!.correctIndex;
                return (
                  <div
                    key={i}
                    className={`tally-col${correct ? " correct" : ""}`}
                  >
                    <div className="cap">
                      {count}
                      {correct ? " ✓" : ""}
                    </div>
                    <div
                      className="tally-bar"
                      style={{
                        // Percent, not px: the column is as tall as the space the
                        // stage has left, so the chart fits any projector.
                        height: `${8 + (count / max) * 84}%`,
                        background: `var(--${COLORS[i]})`,
                      }}
                    />
                    <div
                      className={`shape-badge a${i}`}
                      style={{ background: `var(--${COLORS[i]})` }}
                      title={SHAPE_NAMES[i]}
                    >
                      <Shape index={i} size={20} />
                    </div>
                    <div className="tally-label">{choice}</div>
                  </div>
                );
              })}
            </div>
          )}
          {/* Always reachable, tally or not: the host must be able to move the
              game on even if this screen arrived without the reveal data. */}
          <button
            className="btn green lg"
            onClick={() => game.send({ type: "HOST_NEXT", pin })}
          >
            {t("host.toScoreboard")}
          </button>
        </div>
      )}

      {game.state === "LEADERBOARD" && (
        <div className="grow stack center fit">
          <h2 className="huge on-purple">{t("host.scoreboard")}</h2>
          <Leaderboard rows={game.leaderboard} limit={5} />
          <div className="row wrap" style={{ justifyContent: "center" }}>
            {!isLast && (
              <button
                className="btn green lg"
                onClick={() => game.send({ type: "HOST_START_QUESTION", pin })}
              >
                {t("host.nextQuestion")}
              </button>
            )}
            <button
              className="btn ghost lg"
              onClick={() => game.send({ type: "HOST_NEXT", pin })}
            >
              {isLast ? t("host.finishGame") : t("host.endNow")}
            </button>
          </div>
        </div>
      )}

      {game.state === "ENDED" && (
        <div className="grow stack center fit">
          <h2 className="huge on-purple pop-in">{t("host.podium")}</h2>
          <Podium rows={game.leaderboard} />
          <p className="on-purple">{t("host.resultsSaved")}</p>
          <ShareResult pin={pin} />
          <button className="btn ghost lg" onClick={onExit}>
            {t("host.backToDashboard")}
          </button>
        </div>
      )}
    </div>
  );
}

function formatPin(pin: string): string {
  return pin.length === 6 ? `${pin.slice(0, 3)} ${pin.slice(3)}` : pin;
}
