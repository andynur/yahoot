use std::sync::LazyLock;

use axum::{
    Json,
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
};
use regex::Regex;
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::Serialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    AppState, game,
    http::{ApiError, parse_body, string_field, validation},
    protocol::Ranking,
    realtime::Hub,
};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GameSummary {
    pin: String,
    session_id: String,
    quiz_title: String,
    theme: Value,
}

struct ActiveGame {
    quiz_id: String,
    summary: GameSummary,
}

fn active_for(db: &Connection, teacher: &str) -> rusqlite::Result<Option<ActiveGame>> {
    db.query_row(
        "SELECT s.quiz_id, s.pin, s.id, q.title, q.theme
         FROM game_sessions s
         JOIN live_games g ON g.pin = s.pin
         JOIN quizzes q ON q.id = s.quiz_id
         WHERE s.host_teacher_id = ?1 AND s.status <> 'ended'
         ORDER BY s.created_at DESC LIMIT 1",
        [teacher],
        |row| {
            Ok(ActiveGame {
                quiz_id: row.get(0)?,
                summary: GameSummary {
                    pin: row.get(1)?,
                    session_id: row.get(2)?,
                    quiz_title: row.get(3)?,
                    theme: read_json(&row.get::<_, String>(4)?, json!({ "preset": "purple" })),
                },
            })
        },
    )
    .optional()
}

pub async fn active_game(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let teacher = state.auth.require_teacher(&headers)?;
    let active = state.db.call(move |db| active_for(db, &teacher)).await?;
    Ok(Json(json!({ "game": active.map(|game| game.summary) })))
}

pub async fn create_game(
    State(state): State<AppState>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let teacher = state.auth.require_teacher(&headers)?;
    let body = parse_body(&bytes)?;
    let quiz = string_field(&body, "quizId").map_err(|issue| validation(&[issue]))?;
    static UUID: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$")
            .expect("valid UUID pattern")
    });
    if !UUID.is_match(quiz) {
        return Err(validation(&["Invalid UUID".into()]));
    }
    let quiz = quiz.to_owned();
    let hub = state.hub.clone();
    let (game, resumed) = state
        .db
        .call(move |db| open_lobby(db, &teacher, &quiz, &hub))
        .await??;
    if resumed {
        return Ok((
            StatusCode::OK,
            Json(json!({
                "pin": game.pin, "sessionId": game.session_id,
                "quizTitle": game.quiz_title, "theme": game.theme, "resumed": true,
            })),
        ));
    }
    Ok((StatusCode::CREATED, Json(json!(game))))
}

fn open_lobby(
    db: &mut Connection,
    teacher: &str,
    quiz: &str,
    hub: &Hub,
) -> rusqlite::Result<Result<(GameSummary, bool), ApiError>> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let quiz_row = tx
        .query_row(
            "SELECT title, theme FROM quizzes WHERE id = ?1 AND teacher_id = ?2",
            [quiz, teacher],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?;
    let Some((quiz_title, theme)) = quiz_row else {
        return Ok(Err(ApiError::new(StatusCode::NOT_FOUND, "quiz not found")));
    };
    let theme = read_json(&theme, json!({ "preset": "purple" }));
    let active = active_for(&tx, teacher)?;
    if let Some(active) = &active
        && active.quiz_id == quiz
    {
        return Ok(Ok((
            GameSummary {
                quiz_title,
                theme,
                ..active.summary.clone()
            },
            true,
        )));
    }

    let questions = load_questions(&tx, quiz, false)?;
    if questions.is_empty() {
        return Ok(Err(ApiError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "this quiz has no questions",
        )));
    }
    let ended = active
        .as_ref()
        .map(|active| finish(&tx, &active.summary.session_id, &active.summary.pin))
        .transpose()?;

    let session_id = Uuid::new_v4().to_string();
    for _ in 0..5 {
        let pin = rand::random_range(100_000..=999_999).to_string();
        if active.as_ref().is_some_and(|game| game.summary.pin == pin) {
            continue;
        }
        let inserted = tx.execute(
            "INSERT INTO game_sessions (id, quiz_id, host_teacher_id, pin, status, created_at)
             SELECT ?1, ?2, ?3, ?4, 'lobby', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE NOT EXISTS (SELECT 1 FROM live_games WHERE pin = ?4)
             ON CONFLICT(pin) WHERE status <> 'ended' DO NOTHING",
            params![session_id, quiz, teacher, pin],
        )?;
        if inserted == 0 {
            continue;
        }
        let snapshot = json!({
            "pin": pin, "sessionId": session_id, "quizId": quiz,
            "quizTitle": quiz_title, "theme": theme, "state": "LOBBY",
            "questionIndex": -1, "totalQuestions": questions.len(),
            "questions": questions, "current": null,
        });
        tx.execute(
            "INSERT INTO live_games (pin, snapshot, updated_at)
             VALUES (?1, ?2, CAST(unixepoch('subsec') * 1000 AS INTEGER))",
            params![pin, snapshot.to_string()],
        )?;
        tx.execute("INSERT INTO live_active (pin) VALUES (?1)", [&pin])?;
        tx.commit()?;
        if let (Some(active), Some(rows)) = (&active, ended) {
            hub.standings(&active.summary.session_id, &rows, true);
            hub.deadlines_changed.notify_one();
        }
        return Ok(Ok((
            GameSummary {
                pin,
                session_id,
                quiz_title,
                theme,
            },
            false,
        )));
    }
    Ok(Err(ApiError::new(
        StatusCode::SERVICE_UNAVAILABLE,
        "could not allocate a free game PIN, try again",
    )))
}

