use std::collections::{HashMap, HashSet};

use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{AppState, games::read_json, http::ApiError};

pub async fn stats(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let teacher = state.auth.require_teacher(&headers)?;
    let stats = state.db.call(move |db| {
        db.query_row(
            "SELECT
               (SELECT count(*) FROM quizzes WHERE teacher_id = ?1),
               (SELECT count(*) FROM game_sessions WHERE host_teacher_id = ?1 AND status = 'ended'),
               (SELECT count(*) FROM game_results gr JOIN game_sessions gs ON gs.id = gr.session_id
                 WHERE gs.host_teacher_id = ?1),
               coalesce((SELECT max(n) FROM (
                 SELECT count(*) AS n FROM game_results gr JOIN game_sessions gs ON gs.id = gr.session_id
                 WHERE gs.host_teacher_id = ?1 GROUP BY gr.session_id)), 0),
               (SELECT max(ended_at) FROM game_sessions WHERE host_teacher_id = ?1 AND status = 'ended')",
            [teacher], |row| Ok(json!({
                "quizzes": row.get::<_, i64>(0)?,
                "gamesPlayed": row.get::<_, i64>(1)?,
                "playerEntries": row.get::<_, i64>(2)?,
                "biggestClass": row.get::<_, i64>(3)?,
                "lastPlayed": row.get::<_, Option<String>>(4)?,
            })),
        )
    }).await?;
    Ok(Json(stats))
}

pub async fn list_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let teacher = state.auth.require_teacher(&headers)?;
    let sessions = state
        .db
        .call(move |db| {
            let mut stmt = db.prepare(
            "SELECT gs.id, gs.pin, gs.status, gs.created_at, gs.ended_at, gs.share_token, q.title,
                    count(gr.id), coalesce(max(gr.final_score), 0)
             FROM game_sessions gs JOIN quizzes q ON q.id = gs.quiz_id
             LEFT JOIN game_results gr ON gr.session_id = gs.id
             WHERE gs.host_teacher_id = ?1 GROUP BY gs.id, q.title
             ORDER BY gs.created_at DESC LIMIT 100",
        )?;
            stmt.query_map([teacher], |row| {
                let mut session = session_fields(row)?;
                session["playerCount"] = json!(row.get::<_, i64>(7)?);
                session["topScore"] = json!(row.get::<_, i64>(8)?);
                Ok(session)
            })?
            .collect::<rusqlite::Result<Vec<_>>>()
        })
        .await?;
    Ok(Json(json!({ "sessions": sessions })))
}

pub async fn session_report(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let teacher = state.auth.require_teacher(&headers)?;
    let report = state.db.call(move |db| {
        let session = db.query_row(
            "SELECT gs.id, gs.pin, gs.status, gs.created_at, gs.ended_at, gs.share_token, q.title, q.id
             FROM game_sessions gs JOIN quizzes q ON q.id = gs.quiz_id
             WHERE gs.id = ?1 AND gs.host_teacher_id = ?2",
            params![id, teacher], |row| Ok((session_fields(row)?, row.get::<_, String>(7)?)),
        ).optional()?;
        let Some((session, quiz)) = session else { return Ok(None) };
        let results = load_results(db, &id)?;
        let questions = question_report(db, &quiz, &results)?;
        let standings: Vec<_> = results.iter().map(|r| json!({
            "playerId": r.player_id,
            "nickname": r.nickname,
            "score": r.final_score,
            "rank": r.final_rank,
            "correctCount": r.correct_count,
        })).collect();
        Ok(Some(json!({ "session": session, "results": standings, "questions": questions })))
    }).await?.ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "session not found"))?;
    Ok(Json(report))
}

fn session_fields(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": row.get::<_, String>(0)?,
        "pin": row.get::<_, String>(1)?,
        "status": row.get::<_, String>(2)?,
        "createdAt": row.get::<_, String>(3)?,
        "endedAt": row.get::<_, Option<String>>(4)?,
        "shareToken": row.get::<_, Option<String>>(5)?,
        "quizTitle": row.get::<_, String>(6)?,
    }))
}

#[derive(Serialize)]
struct ResultRow {
    player_id: String,
    nickname: String,
    final_score: i64,
    final_rank: i64,
    correct_count: i64,
    answers: String,
    #[serde(skip)]
    avatar: String,
}

