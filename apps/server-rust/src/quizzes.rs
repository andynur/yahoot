use axum::{
    Json,
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    AppState,
    http::{ApiError, parse_body},
    quiz_input::QuizInput,
};

pub async fn list(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let teacher = state.auth.require_teacher(&headers)?;
    let quizzes = state
        .db
        .call(move |db| {
            let mut stmt = db.prepare(
                "SELECT q.id, q.title, q.created_at, q.theme, q.default_time_limit_seconds,
                    q.default_max_points, q.updated_at, count(qs.id)
             FROM quizzes q LEFT JOIN questions qs ON qs.quiz_id = q.id
             WHERE q.teacher_id = ?1 GROUP BY q.id ORDER BY q.created_at DESC",
            )?;
            stmt.query_map([teacher], |row| {
                let mut quiz = quiz_fields(row)?;
                quiz["updated_at"] = json!(row.get::<_, String>(6)?);
                quiz["question_count"] = json!(row.get::<_, i64>(7)?);
                Ok(quiz)
            })?
            .collect::<rusqlite::Result<Vec<_>>>()
        })
        .await?;
    Ok(Json(json!({ "quizzes": quizzes })))
}

pub async fn detail(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let teacher = state.auth.require_teacher(&headers)?;
    let quiz = state
        .db
        .call(move |db| {
            let quiz = db.query_row(
            "SELECT id, title, created_at, theme, default_time_limit_seconds, default_max_points
             FROM quizzes WHERE id = ?1 AND teacher_id = ?2",
            params![id, teacher], quiz_fields,
        ).optional()?;
            let Some(mut quiz) = quiz else {
                return Ok(None);
            };
            quiz["questions"] = json!(crate::games::load_questions(db, &id, true)?);
            Ok(Some(quiz))
        })
        .await?
        .ok_or_else(not_found)?;
    Ok(Json(json!({ "quiz": quiz })))
}

pub async fn create(
    State(state): State<AppState>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let teacher = state.auth.require_teacher(&headers)?;
    let data = QuizInput::parse(&parse_body(&bytes)?)?;
    let id = state
        .db
        .call(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let id = Uuid::new_v4().to_string();
            tx.execute(
                "INSERT INTO quizzes (id, teacher_id, title, default_time_limit_seconds,
                                  default_max_points, theme, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                     strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
                params![
                    id,
                    teacher,
                    data.title,
                    data.seconds,
                    data.points,
                    data.theme.to_string()
                ],
            )?;
            insert_questions(&tx, &id, &data)?;
            tx.commit()?;
            Ok(id)
        })
        .await?;
    Ok((StatusCode::CREATED, Json(json!({ "id": id }))))
}

pub async fn update(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Result<Json<Value>, ApiError> {
    let teacher = state.auth.require_teacher(&headers)?;
    let data = QuizInput::parse(&parse_body(&bytes)?)?;
    let updated = state.db.call(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let updated = tx.execute(
            "UPDATE quizzes SET title = ?3, default_time_limit_seconds = ?4, default_max_points = ?5,
             theme = ?6, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE id = ?1 AND teacher_id = ?2",
            params![id, teacher, data.title, data.seconds, data.points, data.theme.to_string()],
        )?;
        if updated == 0 {
            return Ok(false);
        }
        tx.execute("DELETE FROM questions WHERE quiz_id = ?1", [&id])?;
        insert_questions(&tx, &id, &data)?;
        tx.commit()?;
        Ok(true)
    }).await?;
    if !updated {
        return Err(not_found());
    }
    Ok(Json(json!({ "ok": true })))
}

pub async fn delete(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let teacher = state.auth.require_teacher(&headers)?;
    let result = state
        .db
        .call(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let live: Option<String> = tx
                .query_row(
                    "SELECT s.pin FROM game_sessions s JOIN quizzes q ON q.id = s.quiz_id
             WHERE q.id = ?1 AND q.teacher_id = ?2 AND s.status <> 'ended' LIMIT 1",
                    params![id, teacher],
                    |row| row.get(0),
                )
                .optional()?;
            if let Some(pin) = live {
                return Ok(Err(ApiError::new(
                    StatusCode::CONFLICT,
                    format!("game {pin} is still running — finish it before deleting this quiz"),
                )));
            }
            let deleted = tx.execute(
                "DELETE FROM quizzes WHERE id = ?1 AND teacher_id = ?2",
                params![id, teacher],
            )?;
            tx.commit()?;
            Ok(if deleted == 0 {
                Err(not_found())
            } else {
                Ok(())
            })
        })
        .await?;
    result?;
    Ok(Json(json!({ "ok": true })))
}

fn insert_questions(db: &Connection, id: &str, data: &QuizInput) -> rusqlite::Result<()> {
    let mut insert = db.prepare_cached(
        "INSERT INTO questions (id, quiz_id, position, kind, prompt, media, choices,
                                correct_index, time_limit_seconds, max_points)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
    )?;
    for (position, q) in data.questions.iter().enumerate() {
        insert.execute(params![
            Uuid::new_v4().to_string(),
            id,
            position as i64,
            q.kind,
            q.prompt,
            q.media.to_string(),
            json!(q.choices).to_string(),
            q.correct_index,
            q.seconds,
            q.points
        ])?;
    }
    Ok(())
}

fn quiz_fields(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": row.get::<_, String>(0)?,
        "title": row.get::<_, String>(1)?,
        "created_at": row.get::<_, String>(2)?,
        "theme": crate::games::read_json(&row.get::<_, String>(3)?, json!({ "preset": "purple" })),
        "defaultTimeLimitSeconds": row.get::<_, i64>(4)?,
        "defaultMaxPoints": row.get::<_, i64>(5)?,
    }))
}

fn not_found() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "quiz not found")
}
