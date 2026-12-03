use std::net::SocketAddr;

use axum::{
    Json, Router,
    body::Bytes,
    extract::{ConnectInfo, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use hmac::{Hmac, KeyInit, Mac};
use serde_json::{Value, json};
use sha2::Sha256;

use crate::{
    AppState,
    auth::{LoginAttempts, client_ip},
    game::now_ms,
    http::{ApiError, parse_body, string_field, validation},
    monitor::MONITOR,
};

const SESSION_SECONDS: i64 = 12 * 60 * 60;
const COOKIE_ATTRIBUTES: &str = "HttpOnly; Secure; SameSite=Strict";

pub struct OpsAuth {
    signature: Hmac<Sha256>,
    password_hash: Option<String>,
    attempts: LoginAttempts,
}

impl OpsAuth {
    pub fn new(secret: &[u8], password_hash: Option<String>) -> Self {
        Self {
            signature: Hmac::new_from_slice(secret).expect("HMAC accepts keys of any length"),
            password_hash,
            attempts: LoginAttempts::default(),
        }
    }

    fn signature_for(&self, expires: i64) -> Hmac<Sha256> {
        let mut signature = self.signature.clone();
        signature.update(format!("yahoot-ops:{expires}").as_bytes());
        signature
    }

    fn cookie(&self) -> String {
        let expires = now_ms() + SESSION_SECONDS * 1_000;
        let signature = URL_SAFE_NO_PAD.encode(self.signature_for(expires).finalize().into_bytes());
        format!(
            "yahoot_ops={expires}.{signature}; Path=/api/ops; Max-Age={SESSION_SECONDS}; {COOKIE_ATTRIBUTES}"
        )
    }

    fn verify(&self, headers: &HeaderMap) -> Option<()> {
        let value = headers
            .get_all(header::COOKIE)
            .iter()
            .filter_map(|line| line.to_str().ok())
            .flat_map(|line| line.split(';'))
            .find_map(|entry| entry.trim().strip_prefix("yahoot_ops="))?;
        let (expires, signature) = value.split_once('.')?;
        let expires: i64 = expires.parse().ok()?;
        if expires <= now_ms() || expires > (1_i64 << 53) - 1 {
            return None;
        }
        let signature = URL_SAFE_NO_PAD.decode(signature).ok()?;
        self.signature_for(expires).verify_slice(&signature).ok()
    }

    fn require(&self, headers: &HeaderMap) -> Result<(), ApiError> {
        self.verify(headers)
            .ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "operations sign-in required"))
    }
}

pub fn routes(state: AppState) -> Router {
    Router::new()
        .route(
            "/api/ops/login",
            post(login).options(crate::http::preflight),
        )
        .route(
            "/api/ops/logout",
            post(logout).options(crate::http::preflight),
        )
        .route(
            "/api/ops/monitor",
            get(snapshot).options(crate::http::preflight),
        )
        .with_state(state)
}

async fn login(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Result<Response, ApiError> {
    let ip = client_ip(peer.ip(), &headers);
    state.ops.attempts.check(ip).inspect_err(|_| {
        tracing::warn!(event = "ops_login_throttled");
    })?;
    let body = parse_body(&bytes)?;
    let password = string_field(&body, "password").map_err(|error| validation(&[error]))?;
    match password.encode_utf16().count() {
        0 => {
            return Err(validation(&[
                "Too small: expected string to have >=1 characters".into(),
            ]));
        }
        1..=200 => {}
        _ => {
            return Err(validation(&[
                "Too big: expected string to have <=200 characters".into(),
            ]));
        }
    }
    if let Some(hash) = &state.ops.password_hash
        && state
            .auth
            .verify_password(password.into(), hash.clone())
            .await?
    {
        state.ops.attempts.record_success(ip);
        return Ok((
            [(header::SET_COOKIE, state.ops.cookie())],
            Json(json!({ "ok": true })),
        )
            .into_response());
    }
    state.ops.attempts.record_failure(ip);
    Err(ApiError::new(
        StatusCode::UNAUTHORIZED,
        "invalid operations password",
    ))
}

async fn logout(State(state): State<AppState>, headers: HeaderMap) -> Result<Response, ApiError> {
    state.ops.require(&headers)?;
    let cookie = format!("yahoot_ops=; Path=/api/ops; Max-Age=0; {COOKIE_ATTRIBUTES}");
    Ok(([(header::SET_COOKIE, cookie)], Json(json!({ "ok": true }))).into_response())
}

async fn snapshot(State(state): State<AppState>, headers: HeaderMap) -> Result<Response, ApiError> {
    state.ops.require(&headers)?;
    let games = state.db.call(|db| {
        let mut statement = db.prepare_cached(
            "SELECT g.pin, g.snapshot, g.updated_at, count(p.player_id)
             FROM live_games g LEFT JOIN live_players p ON p.pin = g.pin
             GROUP BY g.pin, g.snapshot, g.updated_at ORDER BY g.updated_at DESC",
        )?;
        let now = now_ms();
        statement.query_map([], |row| {
            let snapshot = serde_json::from_str::<Value>(&row.get::<_, String>(1)?).ok();
            let phase = snapshot.as_ref()
                .and_then(|value| value.get("state"))
                .and_then(Value::as_str)
                .unwrap_or("UNKNOWN");
            Ok(json!({
                "pin": row.get::<_, String>(0)?,
                "state": phase,
                "players": row.get::<_, i64>(3)?,
                "idleSeconds": ((now.saturating_sub(row.get::<_, i64>(2)?)).max(0) as f64 / 1000.0).round() as u64
            }))
        })?.collect::<rusqlite::Result<Vec<_>>>()
    }).await?;
    let mut snapshot = MONITOR.snapshot(state.started_at);
    snapshot["games"] = json!({ "active": games });
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(snapshot)).into_response())
}