impl ResultRow {
    fn log(&self) -> Vec<LoggedAnswer> {
        serde_json::from_str(&self.answers).unwrap_or_default()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LoggedAnswer {
    question_id: String,
    correct: bool,
    points: i64,
}

fn load_results(db: &Connection, session: &str) -> rusqlite::Result<Vec<ResultRow>> {
    let mut stmt = db.prepare_cached(
        "SELECT player_id, nickname, final_score, final_rank, correct_count, answers, avatar
         FROM game_results WHERE session_id = ?1 ORDER BY final_rank",
    )?;
    stmt.query_map([session], |row| {
        Ok(ResultRow {
            player_id: row.get(0)?,
            nickname: row.get(1)?,
            final_score: row.get(2)?,
            final_rank: row.get(3)?,
            correct_count: row.get(4)?,
            answers: row.get(5)?,
            avatar: row.get(6)?,
        })
    })?
    .collect()
}

#[derive(Default)]
struct QuestionStats {
    answered: usize,
    correct: usize,
    points: i64,
}

fn question_report(
    db: &Connection,
    quiz: &str,
    results: &[ResultRow],
) -> rusqlite::Result<Vec<Value>> {
    let mut stmt = db.prepare("SELECT id, prompt, kind FROM questions WHERE quiz_id = ?1")?;
    let prompts = stmt
        .query_map([quiz], |row| {
            Ok((
                row.get::<_, String>(0)?,
                (row.get::<_, String>(1)?, row.get::<_, String>(2)?),
            ))
        })?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;

    let mut order = Vec::new();
    let mut tallies = HashMap::new();
    for result in results {
        for answer in result.log() {
            let stats = tallies
                .entry(answer.question_id.clone())
                .or_insert_with(|| {
                    order.push(answer.question_id);
                    QuestionStats::default()
                });
            stats.answered += 1;
            stats.correct += usize::from(answer.correct);
            stats.points += answer.points;
        }
    }
    Ok(order
        .iter()
        .enumerate()
        .map(|(index, id)| {
            let stats = &tallies[id];
            let (prompt, kind) = prompts.get(id).map_or_else(
                || {
                    (
                        format!("Question {} (since edited or removed)", index + 1),
                        None,
                    )
                },
                |(prompt, kind)| (prompt.clone(), Some(kind)),
            );
            let answered = stats.answered as f64;
            json!({
                "questionId": id,
                "index": index,
                "prompt": prompt,
                "kind": kind,
                "answered": stats.answered,
                "correct": stats.correct,
                "correctPct": (stats.correct as f64 / answered * 100.0).round() as i64,
                "averagePoints": (stats.points as f64 / answered).round() as i64,
            })
        })
        .collect())
}

struct OwnedSession {
    id: String,
    status: String,
    ended_at: Option<String>,
    share_token: Option<String>,
}

fn owned_session(
    db: &Connection,
    pin: &str,
    teacher: &str,
) -> rusqlite::Result<Option<OwnedSession>> {
    db.query_row(
        "SELECT id, status, ended_at, share_token FROM game_sessions WHERE pin = ?1 AND host_teacher_id = ?2
         ORDER BY created_at DESC LIMIT 1",
        params![pin, teacher],
        |row| Ok(OwnedSession {
            id: row.get(0)?,
            status: row.get(1)?,
            ended_at: row.get(2)?,
            share_token: row.get(3)?,
        }),
    ).optional()
}

pub async fn private_results(
    State(state): State<AppState>,
    Path(pin): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let teacher = state.auth.require_teacher(&headers)?;
    let result = state
        .db
        .call(move |db| {
            let Some(session) = owned_session(db, &pin, &teacher)? else {
                return Ok(None);
            };
            let results = load_results(db, &session.id)?;
            Ok(Some(
                json!({ "status": session.status, "endedAt": session.ended_at, "results": results }),
            ))
        })
        .await?
        .ok_or_else(game_not_found)?;
    Ok(Json(result))
}

pub async fn publish(
    State(state): State<AppState>,
    Path(pin): Path<String>,
    headers: HeaderMap,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let teacher = state.auth.require_teacher(&headers)?;
    let result = state
        .db
        .call(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let Some(session) = owned_session(&tx, &pin, &teacher)? else {
                return Ok(Err(game_not_found()));
            };
            if session.status != "ended" {
                return Ok(Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "the game has not finished yet",
                )));
            }
            if let Some(token) = session.share_token.filter(|token| !token.is_empty()) {
                return Ok(Ok((StatusCode::OK, token)));
            }
            let token = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 16]>());
            tx.execute(
                "UPDATE game_sessions SET share_token = ?1 WHERE id = ?2",
                params![token, session.id],
            )?;
            tx.commit()?;
            Ok(Ok((StatusCode::CREATED, token)))
        })
        .await?;
    let (status, token) = result?;
    Ok((status, Json(json!({ "token": token }))))
}

pub async fn revoke(
    State(state): State<AppState>,
    Path(pin): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let teacher = state.auth.require_teacher(&headers)?;
    let updated = state
        .db
        .call(move |db| {
            db.execute(
                "UPDATE game_sessions SET share_token = NULL WHERE id = (
                 SELECT id FROM game_sessions WHERE pin = ?1 AND host_teacher_id = ?2
                 ORDER BY created_at DESC LIMIT 1
             )",
                params![pin, teacher],
            )
        })
        .await?;
    if updated == 0 {
        return Err(game_not_found());
    }
    Ok(Json(json!({ "ok": true })))
}

pub async fn public_results(
    State(state): State<AppState>,
    Path(token): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let result = state
        .db
        .call(move |db| {
            let session = db
                .query_row(
                    "SELECT gs.id, gs.ended_at, q.title, q.theme
             FROM game_sessions gs JOIN quizzes q ON q.id = gs.quiz_id WHERE gs.share_token = ?1",
                    [token],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, Option<String>>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, String>(3)?,
                        ))
                    },
                )
                .optional()?;
            let Some((id, ended_at, title, theme)) = session else {
                return Ok(None);
            };
            let results = load_results(db, &id)?;
            let played: HashSet<_> = results
                .iter()
                .flat_map(ResultRow::log)
                .map(|answer| answer.question_id)
                .collect();
            let players: Vec<_> = results.iter().map(|row| json!({
            "nickname": row.nickname,
            "avatar": if row.avatar.is_empty() { crate::protocol::AVATARS[0] } else { &row.avatar },
            "score": row.final_score,
            "rank": row.final_rank,
            "correctCount": row.correct_count,
        })).collect();
            Ok(Some(json!({
                "quizTitle": title,
                "theme": read_json(&theme, json!({ "preset": "purple" })),
                "endedAt": ended_at,
                "questionCount": played.len(),
                "players": players,
            })))
        })
        .await?
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "no shared result at this link"))?;
    Ok(Json(result))
}

fn game_not_found() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "no game with that PIN")
}
