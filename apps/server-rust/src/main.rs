mod auth;
mod config;
mod db;
mod game;
mod games;
mod http;
mod media;
mod monitor;
mod ops;
mod protocol;
mod quiz_input;
mod quizzes;
mod realtime;
mod reports;

use std::{net::SocketAddr, sync::Arc, time::Instant};

use anyhow::{Context, Result};
use axum::{
    Json, Router,
    extract::State,
    http::StatusCode,
    middleware,
    routing::{delete, get, post},
};
use serde_json::{Value, json};
use tokio::{
    net::TcpListener,
    signal::unix::{SignalKind, signal},
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

use config::Config;
use db::Database;

#[derive(Clone)]
struct AppState {
    db: Database,
    started_at: Instant,
    registration_enabled: bool,
    auth: Arc<auth::TeacherAuth>,
    ops: Arc<ops::OpsAuth>,
    hub: Arc<realtime::Hub>,
    shutdown: CancellationToken,
    sockets: TaskTracker,
}

#[tokio::main]
async fn main() -> std::process::ExitCode {
    tracing_subscriber::fmt()
        .json()
        .flatten_event(true)
        .with_target(false)
        .init();
    match run().await {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            tracing::error!(event = "server_failed", error = %format_args!("{error:#}"));
            std::process::ExitCode::FAILURE
        }
    }
}

async fn run() -> Result<()> {
    let started_at = Instant::now();
    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let config = Config::from_env()?;
    let (db, database_worker) = Database::start(config.database_path).await?;
    if std::env::args().nth(1).as_deref() == Some("--migrate-only") {
        drop(db);
        tokio::task::spawn_blocking(move || database_worker.join())
            .await?
            .map_err(|_| anyhow::anyhow!("SQLite worker panicked"))?;
        return Ok(());
    }
    let cors = http::Cors::from_env()?;
    let state = AppState {
        db,
        started_at,
        registration_enabled: config.registration_enabled,
        auth: Arc::new(auth::TeacherAuth::new(config.jwt_secret.as_bytes())?),
        ops: Arc::new(ops::OpsAuth::new(
            config.jwt_secret.as_bytes(),
            config.ops_password_hash,
        )),
        hub: Arc::default(),
        shutdown: CancellationToken::new(),
        sockets: TaskTracker::new(),
    };
    state.db.call(game::recover_interrupted_scoring).await?;
    let app = Router::new()
        .route("/api/health", get(health))
        .route("/api/config", get(public_config))
        .route("/api/auth/login", post(auth::login))
        .route("/api/auth/register", post(auth::register))
        .route("/api/quizzes", get(quizzes::list).post(quizzes::create))
        .route(
            "/api/quizzes/{id}",
            get(quizzes::detail)
                .put(quizzes::update)
                .delete(quizzes::delete),
        )
        .route("/api/games", post(games::create_game))
        .route("/api/games/active", get(games::active_game))
        .route("/api/games/{pin}", delete(games::close_game))
        .route("/api/games/{pin}/results", get(reports::private_results))
        .route(
            "/api/games/{pin}/share",
            post(reports::publish).delete(reports::revoke),
        )
        .route("/api/public/results/{token}", get(reports::public_results))
        .route("/api/stats", get(reports::stats))
        .route("/api/sessions", get(reports::list_sessions))
        .route("/api/sessions/{id}/report", get(reports::session_report))
        .route("/ws", get(realtime::upgrade))
        .with_state(state.clone())
        .merge(
            ops::routes(state.clone()).route_layer(middleware::from_fn_with_state(
                cors.clone(),
                http::apply_cors,
            )),
        );
    let app = media::mount(app, state.auth.clone(), cors)
        .await?
        .layer(middleware::from_fn(monitor::observe_http));

    let listener = TcpListener::bind((config.bind_host.as_str(), config.port))
        .await
        .with_context(|| format!("bind {}:{}", config.bind_host, config.port))?;
    std::sync::LazyLock::force(&monitor::MONITOR);
    let timers = tokio::spawn(game::run_timers(state.clone()));
    tracing::info!(event = "server_listening", address = %listener.local_addr()?);
    let shutdown = state.shutdown.clone();
    let result = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        tokio::select! {
            _ = terminate.recv() => {},
            _ = interrupt.recv() => {},
        }
        tracing::info!(event = "server_stopping");
        shutdown.cancel();
    })
    .await;
    state.shutdown.cancel();
    state.sockets.close();
    state.sockets.wait().await;
    timers.await?;
    drop(state);
    tokio::task::spawn_blocking(move || database_worker.join())
        .await?
        .map_err(|_| anyhow::anyhow!("SQLite worker panicked"))?;
    result?;
    tracing::info!(event = "server_stopped");
    Ok(())
}

async fn health(State(state): State<AppState>) -> (StatusCode, Json<Value>) {
    let started = Instant::now();
    let result = state
        .db
        .call(|db| db.query_row("SELECT 1", [], |_| Ok(())))
        .await;
    let ms = (started.elapsed().as_secs_f64() * 1000.0).round() as u64;
    let (status, check) = match result {
        Ok(()) => (
            StatusCode::OK,
            json!({ "name": "sqlite", "ok": true, "ms": ms }),
        ),
        Err(error) => {
            tracing::warn!(event = "health_degraded", error = %format_args!("{error:#}"));
            (
                StatusCode::SERVICE_UNAVAILABLE,
                json!({ "name": "sqlite", "ok": false, "ms": ms, "error": "SQLite probe failed" }),
            )
        }
    };
    (
        status,
        Json(json!({
            "ok": status == StatusCode::OK,
            "uptimeSeconds": state.started_at.elapsed().as_secs_f64().round() as u64,
            "checks": [check]
        })),
    )
}

async fn public_config(State(state): State<AppState>) -> Json<Value> {
    Json(json!({ "registrationEnabled": state.registration_enabled }))
}