pub fn load_questions(
    db: &Connection,
    quiz: &str,
    include_position: bool,
) -> rusqlite::Result<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT id, kind, prompt, media, choices, correct_index, time_limit_seconds, max_points, position
         FROM questions WHERE quiz_id = ?1 ORDER BY position",
    )?;
    stmt.query_map([quiz], |row| {
        let mut question = json!({
            "id": row.get::<_, String>(0)?,
            "kind": row.get::<_, String>(1)?,
            "prompt": row.get::<_, String>(2)?,
            "media": read_json(&row.get::<_, String>(3)?, json!({ "kind": "none" })),
            "choices": read_json(&row.get::<_, String>(4)?, json!([])),
            "correctIndex": row.get::<_, i64>(5)?,
            "timeLimitSeconds": row.get::<_, i64>(6)?,
            "maxPoints": row.get::<_, i64>(7)?,
        });
        if include_position {
            question["position"] = json!(row.get::<_, i64>(8)?);
        }
        Ok(question)
    })?
    .collect()
}

pub async fn close_game(
    State(state): State<AppState>,
    Path(pin): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let teacher = state.auth.require_teacher(&headers)?;
    let hub = state.hub.clone();
    let closed = state.db.call(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let session = tx.query_row(
            "SELECT id FROM game_sessions WHERE pin = ?1 AND host_teacher_id = ?2 AND status <> 'ended'",
            params![pin, teacher], |row| row.get::<_, String>(0),
        ).optional()?;
        let Some(session) = session else { return Ok(false) };
        let rows = finish(&tx, &session, &pin)?;
        tx.commit()?;
        hub.standings(&session, &rows, true);
        hub.deadlines_changed.notify_one();
        Ok(true)
    }).await?;
    if !closed {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "no open game with that PIN",
        ));
    }
    Ok(Json(json!({ "ok": true })))
}

pub fn finish(tx: &Transaction<'_>, session: &str, pin: &str) -> rusqlite::Result<Vec<Ranking>> {
    let rows = game::rankings(tx, pin)?;
    {
        let mut statement = tx.prepare_cached(
            "INSERT INTO game_results (id, session_id, player_id, nickname, avatar,
                                       final_score, final_rank, correct_count, answers)
             SELECT ?1, ?2, p.player_id, p.nickname, p.avatar, ?3, ?4,
                    coalesce(s.correct_count, 0),
                    CASE WHEN json_valid(l.entries) THEN l.entries ELSE '[]' END
             FROM live_players p
             LEFT JOIN live_scores s USING (pin, player_id)
             LEFT JOIN live_log l USING (pin, player_id)
             WHERE p.pin = ?5 AND p.player_id = ?6
             ON CONFLICT(session_id, player_id) DO NOTHING",
        )?;
        for row in &rows {
            statement.execute(params![
                Uuid::new_v4().to_string(),
                session,
                row.score,
                row.rank,
                pin,
                row.player_id
            ])?;
        }
    }
    tx.execute(
        "UPDATE game_sessions SET status = 'ended', ended_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1",
        [session],
    )?;
    for table in [
        "live_games",
        "live_players",
        "live_scores",
        "live_answers",
        "live_log",
        "live_prev_ranks",
        "live_scored",
        "live_active",
    ] {
        tx.execute(&format!("DELETE FROM {table} WHERE pin = ?1"), [pin])?;
    }
    Ok(rows)
}

pub fn read_json(raw: &str, fallback: Value) -> Value {
    serde_json::from_str(raw).unwrap_or(fallback)
}
