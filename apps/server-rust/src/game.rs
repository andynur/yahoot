use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use icu_collator::Collator;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    AppState, games,
    protocol::{AVATARS, Command, Event, Phase, Player, QuestionView, Ranking, Rejection, Reveal},
    realtime::{self, Frame, Hub, Outbox},
};

const LEAD_IN_MS: i64 = 5000;
const ABANDONED_AFTER_MS: i64 = 180_000;

#[derive(Clone, Copy)]
enum Action {
    Start,
    Lock,
    Scored,
    Next,
}

fn transition(phase: Phase, action: Action, index: i64, total: usize) -> Option<(Phase, i64)> {
    use Action::*;
    use Phase::*;
    match (phase, action) {
        (Lobby | Leaderboard, Start) if index + 1 < total as i64 => {
            Some((QuestionActive, index + 1))
        }
        (QuestionActive, Lock) => Some((AnswersLocked, index)),
        (AnswersLocked, Scored) => Some((Reveal, index)),
        (Reveal, Next) => Some((Leaderboard, index)),
        (Leaderboard, Next) => Some((Ended, index)),
        _ => None,
    }
}

fn window_rejection(current: &Current, received_at: i64) -> Option<Rejection> {
    if received_at < current.asked_at {
        Some(Rejection::NotOpenYet)
    } else if received_at >= current.deadline {
        Some(Rejection::Closed)
    } else {
        None
    }
}

fn score(current: &Current, received_at: i64, correct: bool, max_points: i64) -> i64 {
    if !correct || received_at >= current.deadline {
        return 0;
    }
    let window = (current.deadline - current.asked_at).max(1);
    let elapsed = (received_at - current.asked_at).clamp(0, window);
    let speed_fraction = 1.0 - elapsed as f64 / window as f64;
    (max_points as f64 * (0.5 + 0.5 * speed_fraction)).round() as i64
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock after epoch")
        .as_millis() as i64
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    pin: String,
    session_id: String,
    quiz_id: String,
    quiz_title: String,
    theme: Option<Value>,
    state: Phase,
    question_index: i64,
    total_questions: usize,
    questions: Vec<Question>,
    current: Option<Current>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Question {
    id: String,
    kind: String,
    prompt: String,
    media: Value,
    choices: Vec<String>,
    correct_index: usize,
    time_limit_seconds: i64,
    max_points: i64,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Current {
    question_id: String,
    index: usize,
    asked_at: i64,
    deadline: i64,
}

impl Snapshot {
    fn load(db: &Connection, pin: &str) -> rusqlite::Result<Option<Self>> {
        let raw: Option<String> = db
            .query_row(
                "SELECT snapshot FROM live_games WHERE pin = ?1",
                [pin],
                |row| row.get(0),
            )
            .optional()?;
        raw.map(|raw| {
            serde_json::from_str(&raw).map_err(|error| {
                rusqlite::Error::FromSqlConversionFailure(
                    0,
                    rusqlite::types::Type::Text,
                    Box::new(error),
                )
            })
        })
        .transpose()
    }

    fn save(&self, db: &Connection) -> rusqlite::Result<()> {
        db.execute(
            "UPDATE live_games SET snapshot = ?1, updated_at = ?2 WHERE pin = ?3",
            params![
                serde_json::to_string(self).expect("serializable snapshot"),
                now_ms(),
                self.pin
            ],
        )?;
        Ok(())
    }

    fn question_view(&self, current: &Current) -> Option<QuestionView<'_>> {
        let question = self.questions.get(current.index)?;
        Some(QuestionView {
            id: &question.id,
            index: current.index,
            total: self.total_questions,
            kind: &question.kind,
            prompt: &question.prompt,
            media: &question.media,
            choices: &question.choices,
            starts_at: current.asked_at,
            deadline: current.deadline,
            max_points: question.max_points,
        })
    }
}

pub fn touch(db: &Connection, pin: &str) -> rusqlite::Result<()> {
    db.execute(
        "UPDATE live_games SET updated_at = ?1 WHERE pin = ?2",
        params![now_ms(), pin],
    )?;
    Ok(())
}

pub fn rankings(db: &Connection, pin: &str) -> rusqlite::Result<Vec<Ranking>> {
    let mut statement = db.prepare_cached(
        "SELECT p.player_id, p.nickname, p.avatar, coalesce(s.score, 0), r.rank
         FROM live_players p
         LEFT JOIN live_scores s USING (pin, player_id)
         LEFT JOIN live_prev_ranks r USING (pin, player_id)
         WHERE p.pin = ?1 ORDER BY p.player_id",
    )?;
    let mut rows = statement
        .query_map([pin], |row| {
            Ok(Ranking {
                player_id: row.get(0)?,
                nickname: row.get(1)?,
                avatar: row.get(2)?,
                score: row.get(3)?,
                rank: 0,
                previous_rank: row.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let collator = Collator::try_new(Default::default(), Default::default())
        .expect("compiled default collation data");
    rows.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then_with(|| collator.compare(&a.nickname, &b.nickname))
    });
    for (index, row) in rows.iter_mut().enumerate() {
        row.rank = index as i64 + 1;
    }
    Ok(rows)
}

pub fn snapshot(
    db: &Connection,
    pin: &str,
    player: Option<&str>,
    outbox: &Outbox,
) -> rusqlite::Result<()> {
    let Some(snap) = Snapshot::load(db, pin)? else {
        outbox.send(Event::Error {
            message: "game not found",
        });
        return Ok(());
    };
    let rows = rankings(db, pin)?;
    let you = rows
        .iter()
        .find(|row| Some(row.player_id.as_str()) == player)
        .map(|row| Player {
            player_id: &row.player_id,
            nickname: &row.nickname,
            avatar: &row.avatar,
            score: row.score,
        });
    let answered = match (&you, &snap.current) {
        (Some(you), Some(current)) => db.query_row(
            "SELECT EXISTS (SELECT 1 FROM live_answers WHERE pin = ?1 AND question_index = ?2 AND player_id = ?3)",
            params![pin, current.index as i64, you.player_id], |row| row.get(0),
        )?,
        _ => false,
    };
    let question = matches!(
        snap.state,
        Phase::QuestionActive | Phase::AnswersLocked | Phase::Reveal
    )
    .then(|| {
        snap.current
            .as_ref()
            .and_then(|current| snap.question_view(current))
    })
    .flatten();
    let mut reveal = None;
    if snap.state == Phase::Reveal
        && let Some(current) = &snap.current
        && let Some(question) = snap.questions.get(current.index)
    {
        let answers = answers(db, pin, current.index)?;
        reveal = Some(Reveal {
            question_id: &question.id,
            correct_index: question.correct_index,
            tally: tally(question, &answers),
        });
    }
    outbox.send(Event::StateSnapshot {
        state: snap.state,
        pin,
        theme: snap
            .theme
            .as_ref()
            .unwrap_or(&json!({ "preset": "purple" })),
        you,
        question,
        reveal,
        answered,
        leaderboard: &realtime::rankings_for(&rows, player),
        player_count: rows.len() as i64,
    });
    Ok(())
}

pub struct SocketCommand {
    pub pin: String,
    pub session: String,
    pub socket: Uuid,
    pub host: bool,
    pub player: Option<String>,
    pub outbox: Outbox,
    pub hub: Arc<Hub>,
    pub received_at: i64,
}

impl SocketCommand {
    pub fn dispatch(
        mut self,
        db: &mut Connection,
        command: Command,
    ) -> rusqlite::Result<Option<String>> {
        let snap = Snapshot::load(db, &self.pin)?.filter(|snap| snap.session_id == self.session);
        let Some(mut snap) = snap else {
            match command {
                Command::PlayerAnswer {
                    ref question_id, ..
                } if self.player.is_some() => {
                    self.outbox.send(Event::AnswerRejected {
                        question_id,
                        reason: Rejection::Closed,
                    });
                }
                Command::PlayerJoin { .. } => self.error("game not found"),
                Command::PlayerRejoin { .. } => self.error("unknown player — rejoin failed"),
                _ => {}
            }
            return Ok(self.player);
        };
        match command {
            Command::HostStartQuestion { .. } if self.host => {
                start_question(db, &mut snap, &self.hub)?
            }
            Command::HostNext { .. } if self.host => next(db, &mut snap, &self.hub)?,
            Command::PlayerJoin {
                nickname, avatar, ..
            } if !self.host => {
                if snap.state != Phase::Lobby {
                    self.error("game already started");
                } else if let Some(player) = &self.player {
                    snapshot(db, &self.pin, Some(player), &self.outbox)?;
                } else {
                    let player = join(db, &self, nickname, avatar)?;
                    self.bind(db, player)?;
                }
            }
            Command::PlayerRejoin { player_id, .. } if !self.host => {
                if self
                    .player
                    .as_ref()
                    .is_none_or(|current| current == &player_id)
                    && player_name(db, &self.pin, &player_id)?.is_some()
                {
                    self.bind(db, player_id)?;
                } else {
                    self.error("unknown player — rejoin failed");
                }
            }
            Command::PlayerAnswer {
                question_id,
                choice_index,
            } => {
                if let Some(player) = &self.player {
                    answer(db, snap, &self, player, &question_id, choice_index)?;
                } else {
                    self.error("join before answering");
                }
            }
            Command::PlayerReact { emoji } => {
                if let Some(player) = &self.player
                    && let Some(nickname) = player_name(db, &self.pin, player)?
                    && self
                        .hub
                        .allow_reaction(&self.session, player, self.received_at)
                {
                    self.hub.public(
                        &self.session,
                        Event::Reaction {
                            emoji: &emoji,
                            from: &nickname,
                        },
                    );
                }
            }
            _ => {}
        }
        Ok(self.player)
    }

    fn error(&self, message: &str) {
        self.outbox.send(Event::Error { message });
    }

    fn bind(&mut self, db: &Connection, player: String) -> rusqlite::Result<()> {
        snapshot(db, &self.pin, Some(&player), &self.outbox)?;
        self.hub.bind_player(&self.session, self.socket, &player);
        self.player = Some(player);
        Ok(())
    }
}

fn player_name(db: &Connection, pin: &str, player: &str) -> rusqlite::Result<Option<String>> {
    db.query_row(
        "SELECT nickname FROM live_players WHERE pin = ?1 AND player_id = ?2",
        params![pin, player],
        |row| row.get(0),
    )
    .optional()
}

fn player_count(db: &Connection, pin: &str) -> rusqlite::Result<i64> {
    db.query_row(
        "SELECT count(*) FROM live_players WHERE pin = ?1",
        [pin],
        |row| row.get(0),
    )
}

fn random_name(db: &Connection, pin: &str) -> rusqlite::Result<String> {
    const NAMES: &[&str] = &[
        "Layla", "Miya", "Gusion", "Fanny", "Alucard", "Nana", "Zilong", "Eudora", "Kagura",
        "Hayabusa", "Granger", "Odette", "Lesley", "Chou", "Selena", "Harith", "Ling", "Aurora",
        "Cyclops", "Balmond",
    ];
    let mut statement = db.prepare_cached("SELECT nickname FROM live_players WHERE pin = ?1")?;
    let used: HashSet<_> = statement
        .query_map([pin], |row| Ok(row.get::<_, String>(0)?.to_lowercase()))?
        .collect::<rusqlite::Result<_>>()?;
    for _ in 0..40 {
        let name = format!(
            "{}{}",
            NAMES[rand::random_range(0..NAMES.len())],
            rand::random_range(10..100)
        );
        if !used.contains(&name.to_lowercase()) {
            return Ok(name);
        }
    }
    Ok((0..)
        .map(|offset| format!("Player{}", now_ms().rem_euclid(100_000) + offset))
        .find(|name| !used.contains(&name.to_lowercase()))
        .expect("unused nickname"))
}

fn join(
    db: &mut Connection,
    socket: &SocketCommand,
    nickname: Option<String>,
    avatar: Option<String>,
) -> rusqlite::Result<String> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let nickname = match nickname.filter(|name| !name.is_empty()) {
        Some(name) => name,
        None => random_name(&tx, &socket.pin)?,
    };
    let avatar = avatar
        .as_deref()
        .unwrap_or_else(|| AVATARS[rand::random_range(0..AVATARS.len())]);
    let player_id = Uuid::new_v4().to_string();
    tx.execute(
        "INSERT INTO live_players (pin, player_id, nickname, avatar, joined_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![socket.pin, player_id, nickname, avatar, now_ms()],
    )?;
    let count = player_count(&tx, &socket.pin)?;
    tx.commit()?;
    socket.hub.public(
        &socket.session,
        Event::PlayerJoined {
            player_id: &realtime::public_player_id(&player_id),
            nickname: &nickname,
            avatar,
            player_count: count,
        },
    );
    Ok(player_id)
}

fn start_question(db: &mut Connection, snap: &mut Snapshot, hub: &Hub) -> rusqlite::Result<()> {
    let Some((phase, index)) = transition(
        snap.state,
        Action::Start,
        snap.question_index,
        snap.total_questions,
    ) else {
        return Ok(());
    };
    let Some(question) = snap.questions.get(index as usize) else {
        return Ok(());
    };
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if index > 0 {
        let rows = rankings(&tx, &snap.pin)?;
        let mut statement = tx.prepare_cached(
            "INSERT INTO live_prev_ranks (pin, player_id, rank) VALUES (?1, ?2, ?3)
             ON CONFLICT(pin, player_id) DO UPDATE SET rank = excluded.rank",
        )?;
        for row in rows {
            statement.execute(params![snap.pin, row.player_id, row.rank])?;
        }
    }
    let asked_at = now_ms() + LEAD_IN_MS;
    let current = Current {
        question_id: question.id.clone(),
        index: index as usize,
        asked_at,
        deadline: asked_at + question.time_limit_seconds * 1000,
    };
    snap.state = phase;
    snap.question_index = index;
    snap.current = Some(current.clone());
    snap.save(&tx)?;
    tx.commit()?;
    if let Some(question) = snap.question_view(&current) {
        hub.public(&snap.session_id, Event::QuestionShown { question });
    }
    hub.deadlines_changed.notify_one();
    Ok(())
}

fn next(db: &mut Connection, snap: &mut Snapshot, hub: &Hub) -> rusqlite::Result<()> {
    match transition(
        snap.state,
        Action::Next,
        snap.question_index,
        snap.total_questions,
    ) {
        Some((Phase::Leaderboard, _)) => {
            let rows = rankings(db, &snap.pin)?;
            snap.state = Phase::Leaderboard;
            snap.save(db)?;
            hub.standings(&snap.session_id, &rows, false);
        }
        Some((Phase::Ended, _)) => {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let rows = games::finish(&tx, &snap.session_id, &snap.pin)?;
            tx.commit()?;
            hub.standings(&snap.session_id, &rows, true);
        }
        _ => {}
    }
    Ok(())
}

fn answer_rejection(
    db: &Connection,
    snap: &Snapshot,
    player: &str,
    question: &str,
    received_at: i64,
) -> rusqlite::Result<Option<Rejection>> {
    let Some(current) = &snap.current else {
        return Ok(Some(Rejection::Closed));
    };
    if player_name(db, &snap.pin, player)?.is_none() {
        return Ok(Some(Rejection::NotAPlayer));
    }
    if current.question_id != question {
        return Ok(Some(Rejection::WrongQuestion));
    }
    if snap.state != Phase::QuestionActive {
        return Ok(Some(Rejection::Closed));
    }
    Ok(window_rejection(current, received_at))
}

fn answer(
    db: &mut Connection,
    mut snap: Snapshot,
    socket: &SocketCommand,
    player: &str,
    question_id: &str,
    choice: usize,
) -> rusqlite::Result<()> {
    let reject = |reason| {
        socket.outbox.send(Event::AnswerRejected {
            question_id,
            reason,
        })
    };
    if let Some(reason) = answer_rejection(db, &snap, player, question_id, socket.received_at)? {
        reject(reason);
        return Ok(());
    }
    let current = snap.current.clone().expect("checked current question");
    if snap
        .questions
        .get(current.index)
        .is_none_or(|question| choice >= question.choices.len())
    {
        socket.error("invalid choice");
        return Ok(());
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let inserted = tx.execute(
        "INSERT INTO live_answers (pin, question_index, player_id, choice_index, answered_at)
         VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT DO NOTHING",
        params![
            snap.pin,
            current.index as i64,
            player,
            choice as i64,
            socket.received_at
        ],
    )?;
    if inserted == 0 {
        reject(Rejection::AlreadyAnswered);
        return Ok(());
    }
    let count: i64 = tx.query_row(
        "SELECT count(*) FROM live_answers WHERE pin = ?1 AND question_index = ?2",
        params![snap.pin, current.index as i64],
        |row| row.get(0),
    )?;
    let scored = if count >= player_count(&tx, &snap.pin)? {
        lock_and_score(&tx, &mut snap)?
    } else {
        None
    };
    tx.commit()?;
    socket.outbox.send(Event::AnswerAccepted { question_id });
    socket
        .hub
        .hosts(&snap.session_id, Event::AnswerCount { question_id, count });
    if let Some(scored) = scored {
        scored.publish(&socket.hub, &snap.session_id);
        socket.hub.deadlines_changed.notify_one();
    }
    Ok(())
}

struct Answer {
    player: String,
    choice: i64,
    received_at: i64,
}

fn answers(db: &Connection, pin: &str, index: usize) -> rusqlite::Result<Vec<Answer>> {
    let mut statement = db.prepare_cached(
        "SELECT player_id, choice_index, answered_at FROM live_answers WHERE pin = ?1 AND question_index = ?2",
    )?;
    statement
        .query_map(params![pin, index as i64], |row| {
            Ok(Answer {
                player: row.get(0)?,
                choice: row.get(1)?,
                received_at: row.get(2)?,
            })
        })?
        .collect()
}

fn tally(question: &Question, answers: &[Answer]) -> Vec<usize> {
    let mut tally = vec![0; question.choices.len()];
    for answer in answers {
        if let Some(count) = tally.get_mut(answer.choice as usize) {
            *count += 1;
        }
    }
    tally
}

struct Scored {
    question_id: String,
    correct_index: usize,
    tally: Vec<usize>,
    private: HashMap<String, Frame>,
}

impl Scored {
    fn publish(self, hub: &Hub, session: &str) {
        hub.private_results(session, &self.private);
        hub.public(
            session,
            Event::QuestionClosed {
                reveal: Reveal {
                    question_id: &self.question_id,
                    correct_index: self.correct_index,
                    tally: self.tally,
                },
            },
        );
    }
}

fn lock_and_score(
    tx: &rusqlite::Transaction<'_>,
    snap: &mut Snapshot,
) -> rusqlite::Result<Option<Scored>> {
    let Some((locked, index)) = transition(
        snap.state,
        Action::Lock,
        snap.question_index,
        snap.total_questions,
    ) else {
        return Ok(None);
    };
    let Some(current) = &snap.current else {
        return Ok(None);
    };
    let Some(question) = snap.questions.get(current.index) else {
        return Ok(None);
    };
    let claimed = tx.execute(
        "INSERT INTO live_scored (pin, question_index) VALUES (?1, ?2) ON CONFLICT DO NOTHING",
        params![snap.pin, current.index as i64],
    )?;
    if claimed == 0 {
        return Ok(None);
    }
    let answers = answers(tx, &snap.pin, current.index)?;
    let mut scored = Scored {
        question_id: question.id.clone(),
        correct_index: question.correct_index,
        tally: tally(question, &answers),
        private: HashMap::with_capacity(answers.len()),
    };
    let mut update_score = tx.prepare_cached(
        "INSERT INTO live_scores (pin, player_id, score, correct_count) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(pin, player_id) DO UPDATE SET
             score = score + excluded.score, correct_count = correct_count + excluded.correct_count
         RETURNING score",
    )?;
    let mut append_log = tx.prepare_cached(
        "INSERT INTO live_log (pin, player_id, entries) VALUES (?1, ?2, json_array(json(?3)))
         ON CONFLICT(pin, player_id) DO UPDATE SET entries = json_insert(entries, '$[#]', json(?3))",
    )?;
    for answer in answers {
        let correct = answer.choice == question.correct_index as i64;
        let points = score(current, answer.received_at, correct, question.max_points);
        let total_score = update_score.query_row(
            params![snap.pin, answer.player, points, i64::from(correct)],
            |row| row.get(0),
        )?;
        let entry = json!({
            "questionId": question.id, "choiceIndex": answer.choice, "correct": correct, "points": points,
        });
        append_log.execute(params![snap.pin, answer.player, entry.to_string()])?;
        scored.private.insert(
            answer.player,
            realtime::encode(Event::AnswerResult {
                question_id: &question.id,
                correct,
                points_awarded: points,
                total_score,
            }),
        );
    }
    (snap.state, snap.question_index) =
        transition(locked, Action::Scored, index, snap.total_questions)
            .expect("scoring follows lock");
    snap.save(tx)?;
    Ok(Some(scored))
}

pub fn recover_interrupted_scoring(db: &mut Connection) -> rusqlite::Result<()> {
    let pins = {
        let mut statement = db.prepare(
            "SELECT g.pin FROM live_games g
             JOIN game_sessions s ON s.pin = g.pin AND s.status <> 'ended'
             WHERE json_extract(g.snapshot, '$.state') = 'ANSWERS_LOCKED'
                OR (json_extract(g.snapshot, '$.state') = 'QUESTION_ACTIVE'
                    AND EXISTS (
                        SELECT 1 FROM live_scored c WHERE c.pin = g.pin
                        AND c.question_index = json_extract(g.snapshot, '$.current.index')
                    ))",
        )?;
        statement
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    for pin in pins {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut snap = Snapshot::load(&tx, &pin)?.expect("selected live game");
        let Some(current) = &snap.current else {
            continue;
        };
        let index = current.index as i64;
        // Bun could update a score before appending its log entry. Use only
        // completed questions' logs to restore the totals before replay.
        tx.execute(
            "UPDATE live_log AS l SET entries = (
                SELECT json_group_array(json(e.value) ORDER BY e.key)
                FROM json_each(l.entries) e
                WHERE json_extract(e.value, '$.questionId') <> ?2
             )
             WHERE l.pin = ?1 AND EXISTS (
                SELECT 1 FROM live_answers a WHERE a.pin = l.pin
                AND a.player_id = l.player_id AND a.question_index = ?3
             )",
            params![pin, current.question_id, index],
        )?;
        tx.execute(
            "UPDATE live_scores AS s SET (score, correct_count) = (
                SELECT coalesce(sum(json_extract(e.value, '$.points')), 0),
                       coalesce(sum(json_extract(e.value, '$.correct')), 0)
                FROM live_log l, json_each(l.entries) e
                WHERE l.pin = s.pin AND l.player_id = s.player_id
             )
             WHERE s.pin = ?1 AND EXISTS (
                SELECT 1 FROM live_answers a WHERE a.pin = s.pin
                AND a.player_id = s.player_id AND a.question_index = ?2
             )",
            params![pin, index],
        )?;
        tx.execute(
            "DELETE FROM live_scored WHERE pin = ?1 AND question_index = ?2",
            params![pin, index],
        )?;
        snap.state = Phase::QuestionActive;
        if lock_and_score(&tx, &mut snap)?.is_some() {
            tx.commit()?;
        }
    }
    Ok(())
}

pub async fn run_timers(state: AppState) {
    while !state.shutdown.is_cancelled() {
        let hub = state.hub.clone();
        let delay = match state.db.call(move |db| tick(db, &hub)).await {
            Ok(delay) => delay,
            Err(error) => {
                crate::monitor::error("live_game_timer_failed", "live game timer failed", error);
                Duration::from_secs(1)
            }
        };
        tokio::select! {
            _ = state.shutdown.cancelled() => break,
            _ = tokio::time::sleep(delay) => {}
            _ = state.hub.deadlines_changed.notified() => {}
        }
    }
}

fn tick(db: &mut Connection, hub: &Hub) -> rusqlite::Result<Duration> {
    let now = now_ms();
    let games: Vec<(String, String, i64, Option<i64>)> = {
        let mut statement = db.prepare_cached(
            "SELECT g.pin, s.id, g.updated_at,
                    CASE WHEN json_extract(g.snapshot, '$.state') = 'QUESTION_ACTIVE'
                         AND NOT EXISTS (
                             SELECT 1 FROM live_scored c WHERE c.pin = g.pin
                             AND c.question_index = json_extract(g.snapshot, '$.questionIndex')
                         )
                         THEN json_extract(g.snapshot, '$.current.deadline') END
             FROM live_games g JOIN game_sessions s ON s.pin = g.pin WHERE s.status <> 'ended'",
        )?;
        statement
            .query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })?
            .collect::<rusqlite::Result<_>>()?
    };

    let mut wake_at = now + 30_000;
    for (pin, session, updated_at, deadline) in games {
        if let Some(deadline) = deadline {
            if deadline > now {
                wake_at = wake_at.min(deadline);
                continue;
            }
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if let Some(mut snap) = Snapshot::load(&tx, &pin)? {
                let scored = lock_and_score(&tx, &mut snap)?;
                tx.commit()?;
                if let Some(scored) = scored {
                    scored.publish(hub, &session);
                    continue;
                }
            }
        }
        if now - updated_at >= ABANDONED_AFTER_MS && !hub.host_online(&session) {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let rows = games::finish(&tx, &session, &pin)?;
            tx.commit()?;
            hub.standings(&session, &rows, true);
        }
    }
    Ok(Duration::from_millis((wake_at - now_ms()).max(0) as u64))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::PathBuf, process::Command as Process, thread, time::Instant};

    #[test]
    fn scoring_crash_child() -> anyhow::Result<()> {
        let Some(path) = std::env::var_os("YAHOOT_SCORING_TEST_DB") else {
            return Ok(());
        };
        let mut db = Connection::open(&path)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut snap = Snapshot::load(&tx, "543210")?.expect("crash fixture");
        assert!(lock_and_score(&tx, &mut snap)?.is_some());
        let _uncommitted = if std::env::var_os("YAHOOT_SCORING_TEST_COMMIT").is_some() {
            tx.commit()?;
            None
        } else {
            Some(tx)
        };
        fs::write(PathBuf::from(path).with_extension("ready"), [])?;
        loop {
            thread::park();
        }
    }

    #[tokio::test]
    async fn scoring_survives_process_death_on_both_sides_of_commit() -> anyhow::Result<()> {
        struct Scratch(PathBuf);

        impl Drop for Scratch {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        let scratch =
            Scratch(std::env::temp_dir().join(format!("yahoot-score-{}", Uuid::new_v4())));
        for committed in [false, true] {
            let path = scratch.0.join(format!("committed-{committed}.db"));
            let (db, _) = crate::db::Database::start(path.clone()).await?;
            db.call(|db| {
                db.execute_batch(include_str!("../../../docs/rust-migration/fixtures/legacy.sql"))?;
                let quiz = "20000000-0000-4000-8000-000000000001";
                let teacher = "10000000-0000-4000-8000-000000000001";
                let now = now_ms();
                db.execute(
                    "INSERT INTO game_sessions (id, quiz_id, host_teacher_id, pin, created_at)
                     VALUES ('crash-session', ?1, ?2, '543210', '2024-01-01')",
                    params![quiz, teacher],
                )?;
                let snap = json!({
                    "pin": "543210", "sessionId": "crash-session", "quizId": quiz,
                    "quizTitle": "Crash fixture", "state": "QUESTION_ACTIVE",
                    "questionIndex": 0, "totalQuestions": 1,
                    "questions": [{
                        "id": "q", "kind": "multiple_choice", "prompt": "Pick A",
                        "media": {"kind": "none"}, "choices": ["A", "B"],
                        "correctIndex": 0, "timeLimitSeconds": 5, "maxPoints": 1000
                    }],
                    "current": {"questionId": "q", "index": 0, "askedAt": now - 6000, "deadline": now - 1000}
                });
                db.execute(
                    "INSERT INTO live_games VALUES ('543210', ?1, ?2)",
                    params![snap.to_string(), now],
                )?;
                for (player, choice) in [("alice", 0), ("bob", 1)] {
                    db.execute(
                        "INSERT INTO live_players VALUES ('543210', ?1, ?1, '🦊', ?2)",
                        params![player, now],
                    )?;
                    db.execute(
                        "INSERT INTO live_answers VALUES ('543210', 0, ?1, ?2, ?3)",
                        params![player, choice, now - 3500],
                    )?;
                }
                Ok(())
            })
            .await?;
            drop(db);

            let mut child = Process::new(std::env::current_exe()?)
                .args(["--exact", "game::tests::scoring_crash_child"])
                .env("YAHOOT_SCORING_TEST_DB", &path)
                .env_remove("YAHOOT_SCORING_TEST_COMMIT")
                .envs(committed.then_some(("YAHOOT_SCORING_TEST_COMMIT", "1")))
                .spawn()?;
            let ready = path.with_extension("ready");
            let start = Instant::now();
            while !ready.exists() && start.elapsed() < Duration::from_secs(10) {
                assert!(child.try_wait()?.is_none(), "scoring child exited early");
                thread::sleep(Duration::from_millis(5));
            }
            child.kill()?;
            child.wait()?;
            assert!(
                ready.exists(),
                "scoring child did not reach the crash boundary"
            );

            {
                let db = Connection::open(&path)?;
                let snap = Snapshot::load(&db, "543210")?.unwrap();
                assert_eq!(
                    snap.state,
                    if committed {
                        Phase::Reveal
                    } else {
                        Phase::QuestionActive
                    }
                );
                for (table, count) in [("live_scores", 2), ("live_log", 2), ("live_scored", 1)] {
                    let actual: i64 = db.query_row(
                        &format!("SELECT count(*) FROM {table} WHERE pin = '543210'"),
                        [],
                        |row| row.get(0),
                    )?;
                    assert_eq!(actual, if committed { count } else { 0 }, "{table}");
                }
            }

            let (restarted, _) = crate::db::Database::start(path).await?;
            restarted
                .call(|db| {
                    recover_interrupted_scoring(db)?;
                    let hub = Hub::default();
                    tick(db, &hub)?;
                    tick(db, &hub)?;
                    assert_eq!(Snapshot::load(db, "543210")?.unwrap().state, Phase::Reveal);
                    let mut statement = db.prepare(
                    "SELECT a.player_id, s.score, s.correct_count, json_array_length(l.entries),
                            json_extract(l.entries, '$[0].points')
                     FROM live_answers a JOIN live_scores s USING (pin, player_id)
                     JOIN live_log l USING (pin, player_id)
                     WHERE a.pin = '543210' ORDER BY a.player_id",
                )?;
                    let rows = statement
                        .query_map([], |row| {
                            Ok((
                                row.get::<_, String>(0)?,
                                row.get::<_, i64>(1)?,
                                row.get::<_, i64>(2)?,
                                row.get::<_, i64>(3)?,
                                row.get::<_, i64>(4)?,
                            ))
                        })?
                        .collect::<rusqlite::Result<Vec<_>>>()?;
                    assert_eq!(
                        rows,
                        [("alice".into(), 750, 1, 1, 750), ("bob".into(), 0, 0, 1, 0)]
                    );
                    Ok(())
                })
                .await?;
        }
        Ok(())
    }

    #[test]
    fn game_transitions_follow_the_host_and_scoring_sequence() {
        use Action::*;
        use Phase::*;
        assert_eq!(transition(Lobby, Next, -1, 2), None);
        assert_eq!(transition(Lobby, Start, -1, 2), Some((QuestionActive, 0)));
        assert_eq!(transition(QuestionActive, Start, 0, 2), None);
        assert_eq!(transition(QuestionActive, Next, 0, 2), None);
        assert_eq!(
            transition(QuestionActive, Lock, 0, 2),
            Some((AnswersLocked, 0))
        );
        assert_eq!(transition(AnswersLocked, Scored, 0, 2), Some((Reveal, 0)));
        assert_eq!(transition(Reveal, Next, 0, 2), Some((Leaderboard, 0)));
        assert_eq!(
            transition(Leaderboard, Start, 0, 2),
            Some((QuestionActive, 1))
        );
        assert_eq!(transition(Leaderboard, Start, 1, 2), None);
        assert_eq!(transition(Leaderboard, Next, 1, 2), Some((Ended, 1)));
    }

    #[test]
    fn answer_window_and_scores_match_the_bun_vectors() {
        let current = Current {
            question_id: "q".into(),
            index: 0,
            asked_at: 1000,
            deadline: 6000,
        };
        assert!(matches!(
            window_rejection(&current, 999),
            Some(Rejection::NotOpenYet)
        ));
        assert!(window_rejection(&current, 1000).is_none());
        assert!(window_rejection(&current, 5999).is_none());
        assert!(matches!(
            window_rejection(&current, 6000),
            Some(Rejection::Closed)
        ));
        for (at, correct, expected) in [
            (1000, true, 1000),
            (3500, true, 750),
            (5999, true, 500),
            (6000, true, 0),
            (1000, false, 0),
        ] {
            assert_eq!(score(&current, at, correct, 1000), expected);
        }
        assert_eq!(score(&current, 3500, true, 102), 77);
    }
}
